// net.cpp — network half of the native streaming SubRoFormer runtime (ggml): GGUF loading, the graph of one core
// step, the K/V rings and the streaming bookkeeping.  Semantics: SPEC.md §3-§4 (normative: engine.py / model.py).
//
// One step = one ggml graph with FIXED shapes; only input values change (new feature frames, RoPE positions, ring
// slot ids, attention mask, token mask), so a graph is built once per structural signature and then reused:
//   raw ring <- concat(old raw[4k:], new frames)                              [128 (ch|frame), C, 128]
//   pre   = TimeMix(raw)[last 4R frames]      im2col + dense GEMM (depthwise 7-tap conv), RMSNorm, GLU, GRN
//   tok   = patch conv (im2col stride 4 + GEMM)                               [576, R, 128]
//   12 x  time attention per band (K/V rings [32, 64, 18, 128], frozen cache + fresh tokens) + FFN
//         band attention per token + FFN
//   up + SiLUFusion -> pf ring -> TimeMix -> band attention -> 4 stem heads   [512, L, 128]
//   host: masked spectra = complex(features) * complex(mask)
//
// Layouts.  ggml ne is C order (fastest first); "d | x, y" denotes ne [d, x, y].  The residual stream between the two
// sub-blocks of a main block is ONE contiguous buffer that is read two ways (nothing is permuted on the device):
//   time-attention view  (d | token, band)  memory (band, token, d)   (reference layout of hin / ta)
//   band-attention view  (d | band, token)  memory (token, band, d)
// raw / pf rings (ch | frame, band) = reference layout;  K/V rings (head dim | slot | head | band), token t in slot t mod N.
// Attention is one GGML_OP_SRF_ATTN per sub-block, RoPE one GGML_OP_SRF_ROPE reading the fp16 cos/sin table of the GGUF
// (rope.w: the only table that reproduces the reference bit-exactly).  Both ops live in the vendored ggml copy
// (scripts_net/patch_ggml_custom*.py).
#include "net.hpp"

#include "ggml.h"
#include "ggml-alloc.h"
#include "ggml-backend.h"
#include "ggml-cpu.h"
#include "ggml-metal.h"
#include "gguf.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdlib>
#include <cstdio>
#include <cstring>
#include <iomanip>
#include <map>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

namespace srf {

namespace {

constexpr int kFPS = 4;        // fine frames per token
constexpr int kFD = 128;       // feature dim of the fine-rate (pre / post) blocks = 2 ch * 32 bins * (re, im)
constexpr int kD = 576;        // main-block dim
constexpr int kH = 18;         // main-block heads
constexpr int kHS = 4;         // heads of the fine-rate blocks
constexpr int kDH = 32;        // head dim
constexpr int kFF = 1536;      // main FFN = 576 * 4 * 2 / 3
constexpr int kFFS = 341;      // fine-rate FFN = 128 * 4 * 2 / 3
constexpr int kNL = 12;
constexpr int kBands = 128;
constexpr int kStems = 4;
constexpr float kRmsEps = 1e-6f;
constexpr int kRebaseLimit = 1024;                            // overridable for tests: SRF_NET_REBASE_LIMIT
constexpr int kMaxCachedGraphs = 24;
constexpr float kL2Eps = 1.13e-7f;   // RMSNorm2d: eps 1e-8 * sqrt(128), see load_weights()

long long now_ns() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

int env_int(const char* name, int def) {
    const char* e = std::getenv(name);
    return (e && *e) ? std::atoi(e) : def;
}

std::string lname(int layer, const char* suffix) {
    std::ostringstream os;
    os << 'l' << std::setw(2) << std::setfill('0') << layer << '_' << suffix;
    return os.str();
}

constexpr size_t f4(size_t n) { return n * sizeof(float); }

// binary ops: ggml broadcasts b over a (every dim of a must be a multiple of the dim of b) -> checked wrappers
inline ggml_tensor* binop(const char* what, ggml_context* c, ggml_tensor* a, ggml_tensor* b, bool divide) {
    if (!ggml_can_repeat(b, a)) {
        std::fprintf(stderr, "net: %s: [%lld, %lld, %lld, %lld] with [%lld, %lld, %lld, %lld]\n", what,
                     (long long)a->ne[0], (long long)a->ne[1], (long long)a->ne[2], (long long)a->ne[3],
                     (long long)b->ne[0], (long long)b->ne[1], (long long)b->ne[2], (long long)b->ne[3]);
        throw std::runtime_error(std::string("net: cannot broadcast in ") + what);
    }
    return divide ? ggml_div(c, a, b) : ggml_mul(c, a, b);
}

// ---------------------------------------------------------------------------------------------- GGUF
// The GGUF is an untrusted download: it is only read through ggml's gguf API (gguf_init_from_file with a tensor
// context) and every tensor is validated by name and element count before use.
struct GgufData {
    gguf_context* gc = nullptr;
    ggml_context* tc = nullptr;       // tensor descriptors + data, created by gguf_init_from_file
    bool ok = false;
    explicit GgufData(const std::string& path) {
        gguf_init_params p {};
        p.no_alloc = false;
        p.ctx = &tc;
        gc = gguf_init_from_file(path.c_str(), p);
        ok = gc && tc;
        if (!ok) {
            if (gc) gguf_free(gc);
            gc = nullptr;
            throw std::runtime_error("net: cannot read GGUF " + path);
        }
    }
    ~GgufData() {
        gguf_free(gc);
        if (tc) ggml_free(tc);
    }
    GgufData(const GgufData&) = delete;
    GgufData& operator=(const GgufData&) = delete;
    // integer metadata with a default (missing key -> the B model's value)
    int64_t kv(const char* key, int64_t def) const {
        const int64_t id = gguf_find_key(gc, key);
        return id < 0 ? def : (int64_t)gguf_get_val_u32(gc, id);
    }
    // `name` = PyTorch module path without the "weights/" prefix
    const ggml_tensor* find(const std::string& name) const {
        const int64_t id = gguf_find_tensor(gc, ("weights/" + name).c_str());
        if (id < 0) return nullptr;
        return ggml_get_tensor(tc, gguf_get_tensor_name(gc, id));
    }
    const ggml_tensor* need(const std::string& name, int64_t numel) const {
        const ggml_tensor* t = find(name);
        if (!t) throw std::runtime_error("net: GGUF has no tensor weights/" + name);
        if (ggml_nelements(t) != numel) {
            throw std::runtime_error("net: weights/" + name + " has " + std::to_string(ggml_nelements(t)) + " elements, expected " + std::to_string(numel));
        }
        return t;
    }
};

// GGUF tensor -> f32 (F16 / F32 / Q8_0), element order as stored
std::vector<float> to_f32(const ggml_tensor* t) {
    const int64_t n = ggml_nelements(t);
    std::vector<float> out((size_t)n);
    if (t->type == GGML_TYPE_F16) {
        ggml_fp16_to_fp32_row((const ggml_fp16_t*)t->data, out.data(), n);
    } else if (t->type == GGML_TYPE_F32) {
        std::memcpy(out.data(), t->data, (size_t)n * 4);
    } else if (t->type == GGML_TYPE_Q8_0 && n % 32 == 0) {
        const uint8_t* p = (const uint8_t*)t->data;
        for (int64_t blk = 0; blk < n / 32; ++blk) {
            uint16_t dh;
            std::memcpy(&dh, p + (size_t)blk * 34, 2);
            const float d = ggml_fp16_to_fp32(dh);
            for (int j = 0; j < 32; ++j) out[(size_t)(blk * 32 + j)] = d * (float)(int8_t)p[(size_t)blk * 34 + 2 + j];
        }
    } else {
        throw std::runtime_error(std::string("net: unsupported weight type ") + ggml_type_name(t->type));
    }
    return out;
}

// ---------------------------------------------------------------------------------------------- weights
struct Lin { ggml_tensor* w = nullptr; ggml_tensor* b = nullptr; };          // w [in, out], b [out, 1]
struct BlockW {                                                             // one TransformerBlock (time or band sub-block)
    ggml_tensor* n1 = nullptr; ggml_tensor* n2 = nullptr;                    // RMSNorm scales [dim, 1]
    ggml_tensor* nq = nullptr; ggml_tensor* nk = nullptr;                    // QK-norm scales [dim, 1]
    ggml_tensor* nrw = nullptr;                                              // fused nrrope weights f32 [5*dim]: qkv bias | nq | nk
    Lin qkv, proj, gu, dn;                                                  // gu = gate | up fused along the output
};
struct MixW {                                                               // TimeMixBlock
    ggml_tensor* dense = nullptr;   // [896, 128]: depthwise 7-tap conv as a dense GEMM over im2col patches (K = tap*128 + ch)
    ggml_tensor* pw_b = nullptr, * norm = nullptr, * gamma = nullptr, * beta = nullptr;
    Lin pj, po;
};
struct FineW { BlockW fb; MixW mix; };                                      // pre / post block
struct Weights {
    std::vector<BlockW> layers;                                             // [2l] = time sub-block, [2l + 1] = band sub-block
    FineW pre, post;
    ggml_tensor* down_w = nullptr; ggml_tensor* down_b = nullptr;           // [512, 576] (K = frame offset*128 + ch), [576, 1]
    ggml_tensor* up_w = nullptr; ggml_tensor* up_b = nullptr;               // [576, 512] (N = frame offset*128 + ch), [128, 1]
    ggml_tensor* fnd = nullptr; ggml_tensor* fne = nullptr;                 // fusion norms [128, 1] (scale * sqrt(128))
    Lin fi, fo, heads;                                                      // fusion in / out, 4 stem heads fused [128, 512]
    ggml_tensor* rope = nullptr;                                            // f32 [2, 16, 8192] cos | sin table
};

// ---------------------------------------------------------------------------------------------- graph cache
struct Graph {
    std::string sig;
    ggml_context* ctx = nullptr;
    ggml_cgraph* gf = nullptr;
    ggml_gallocr* galloc = nullptr;
    ggml_tensor* wdebug = nullptr;                   // debug: the pre TimeMix dense matrix
    ggml_tensor* heads = nullptr;                       // stem heads [512, L, B] in the graph layout (for est)
    std::map<std::string, ggml_tensor*> out;            // captured tensors (reference names, reference layouts)
    long long last_use = 0;
    ~Graph() {
        if (galloc) ggml_gallocr_free(galloc);
        if (ctx) ggml_free(ctx);
    }
};

// Everything that decides the SHAPE of the step graph (values are inputs).
struct StepParams {
    int k = 0;                 // 4-frame blocks appended since the previous step
    int hi = 0, lo = 0, P = 0; // recomputed tokens [lo, hi), number of padding tokens (stream start)
    int e0 = 0, e1 = 0, c1 = 0;
    int nU = 0, nE = 0;        // tokens through up + fusion, emitted tokens
    int t0 = 0;                // first up-token inside the recomputed window (e0 - lo)
    int L = 0, lo_i = 0, i_start = 0, i_end = 0;   // post-block window (frames of the pf ring)
    int n_valid_pre = 0, n_valid_post = 0;         // frames entering the TimeMix GRN statistic
    bool emit = false;
    std::string sig() const {
        std::ostringstream os;
        os << k << '|' << P << '|' << nU << '|' << nE << '|' << t0 << '|' << n_valid_pre << '|' << n_valid_post;
        return os.str();
    }
};

// build helpers bound to a graph context
struct B {
    ggml_context* c;
    ggml_tensor* rms(ggml_tensor* x, ggml_tensor* s) const { return ggml_mul(c, ggml_rms_norm(c, x, kRmsEps), s); }
    ggml_tensor* add(ggml_tensor* a, ggml_tensor* b) const { return ggml_add(c, a, b); }
    ggml_tensor* mul(ggml_tensor* a, ggml_tensor* b) const { return binop("mul", c, a, b, false); }
    ggml_tensor* div(ggml_tensor* a, ggml_tensor* b) const { return binop("div", c, a, b, true); }
    ggml_tensor* r2(ggml_tensor* t, int64_t n0, int64_t n1) const { return ggml_reshape_2d(c, t, n0, n1); }
    ggml_tensor* r3(ggml_tensor* t, int64_t n0, int64_t n1, int64_t n2) const { return ggml_reshape_3d(c, t, n0, n1, n2); }
    ggml_tensor* r4(ggml_tensor* t, int64_t n0, int64_t n1, int64_t n2, int64_t n3) const { return ggml_reshape_4d(c, t, n0, n1, n2, n3); }
    ggml_tensor* vw3(ggml_tensor* t, int64_t n0, int64_t n1, int64_t n2, size_t nb1, size_t nb2, size_t off) const {
        return ggml_view_3d(c, t, n0, n1, n2, nb1, nb2, off);
    }
    ggml_tensor* vw4(ggml_tensor* t, int64_t n0, int64_t n1, int64_t n2, int64_t n3, size_t nb1, size_t nb2, size_t nb3, size_t off) const {
        return ggml_view_4d(c, t, n0, n1, n2, n3, nb1, nb2, nb3, off);
    }
};

}  // namespace

// ==================================================================================================
struct SubRoFormerNet::Impl {
    // config / modes
    StreamConfig cfg;
    bool is_metal = false, f32w = false, capture = true;
    int abl_attn = 0, abl_gemm = 0, bug_slot_shift = 0, debug = 0;
    int stop_layer = -1, skip_attn = 0;
    ggml_type wtype = GGML_TYPE_F32, imtype = GGML_TYPE_F32, kvtype = GGML_TYPE_F32;
    int R = 0, N = 0, W = 0, C = 0, Np = 0, max_k = 0;
    int D = kD, H = kH, FF = kFF, NL = kNL;          // model dims: srf.* GGUF metadata overrides (S' = 384/12/1024/6)
    // backend + weights
    ggml_backend_t backend = nullptr;
    ggml_context* wctx = nullptr;
    ggml_backend_buffer_t wbuf = nullptr;
    Weights w;
    std::vector<std::pair<ggml_tensor*, std::vector<const ggml_tensor*>>> wcat;   // native row concatenations
    std::vector<std::pair<ggml_tensor*, std::vector<float>>> wupload;             // f32 data waiting for the weight buffer
    // persistent state
    ggml_context* dctx = nullptr;
    ggml_backend_buffer_t dbuf = nullptr;
    std::vector<ggml_tensor*> kvring, kv_tmp;          // [2*32, Np, 18, B]: k rows [0,32), v rows [32,64) of every slot
    ggml_tensor* raw_ring = nullptr;                  // [128, C, B]
    ggml_tensor* pf_ring = nullptr;                   // [128, C, B]
    ggml_tensor* zeros3 = nullptr;                    // [128, 3, B]
    ggml_tensor* feats_in = nullptr;                  // [128, 4*max_k, B]
    ggml_tensor* pos_in = nullptr;                    // I32 [R]  RoPE position of each recomputed token
    ggml_tensor* ids_in = nullptr;                    // I32 [R]  K/V ring slot of each recomputed token
    ggml_tensor* mask_in = nullptr;                   // F32 [Np] additive attention mask over the ring slots
    ggml_tensor* tokmask_in = nullptr;                // F32 [576, R]  0 for padding tokens (every row = token mask)
    ggml_tensor* band_pos = nullptr;                  // I32 [128] = 0..127
    ggml_tensor* kdown = nullptr;                     // im2col kernel shapes (data never read)
    ggml_tensor* kmix = nullptr;
    ggml_tensor* abl_zeros = nullptr;                 // benchmark ablations
    ggml_tensor* abl_idx = nullptr;
    // streaming state (engine.py: NeuralCore.reset)
    int base = 0, pf_tok1 = 0;
    long long frames_in = 0;                          // frames pushed since reset (host mirror of the raw ring rotates)
    std::vector<float> raw_host;                      // [128, C, B] rotating mirror of the raw ring (features for est)
    std::vector<float> pending;                       // frames added since the previous step, (frame, channel, band)
    std::vector<float> feats_buf;                     // upload staging (channel | frame, band)
    std::vector<int64_t> last_slots, last_relq;
    std::vector<float> last_mask;                     // [N]
    // graphs
    std::map<std::string, std::unique_ptr<Graph>> graphs;
    std::unique_ptr<Graph> rebase_graph;
    int rebase_shift = 0;
    Graph* cur = nullptr;                             // graph of the last step
    long long clock = 0;

    Impl() = default;
    ~Impl();
    Impl(const Impl&) = delete;
    Impl& operator=(const Impl&) = delete;

    void init(const std::string& gguf, const StreamConfig& c, const std::string& backend_name, bool f32_weights);
    void init_backend(const std::string& name);
    void load_weights(const std::string& gguf);
    void init_data();
    void reset_state();
    ggml_tensor* mk_w(const std::vector<int64_t>& ne, ggml_type ty);
    ggml_tensor* mk_d(const std::vector<int64_t>& ne, ggml_type ty);
    void upload(ggml_tensor* t, const std::vector<float>& data);
    void flush_uploads();
    void read(ggml_tensor* t, std::vector<float>& out) const;

    Graph* get_graph(const StepParams& sp, long long& ns_build);
    Graph* build_graph(const StepParams& sp);
    void compute(Graph* g);
    void rebase(int shift);
    void set_inputs(const StepParams& sp);
};

// ==================================================================================================
// construction
// ==================================================================================================
SubRoFormerNet::Impl::~Impl() {
    cur = nullptr;
    graphs.clear();
    rebase_graph.reset();
    if (dbuf) ggml_backend_buffer_free(dbuf);
    if (dctx) ggml_free(dctx);
    if (wbuf) ggml_backend_buffer_free(wbuf);
    if (wctx) ggml_free(wctx);
    if (backend) ggml_backend_free(backend);
}

void SubRoFormerNet::Impl::init(const std::string& gguf, const StreamConfig& c, const std::string& backend_name, bool f32_weights) {
    cfg = c;
    R = c.R; N = c.N; W = c.W;
    C = kFPS * W + 3;
    Np = ((N + 31) / 32) * 32;
    if (c.A < 1 || R < c.S + c.A || N < R || W < R) throw std::runtime_error("net: invalid StreamConfig (need A >= 1, R >= S + A, N >= R, W >= R)");
    if (Np > 128) throw std::runtime_error("net: N must be <= 128");
    if (kFPS * W + 3 > 4096) throw std::runtime_error("net: W too large");
    f32w = f32_weights;
    wtype = f32w ? GGML_TYPE_F32 : GGML_TYPE_F16;
    capture = env_int("SRF_NET_CAPTURE", 0) != 0;   // reference captures (test_net): 1.2 ms per step, off by default
    abl_attn = env_int("SRF_NET_ABLATE_ATTN", 0);
    stop_layer = env_int("SRF_NET_STOP_LAYER", -1); // profiling aid: build only the first k main blocks (no emission)
    skip_attn = env_int("SRF_NET_SKIP_ATTN", 0);    // profiling aid: 1 = skip the time attention, 2 = skip the band attention
    abl_gemm = env_int("SRF_NET_ABLATE_GEMM", 0);
    bug_slot_shift = env_int("SRF_NET_BUG_SLOT_SHIFT", 0);
    debug = env_int("SRF_NET_DEBUG", 0);            // capture TimeMix internals as dbg_<pre|post>_* (verification aid)
    init_backend(backend_name);
    is_metal = ggml_backend_dev_type(ggml_backend_get_device(backend)) == GGML_BACKEND_DEVICE_TYPE_GPU;
    // im2col output type: F16 on Metal (the depthwise / patch GEMMs then take the fast f16-activation mul_mm path;
    // mul_mm stages f32 activations through half internally anyway, so the numbers do not change).  The elementwise
    // ops after those GEMMs are f32 (ggml_metal_op_bin only accepts f32 operands).
    imtype = (is_metal && !f32w && (env_int("SRF_NET_HACT", 6) & 4)) ? GGML_TYPE_F16 : GGML_TYPE_F32;
    kvtype = (is_metal && !f32w && env_int("SRF_NET_KV_F16", 1)) ? GGML_TYPE_F16 : GGML_TYPE_F32;
    load_weights(gguf);
    init_data();
    reset_state();
}

void SubRoFormerNet::Impl::init_backend(const std::string& name) {
    if (name == "metal") {
        backend = ggml_backend_metal_init();
    } else if (name == "cpu") {
        backend = ggml_backend_cpu_init();
    } else if (name == "auto") {
        ggml_backend_dev_t dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU);
        backend = dev ? ggml_backend_dev_init(dev, nullptr) : ggml_backend_cpu_init();
    } else {
        throw std::runtime_error("net: unknown backend '" + name + "' (cpu | metal | auto)");
    }
    if (!backend) throw std::runtime_error("net: cannot create backend " + name);
    const int nth = env_int("SRF_NET_THREADS", 0);
    if (nth > 0 && ggml_backend_dev_type(ggml_backend_get_device(backend)) == GGML_BACKEND_DEVICE_TYPE_CPU) {
        ggml_backend_cpu_set_n_threads(backend, nth);
    }
}

ggml_tensor* SubRoFormerNet::Impl::mk_w(const std::vector<int64_t>& ne, ggml_type ty) {
    return ggml_new_tensor(wctx, ty, (int)ne.size(), ne.data());
}
ggml_tensor* SubRoFormerNet::Impl::mk_d(const std::vector<int64_t>& ne, ggml_type ty) {
    return ggml_new_tensor(dctx, ty, (int)ne.size(), ne.data());
}

// Weights are filled in two phases: upload() only records (tensor, f32 data); the copies to the backend happen in
// flush_uploads() once the weight buffer exists (ggml_backend_alloc_ctx_tensors).
void SubRoFormerNet::Impl::upload(ggml_tensor* t, const std::vector<float>& data) {
    if ((int64_t)data.size() != ggml_nelements(t)) {
        std::fprintf(stderr, "net: upload size mismatch: tensor %s type %s ne [%lld, %lld, %lld, %lld] but %zu values\n", ggml_get_name(t),
                     ggml_type_name(t->type), (long long)t->ne[0], (long long)t->ne[1], (long long)t->ne[2], (long long)t->ne[3], data.size());
        throw std::runtime_error("net: upload size mismatch");
    }
    if (t->type != GGML_TYPE_F32 && t->type != GGML_TYPE_F16) throw std::runtime_error("net: cannot store f32 data in a " + std::string(ggml_type_name(t->type)) + " tensor");
    wupload.emplace_back(t, data);
}

void SubRoFormerNet::Impl::flush_uploads() {
    std::vector<uint16_t> h;
    for (auto& u : wupload) {
        ggml_tensor* t = u.first;
        if (t->type == GGML_TYPE_F32) {
            ggml_backend_tensor_set(t, u.second.data(), 0, u.second.size() * 4);
        } else {
            h.resize(u.second.size());
            ggml_fp32_to_fp16_row(u.second.data(), (ggml_fp16_t*)h.data(), (int64_t)u.second.size());
            ggml_backend_tensor_set(t, h.data(), 0, h.size() * 2);
        }
    }
    wupload.clear();
}

void SubRoFormerNet::Impl::load_weights(const std::string& path) {
    GgufData g(path);
    D = (int)g.kv("srf.dim", kD);
    FF = (int)g.kv("srf.ffn", kFF);
    NL = (int)g.kv("srf.n_layers", kNL);
    if (D <= 0 || D % kDH != 0 || FF <= 0 || NL <= 0 || NL > 24)
        throw std::runtime_error("net: invalid srf.* model dims in the GGUF");
    H = D / kDH;
    wctx = ggml_init({(size_t)(32 << 20), nullptr, true});
    if (!wctx) throw std::runtime_error("net: cannot create the weight context");
    auto scalar = [&](ggml_tensor*& dst, const std::string& name, int64_t n) {   // 1-D weights are always f32
        dst = mk_w({n, 1}, GGML_TYPE_F32);
        upload(dst, to_f32(g.need(name, n)));
    };
    // torch Linear (out, in) + bias (out) -> w [in, out], b [out, 1].  Native mode keeps the GGUF type and layout
    // (the GGUF dims of a 2-D weight are already [in, out]); f32 mode expands everything.
    auto lin = [&](Lin& l, const std::string& base, int64_t out, int64_t in) {
        const ggml_tensor* wt = g.need(base + ".weight", out * in);
        const ggml_tensor* bt = g.need(base + ".bias", out);
        if (f32w) {
            l.w = mk_w({in, out}, GGML_TYPE_F32); upload(l.w, to_f32(wt));
            l.b = mk_w({out, 1}, GGML_TYPE_F32); upload(l.b, to_f32(bt));
            return;
        }
        const bool dims2d = wt->ne[0] == in && wt->ne[1] == out;
        const bool dims4d = wt->ne[0] == 1 && wt->ne[1] == 1 && wt->ne[2] == in && wt->ne[3] == out;   // 1x1 conv
        if ((!dims2d && !dims4d) || bt->ne[0] != out) throw std::runtime_error("net: unexpected dims of weights/" + base);
        l.w = mk_w({in, out}, wt->type);
        l.b = mk_w({out, 1}, GGML_TYPE_F32); upload(l.b, to_f32(bt));
        wcat.push_back({l.w, {wt}});
    };
    // several [K, Ni] tensors of one block fused along the output axis (byte concatenation of whole rows)
    auto fused = [&](ggml_tensor*& dst, const std::vector<const ggml_tensor*>& parts, int64_t K) {
        int64_t ntot = 0;
        bool same = true;
        for (const ggml_tensor* t : parts) {
            if (ggml_nelements(t) % K != 0) throw std::runtime_error("net: cannot fuse a tensor whose length is not a multiple of K");
            ntot += ggml_nelements(t) / K;
            same = same && t->type == parts[0]->type;
        }
        if (f32w || !same) {
            std::vector<float> all;
            for (const ggml_tensor* t : parts) { std::vector<float> a = to_f32(t); all.insert(all.end(), a.begin(), a.end()); }
            dst = mk_w({K, ntot}, (f32w || K == 1) ? GGML_TYPE_F32 : GGML_TYPE_F16);   // vectors (K == 1) stay f32
            upload(dst, all);
        } else if (K == 1) {                                              // vectors (bias pairs) are always f32
            std::vector<float> all;
            for (const ggml_tensor* t : parts) { std::vector<float> a = to_f32(t); all.insert(all.end(), a.begin(), a.end()); }
            dst = mk_w({K, ntot}, GGML_TYPE_F32);
            upload(dst, all);
        } else {
            dst = mk_w({K, ntot}, parts[0]->type);
            wcat.push_back({dst, parts});
        }
    };
    auto load_block = [&](BlockW& bw, const std::string& base, int64_t dim, int64_t ffn) {
        lin(bw.qkv, base + ".attn.qkv_linear", 3 * dim, dim);
        lin(bw.proj, base + ".attn.proj", dim, dim);
        scalar(bw.n1, base + ".norm1.scale", dim);
        scalar(bw.n2, base + ".norm2.scale", dim);
        scalar(bw.nq, base + ".attn.norm_q.scale", dim);
        scalar(bw.nk, base + ".attn.norm_k.scale", dim);
        {   // fused nrrope weights: qkv bias [3d] | q norm scale [d] | k norm scale [d]
            std::vector<float> nr = to_f32(g.need(base + ".attn.qkv_linear.bias", 3 * dim));
            std::vector<float> sq = to_f32(g.need(base + ".attn.norm_q.scale", dim));
            std::vector<float> sk = to_f32(g.need(base + ".attn.norm_k.scale", dim));
            nr.insert(nr.end(), sq.begin(), sq.end());
            nr.insert(nr.end(), sk.begin(), sk.end());
            bw.nrw = mk_w({5 * dim, 1}, GGML_TYPE_F32);
            upload(bw.nrw, nr);
        }
        // gate | up along the output (torch: gate, value = chunk(2) of nothing: two separate Linears)
        fused(bw.gu.w, {g.need(base + ".ffn.gate_proj.weight", ffn * dim), g.need(base + ".ffn.up_proj.weight", ffn * dim)}, dim);
        fused(bw.gu.b, {g.need(base + ".ffn.gate_proj.bias", ffn), g.need(base + ".ffn.up_proj.bias", ffn)}, 1);
        bw.gu.b = ggml_reshape_2d(wctx, bw.gu.b, 2 * ffn, 1);
        lin(bw.dn, base + ".ffn.down_proj", dim, ffn);
    };
    auto load_mix = [&](MixW& m, const std::string& base) {
        // depthwise conv (kernel 7, zero padding 3, bias): im2col patch index = tap * 128 + channel
        std::vector<float> pwf = to_f32(g.need(base + ".pwconv.weight", 7 * kFD));     // GGUF [7, 1, 128]: tap + 7 * out
        std::vector<float> dense((size_t)kFD * 7 * kFD, 0.f);                         // [out][in * 7 + tap], block diagonal
        for (int o = 0; o < kFD; ++o) for (int tap = 0; tap < 7; ++tap) dense[(size_t)o * (kFD * 7) + tap * kFD + o] = pwf[(size_t)(tap + 7 * o)];
        m.dense = mk_w({kFD * 7, kFD}, wtype); upload(m.dense, dense);
        scalar(m.pw_b, base + ".pwconv.bias", kFD);
        scalar(m.norm, base + ".norm.scale", kFD);
        lin(m.pj, base + ".proj", 2 * kFFS, kFD);
        scalar(m.gamma, base + ".grn.gamma", kFFS);
        scalar(m.beta, base + ".grn.beta", kFFS);
        lin(m.po, base + ".proj_out", kFD, kFFS);
    };
    w.layers.resize(2 * NL);
    for (int l = 0; l < NL; ++l) {
        const std::string b = "blocks." + std::to_string(l);
        load_block(w.layers[(size_t)(2 * l)], b + ".time_block", D, FF);
        load_block(w.layers[(size_t)(2 * l + 1)], b + ".freq_block", D, FF);
    }
    load_block(w.pre.fb, "pre_blocks.0.freq_block", kFD, kFFS);
    load_mix(w.pre.mix, "pre_blocks.0.time_block");
    load_block(w.post.fb, "post_blocks.0.freq_block", kFD, kFFS);
    load_mix(w.post.mix, "post_blocks.0.time_block");

    // patch convs.  GGUF dims [1, 4, 128, D] = (kw, j, c, d): element (j, c, d) is stored at j + 4*c + 512*d
    {
        std::vector<float> dw = to_f32(g.need("down.weight", (int64_t)D * 512));   // W[d, c, j]
        std::vector<float> uw = to_f32(g.need("up.weight", (int64_t)D * 512));     // Wt[d, c, j]
        std::vector<float> dw2((size_t)512 * D), uw2((size_t)D * 512);
        for (int d = 0; d < D; ++d) for (int c = 0; c < 128; ++c) for (int j = 0; j < 4; ++j) {
            const size_t src = (size_t)(j + 4 * c + 512 * d), kk = (size_t)(j * 128 + c);
            dw2[(size_t)d * 512 + kk] = dw[src];        // K index of im2col: j * 128 + c
            uw2[kk * D + (size_t)d] = uw[src];          // N index of the GEMM: j * 128 + c  (output is (ch | frame, band))
        }
        w.down_w = mk_w({512, D}, wtype); upload(w.down_w, dw2);
        w.up_w = mk_w({D, 512}, wtype); upload(w.up_w, uw2);
        scalar(w.down_b, "down.bias", D);
        scalar(w.up_b, "up.bias", 128);
    }
    // SiLUFusion.  RMSNorm2d is x / (||x|| * 128^-0.5 + 1e-8) * scale = x / (||x|| + 1e-8 * sqrt(128)) * (scale * sqrt(128));
    // ggml_l2_norm(x, eps) = x / max(||x||, eps), so eps = 1e-8 * sqrt(128) and the factor goes into the scale.
    {
        const float s = std::sqrt((float)kFD);
        std::vector<float> nd = to_f32(g.need("fusion.norm_dec.scale", kFD)), ne = to_f32(g.need("fusion.norm_enc.scale", kFD));
        for (auto& v : nd) v *= s;
        for (auto& v : ne) v *= s;
        w.fnd = mk_w({kFD, 1}, GGML_TYPE_F32); upload(w.fnd, nd);
        w.fne = mk_w({kFD, 1}, GGML_TYPE_F32); upload(w.fne, ne);
        lin(w.fi, "fusion.proj_in", 512, 2 * kFD);
        lin(w.fo, "fusion.proj_out", kFD, 2 * kFD);
    }
    // four stem heads (1x1 convs) fused along the output
    {
        std::vector<const ggml_tensor*> wt, bt;
        for (int s = 0; s < kStems; ++s) {
            const std::string b = "stem_mask_heads." + std::to_string(s);
            wt.push_back(g.need(b + ".weight", 128 * 128));
            bt.push_back(g.need(b + ".bias", 128));
        }
        fused(w.heads.w, wt, 128);
        fused(w.heads.b, bt, 1);
        w.heads.b = ggml_reshape_2d(wctx, w.heads.b, kStems * 128, 1);
    }
    // RoPE table: GGUF rope.w [2, 16, 8192] (cos | sin, pair, position); the fp16 rounding is part of the reference
    w.rope = mk_w({2, 16, 8192}, GGML_TYPE_F32);
    upload(w.rope, to_f32(g.need("rope.w", 2 * 16 * 8192)));

    wbuf = ggml_backend_alloc_ctx_tensors(wctx, backend);
    if (!wbuf) throw std::runtime_error("net: cannot allocate the weight buffer");
    flush_uploads();
    for (auto& p : wcat) {   // native row concatenations: whole rows are contiguous in [K, N] tensors
        if (p.second.empty()) continue;
        std::vector<uint8_t> bytes(ggml_nbytes(p.first));
        size_t off = 0;
        for (const ggml_tensor* t : p.second) {
            std::memcpy(bytes.data() + off, t->data, ggml_nbytes(t));
            off += ggml_nbytes(t);
        }
        if (off != bytes.size()) throw std::runtime_error("net: fused tensor size mismatch");
        ggml_backend_tensor_set(p.first, bytes.data(), 0, bytes.size());
    }
    wcat.clear();
}

void SubRoFormerNet::Impl::init_data() {
    dctx = ggml_init({(size_t)(8 << 20), nullptr, true});
    if (!dctx) throw std::runtime_error("net: cannot create the state context");
    const int64_t Bn = kBands;
    for (int l = 0; l < NL; ++l) {
        kvring.push_back(mk_d({2 * kDH, Np, H, Bn}, kvtype));
        kv_tmp.push_back(mk_d({kDH, Np, H, Bn}, GGML_TYPE_F32));       // re-base scratch (k half only)
    }
    max_k = C / kFPS;                                  // a step digests at most a full ring of frames
    raw_ring = mk_d({kFD, C, Bn}, GGML_TYPE_F32);
    pf_ring = mk_d({kFD, C, Bn}, GGML_TYPE_F32);
    zeros3 = mk_d({kFD, 3, Bn}, GGML_TYPE_F32);
    feats_in = mk_d({kFD, 4 * max_k, Bn}, GGML_TYPE_F32);
    pos_in = mk_d({R}, GGML_TYPE_I32);
    ids_in = mk_d({R}, GGML_TYPE_I32);
    mask_in = mk_d({Np}, GGML_TYPE_F32);
    tokmask_in = mk_d({D, R}, GGML_TYPE_F32);
    band_pos = mk_d({Bn}, GGML_TYPE_I32);
    kdown = mk_d({kFD, 4}, GGML_TYPE_F32);
    kmix = mk_d({kFD, 7}, GGML_TYPE_F32);
    abl_zeros = mk_d({4096, 1}, GGML_TYPE_F32);
    abl_idx = mk_d({8192}, GGML_TYPE_I32);
    dbuf = ggml_backend_alloc_ctx_tensors(dctx, backend);
    if (!dbuf) throw std::runtime_error("net: cannot allocate the state buffer");
    raw_host.assign((size_t)kFD * C * Bn, 0.f);
    feats_buf.assign((size_t)kFD * 4 * max_k * Bn, 0.f);
    last_slots.assign(R, 0);
    last_relq.assign(R, 0);
    last_mask.assign((size_t)N, 0.f);
}

void SubRoFormerNet::Impl::reset_state() {
    if (dbuf) ggml_backend_buffer_clear(dbuf, 0);
    if (band_pos) {
        std::vector<int32_t> bp(kBands);
        for (int i = 0; i < kBands; ++i) bp[(size_t)i] = i;
        ggml_backend_tensor_set(band_pos, bp.data(), 0, bp.size() * 4);
    }
    base = pf_tok1 = 0;
    frames_in = 0;
    std::fill(raw_host.begin(), raw_host.end(), 0.f);
    std::fill(feats_buf.begin(), feats_buf.end(), 0.f);
    pending.clear();
    std::fill(last_slots.begin(), last_slots.end(), 0);
    std::fill(last_relq.begin(), last_relq.end(), 0);
    std::fill(last_mask.begin(), last_mask.end(), 0.f);
    cur = nullptr;
}

void SubRoFormerNet::Impl::read(ggml_tensor* t, std::vector<float>& out) const {
    out.resize((size_t)ggml_nelements(t));
    if (out.empty()) return;
    if (!ggml_is_contiguous(t)) throw std::runtime_error("net: read: tensor is not contiguous");
    if (t->type == GGML_TYPE_F32) {
        ggml_backend_tensor_get(t, out.data(), 0, out.size() * 4);
    } else if (t->type == GGML_TYPE_F16) {
        std::vector<uint16_t> h(out.size());
        ggml_backend_tensor_get(t, h.data(), 0, h.size() * 2);
        for (size_t i = 0; i < out.size(); ++i) out[i] = ggml_fp16_to_fp32(h[i]);
    } else {
        throw std::runtime_error("net: read: unsupported tensor type");
    }
}

// ==================================================================================================
// graph construction
// ==================================================================================================
Graph* SubRoFormerNet::Impl::get_graph(const StepParams& sp, long long& ns_build) {
    const std::string sig = sp.sig();
    auto it = graphs.find(sig);
    if (it != graphs.end()) { ns_build = 0; return it->second.get(); }
    const long long t0 = now_ns();
    Graph* g = build_graph(sp);
    ns_build = now_ns() - t0;
    if ((int)graphs.size() >= kMaxCachedGraphs) {   // evict the least recently used graph
        auto lru = graphs.begin();
        for (auto i = graphs.begin(); i != graphs.end(); ++i) if (i->second->last_use < lru->second->last_use) lru = i;
        if (cur == lru->second.get()) cur = nullptr;
        graphs.erase(lru);
    }
    graphs[sig].reset(g);
    return g;
}

void SubRoFormerNet::Impl::compute(Graph* g) {
    if (!ggml_gallocr_alloc_graph(g->galloc, g->gf)) {
        if (!ggml_gallocr_reserve(g->galloc, g->gf)) throw std::runtime_error("net: cannot reserve the graph memory");
        if (!ggml_gallocr_alloc_graph(g->galloc, g->gf)) throw std::runtime_error("net: cannot allocate the graph");
    }
    if (ggml_backend_graph_compute(backend, g->gf) != GGML_STATUS_SUCCESS) throw std::runtime_error("net: graph compute failed");
    ggml_backend_synchronize(backend);
}

Graph* SubRoFormerNet::Impl::build_graph(const StepParams& sp) {
    std::unique_ptr<Graph> g(new Graph);
    g->sig = sp.sig();
    g->ctx = ggml_init({(size_t)(16 << 20), nullptr, true});
    if (!g->ctx) throw std::runtime_error("net: cannot create the graph context");
    ggml_context* ctx = g->ctx;
    const B b{ctx};
    const int64_t Bn = kBands;
    const int nR = R, nC = C;
    const float attn_scale = 1.0f / std::sqrt((float)kDH);
    std::vector<ggml_tensor*> roots;

    auto cap = [&](const std::string& name, ggml_tensor* t) {
        ggml_set_name(t, name.c_str());
        if (!capture) return;
        ggml_set_output(t);
        g->out[name] = t;
        roots.push_back(t);
    };
    // NOTE ggml_permute(ctx, a, p0, p1, p2, p3) in this ggml version sends input axis i to result axis pi.
    // Reference files are contiguous torch tensors (d, t, f) = ggml ne [f, t, d]: a capture is the contiguous
    // tensor with that ne, so the dump is a plain memory copy.
    auto cap_dtf = [&](const std::string& name, ggml_tensor* t) {          // t is 3-D (d | t, f)
        if (!capture) return;
        cap(name, ggml_cont(ctx, ggml_permute(ctx, t, 2, 1, 0, 3)));      // -> (f | t, d)
    };
    auto cap_dtf_bt = [&](const std::string& name, ggml_tensor* t) {       // t is 3-D (d | f, t): band-block output
        if (!capture) return;
        cap(name, ggml_cont(ctx, ggml_permute(ctx, t, 2, 0, 1, 3)));      // -> (f | t, d)
    };
    // benchmark ablations: a GEMM becomes a zero fill of the same output shape, attention a copy of q
    auto mm = [&](ggml_tensor* wgt, ggml_tensor* x) -> ggml_tensor* {
        if (!abl_gemm) return ggml_mul_mat(ctx, wgt, x);
        const int64_t n0 = wgt->ne[1], rows = ggml_nrows(x);
        ggml_tensor* z = ggml_get_rows(ctx, ggml_view_2d(ctx, abl_zeros, n0, 1, n0 * 4, 0), ggml_view_1d(ctx, abl_idx, rows, 0));
        const int64_t ne[4] = {n0, x->ne[1], x->ne[2], x->ne[3]};
        return ggml_reshape(ctx, z, ggml_new_tensor(ctx, GGML_TYPE_F32, 4, ne));
    };
    auto lin = [&](const Lin& l, ggml_tensor* x) -> ggml_tensor* { return b.add(mm(l.w, x), l.b); };
    // activation type for the pieces where F16 storage is SAFE and faster (the mul_mm f16-activation kernels
    // stage src1 through half, ~1.75x on these shapes).  The residual stream and the normed FFN inputs must stay
    // F32: this network's true activations exceed the f16 range (upin reaches ~65520), so storing them in f16
    // saturates at +-65504 and poisons the stream (verified: test_net rel ~270 at s27 upin).  Safe (0 test
    // failures): the attention output and the im2col output.  Bits (bisection aid): 1 = f16 rms, 2 = f16 attention
    // output, 4 = f16 im2col, 8 = f16 add3, 16 = f16 swiglu.
    const ggml_type ot = (is_metal && !f32w) ? GGML_TYPE_F16 : GGML_TYPE_F32;
    const int hact = env_int("SRF_NET_HACT", 6);
    const ggml_type rt = (hact & 1) ? ot : GGML_TYPE_F32;  // residual / activation stream (rms outputs)
    const ggml_type at = (hact & 2) ? ot : GGML_TYPE_F32;  // attention output
    const ggml_type a3t = (hact & 8) ? ot : GGML_TYPE_F32; // add3 outputs (residual stream tensors)
    const ggml_type swt = (hact & 16) ? ot : GGML_TYPE_F32; // swiglu outputs
    const size_t es = ggml_type_size(a3t);
    auto attn = [&](ggml_tensor* q4, ggml_tensor* k4, ggml_tensor* v4, ggml_tensor* msk) -> ggml_tensor* {
        return abl_attn ? ggml_cont(ctx, q4) : ggml_srf_attn(ctx, q4, k4, v4, msk, attn_scale, at);
    };

    // TimeMixBlock over the frames of x (channel | frame, band), for every band.  Its GRN statistic is a per-channel L2
    // norm over the frames of the window, taken over the newest `n_valid` frames only (engine.py: _time_mix).
    // pwconv = depthwise 7-tap conv with zero padding 3 = dense GEMM [128, 896] over im2col patches (tap, channel).
    auto dbgc = [&](const char* tag, const char* what, ggml_tensor* t) {   // debug capture in the reference layout
        if (debug) cap(std::string("dbg_") + tag + '_' + what, ggml_cont(ctx, t));
    };
    auto time_mix = [&](ggml_tensor* x, int n_valid, const MixW& wm, const char* tag) -> ggml_tensor* {
        const int64_t Cx = x->ne[1];
        ggml_tensor* pad = b.vw3(zeros3, kFD, 3, Bn, f4(kFD), f4(3 * kFD), 0);
        ggml_tensor* xp = ggml_concat(ctx, ggml_concat(ctx, pad, x, 1), pad, 1);                       // [128, Cx + 6, B]
        ggml_tensor* im = ggml_im2col(ctx, kmix, b.r4(xp, kFD, Cx + 6, 1, Bn), 1, 1, 0, 0, 1, 1, true, imtype);
        ggml_tensor* h = b.add(b.r2(mm(wm.dense, b.r2(im, kFD * 7, Cx * Bn)), kFD, Cx * Bn), wm.pw_b); // [128, Cx * B]
        dbgc(tag, "pw", b.r3(h, kFD, Cx, Bn));                                                       // (band, frame, dim)
        dbgc(tag, "im", ggml_reshape_4d(ctx, im, kFD * 7, 1, Cx, Bn));                               // [896 (tap, ch), 1, frame, band]
        dbgc(tag, "xp", xp);                                                                         // [128, frame + 6, band]
        ggml_tensor* hid = ggml_srf_swiglu(ctx, mm(wm.pj.w, ggml_srf_rms(ctx, h, wm.norm, nullptr, kRmsEps, GGML_TYPE_F32)), wm.pj.b, GGML_TYPE_F32);   // [341, Cx * B]  (bias fused into the SwiGLU)
        dbgc(tag, "hid", b.r3(hid, kFFS, Cx, Bn));                                                   // (band, frame, hidden)
        ggml_tensor* hv = b.vw3(hid, kFFS, n_valid, Bn, f4(kFFS), f4(Cx * kFFS), f4((Cx - n_valid) * kFFS));
        ggml_tensor* g2 = ggml_sqrt(ctx, ggml_sum_rows(ctx, ggml_sqr(ctx, ggml_cont(ctx, ggml_permute(ctx, hv, 1, 0, 2, 3)))));   // [1, 341, B] = Gx
        ggml_tensor* gx = ggml_cont(ctx, ggml_permute(ctx, g2, 1, 0, 2, 3));                                                 // [341, 1, B]
        ggml_tensor* den = ggml_scale_bias(ctx, ggml_sum_rows(ctx, gx), 1.0f / kFFS, 1e-6f);                                 // [1, 1, B]
        ggml_tensor* nx = ggml_cont(ctx, ggml_permute(ctx, b.div(g2, den), 1, 0, 2, 3));                             // [341, 1, B] = Nx
        dbgc(tag, "gx", gx);                                                                          // (band, 1, hidden)
        ggml_tensor* a1 = b.mul(b.r3(hid, kFFS, Cx, Bn), nx);                                                                // h * Nx
        ggml_tensor* a3 = b.add(b.add(b.mul(a1, wm.gamma), wm.beta), b.r3(hid, kFFS, Cx, Bn));
        ggml_tensor* po = b.add(b.r2(mm(wm.po.w, a3), kFD, Cx * Bn), wm.po.b);                          // [128, Cx * B]
        dbgc(tag, "po", b.r3(po, kFD, Cx, Bn));                                                      // (band, frame, dim)
        return b.add(x, b.r3(po, kFD, Cx, Bn));
    };
    // TransformerBlock over the 128 bands (sequence = bands, RoPE positions 0..127), independently per token.
    // x: logical (dim | band, token), rows contiguous.  Output: contiguous [dim, 128, R] (memory token, band, d).
    // out_ty = the block output type: F16 (ot) where the consumer accepts F16, F32 where it must stay F32 (the pre
    // block feeds the f32-only im2col input path).
    auto band_block = [&](ggml_tensor* x, const BlockW& wb, int dim, int heads, int ntok, ggml_type out_ty) -> ggml_tensor* {
        const size_t r3 = f4(3 * dim);
        ggml_tensor* hn = ggml_srf_rms(ctx, x, wb.n1, nullptr, kRmsEps, rt);                          // [dim, 128, ntok]
        ggml_tensor* y = ggml_srf_nrrope(ctx, b.r3(mm(wb.qkv.w, b.r2(hn, dim, Bn * ntok)), 3 * dim, Bn, ntok),
                                         band_pos, w.rope, wb.nrw, kRmsEps);                         // [3*dim, 128, ntok]
        ggml_tensor* o = attn(b.vw4(y, kDH, heads, Bn, ntok, f4(kDH), r3, r3 * (size_t)Bn, 0),
                              b.vw4(y, kDH, heads, Bn, ntok, f4(2 * kDH), r3, r3 * (size_t)Bn, f4(dim)),
                              b.vw4(y, kDH, heads, Bn, ntok, f4(2 * kDH), r3, r3 * (size_t)Bn, f4(dim + kDH)), nullptr);  // [32, heads, 128, ntok]
        const size_t oes = ggml_type_size(o->type);                   // element size of the attention output
        ggml_tensor* proj = mm(wb.proj.w, b.vw4(o, dim, Bn, 1, ntok, dim * oes, 0, dim * oes * (size_t)Bn, 0));
        ggml_tensor* h1 = ggml_srf_add3(ctx, b.r3(proj, dim, Bn, ntok), wb.proj.b, x, a3t);
        static bool dbg_once = false; if (debug && !dbg_once) { dbg_once = true; cap("dbg_bb_hn", ggml_cont(ctx, hn)); cap("dbg_bb_o", ggml_cont(ctx, o)); cap("dbg_bb_h1", ggml_cont(ctx, h1)); }
        ggml_tensor* f = ggml_srf_swiglu(ctx, mm(wb.gu.w, b.r2(ggml_srf_rms(ctx, h1, wb.n2, nullptr, kRmsEps, rt), dim, Bn * ntok)), wb.gu.b, swt);
        static int dbg_i = 0;                                 // SRF_NET_DEBUG: capture the first band_block's internals
        if (debug && dbg_i < 2) {
            if (dbg_i == 0) cap("dbg_bb_dn", mm(wb.dn.w, f));
            else cap("dbg_bb_f", ggml_cont(ctx, f));
            ++dbg_i;
        }
        return ggml_srf_add3(ctx, b.r3(mm(wb.dn.w, f), dim, Bn, ntok), wb.dn.b, h1, out_ty);   // [dim, 128, ntok]
    };

    // ---------------------------------------------------------------- raw ring + pre block
    ggml_tensor* raw_old = b.vw3(raw_ring, kFD, nC - 4 * sp.k, Bn, f4(kFD), f4(nC * kFD), f4(4 * sp.k * kFD));
    ggml_tensor* raw_new = b.vw3(feats_in, kFD, 4 * sp.k, Bn, f4(kFD), f4(4 * max_k * kFD), 0);
    ggml_tensor* raw = ggml_cpy(ctx, ggml_concat(ctx, raw_old, raw_new, 1), raw_ring);                // view of the ring
    ggml_tensor* tm = time_mix(raw, sp.n_valid_pre, w.pre.mix, "pre");                                // [128, C, B]
    if (debug) {
        cap("dbg_dense", ggml_cont(ctx, w.pre.mix.dense));
        cap("dbg_raw_in", ggml_cont(ctx, raw));
    }
    ggml_tensor* pre_bt = b.vw3(tm, kFD, Bn, 4 * nR, f4(nC * kFD), f4(kFD), f4((nC - 4 * nR) * kFD));      // newest 4R frames, (d | band, frame)
    ggml_tensor* pre = band_block(pre_bt, w.pre.fb, kFD, kHS, 4 * nR, GGML_TYPE_F32);                 // [128, B, 4R], memory (frame, band, d); F32: feeds the f32-only im2col path
    cap_dtf_bt("pre", pre);                                                                               // reference (d, frame, band)
    ggml_tensor* pre_c = ggml_cont(ctx, b.vw4(pre, kFD, 4 * nR, 1, Bn, f4(kFD) * (size_t)Bn, 0, f4(kFD), 0));   // [128, 4R, B] (d | frame, band)
    ggml_tensor* im = ggml_im2col(ctx, kdown, b.r4(pre_c, kFD, 4 * nR, 1, Bn), 1, kFPS, 0, 0, 1, 1, true, imtype);
        ggml_tensor* tok = b.r3(b.add(mm(w.down_w, b.r2(im, 512, nR * Bn)), w.down_b), D, nR, Bn);         // [D, R, B]
    cap_dtf("tok", tok);

    // padding tokens (token index < 0 at the stream start) are reset to exactly zero after each sub-block
    ggml_tensor* pm_tt = nullptr, * pm_bb = nullptr;
    if (sp.P > 0) {
        pm_tt = b.vw4(tokmask_in, D, nR, 1, 1, f4(D), 0, 0, 0);       // multiplies (d | token, band) tensors
        pm_bb = b.vw3(tokmask_in, D, 1, nR, 0, f4(D), 0);             // multiplies (d | band, token) tensors [D, B, R]
    }

    // ---------------------------------------------------------------- NL main blocks
    ggml_tensor* x = tok;                                              // (d | token, band) view
    for (int l = 0; l < NL; ++l) {
        if (l == stop_layer) break;
        const BlockW& wt = w.layers[(size_t)(2 * l)];
        const BlockW& wf = w.layers[(size_t)(2 * l + 1)];
        const size_t r3 = f4(3 * D);
        const size_t ts = kvring[(size_t)l]->type == GGML_TYPE_F16 ? 2 : 4;   // ring element size in bytes
        ggml_tensor* hin = x;
        cap(lname(l, "hin"), ggml_cont(ctx, hin));                    // [D, R, B] = reference (band, token, d)
        // ---- time attention (per band): the stream is (d | token, band)
        ggml_tensor* hn = ggml_srf_rms(ctx, hin, wt.n1, nullptr, kRmsEps, rt);
        ggml_tensor* qkvr = mm(wt.qkv.w, b.r2(hn, D, nR * Bn));      // raw qkv GEMM output [3D, R*B]
        ggml_tensor* y = ggml_srf_nrrope(ctx, b.r3(qkvr, 3 * D, nR, Bn),
                                         pos_in, w.rope, wt.nrw, kRmsEps);   // [3D, R, B]: qr | (k, v interleaved by head)
        if (l == 0 && capture) {
            // reference intermediates: q0/k0 recomputed from the raw GEMM output (capture-only), q1/k1/v views of y
            ggml_tensor* kq4 = b.vw4(y, kDH, H, nR, Bn, f4(2 * kDH), r3, r3 * (size_t)nR, f4(D));
            ggml_tensor* vv4 = b.vw4(y, kDH, H, nR, Bn, f4(2 * kDH), r3, r3 * (size_t)nR, f4(D + kDH));
            cap("l00_q0", ggml_srf_rms(ctx, b.vw3(qkvr, D, nR, Bn, r3, r3 * (size_t)nR, 0), wt.nq, ggml_view_1d(ctx, wt.nrw, D, 0), kRmsEps, GGML_TYPE_F32));
            cap("l00_k0", ggml_srf_rms(ctx, b.vw3(qkvr, D, nR, Bn, r3, r3 * (size_t)nR, f4(D)), wt.nk, ggml_view_1d(ctx, wt.nrw, D, f4(D)), kRmsEps, GGML_TYPE_F32));
            cap("l00_q1", ggml_cont(ctx, b.vw3(y, D, nR, Bn, r3, r3 * (size_t)nR, 0)));
            cap("l00_k1", b.r3(ggml_cont(ctx, kq4), D, nR, Bn));
            cap("l00_v", b.r3(ggml_cont(ctx, vv4), D, nR, Bn));
        }
        // K / V ring: the R fresh head vectors (k and v of one slot packed as 64 dims) go to slots ids[t]; the fresh
        // K/V are visible to the fresh queries
        ggml_tensor* kv_after = ggml_set_rows(ctx, kvring[(size_t)l],
                b.vw4(y, 2 * kDH, nR, H, Bn, r3, f4(2 * kDH), r3 * (size_t)nR, f4(D)), ids_in);
        ggml_tensor* q4 = b.vw4(y, kDH, H, nR, Bn, f4(kDH), r3, r3 * (size_t)nR, 0);
        const size_t rs = 2 * (size_t)kDH * ts;                        // ring row stride (one slot's 64 dims)
        ggml_tensor* o = skip_attn == 1 ? ggml_cont(ctx, q4) :
                      attn(q4,
                              ggml_permute(ctx, b.vw4(kv_after, kDH, Np, H, Bn, rs, rs * Np, rs * Np * H, 0), 0, 2, 1, 3),
                              ggml_permute(ctx, b.vw4(kv_after, kDH, Np, H, Bn, rs, rs * Np, rs * Np * H, kDH * ts), 0, 2, 1, 3), mask_in);   // [32, H, R, B]
        ggml_tensor* proj = mm(wt.proj.w, b.r2(o, D, nR * Bn));       // o memory (band, token, d')
        ggml_tensor* h1 = ggml_srf_add3(ctx, b.r3(proj, D, nR, Bn), wt.proj.b, hin, a3t);
        ggml_tensor* f = ggml_srf_swiglu(ctx, mm(wt.gu.w, b.r2(ggml_srf_rms(ctx, h1, wt.n2, nullptr, kRmsEps, rt), D, nR * Bn)), wt.gu.b, swt);
        ggml_tensor* ta = ggml_srf_add3(ctx, b.r3(mm(wt.dn.w, f), D, nR, Bn), wt.dn.b, h1, a3t);
        cap(lname(l, "ta"), ggml_cont(ctx, ta));
        if (pm_tt) ta = b.mul(ggml_cpy(ctx, ta, ggml_new_tensor(ctx, GGML_TYPE_F32, GGML_MAX_DIMS, ta->ne)), pm_tt);
        // ---- band attention (per token): the same tensor read as (d | band, token)
        const size_t tes = ggml_type_size(ta->type);   // ta may have been replaced by an F32 copy above (padding mask)
        ggml_tensor* ba = skip_attn == 2 ? ggml_cont(ctx, b.vw3(ta, D, Bn, nR, (size_t)D * tes * nR, (size_t)D * tes, 0)) :
                           band_block(b.vw3(ta, D, Bn, nR, (size_t)D * tes * nR, (size_t)D * tes, 0), wf, D, H, nR, rt);   // [D, B, R]
        cap_dtf_bt(lname(l, "ba"), ba);
        if (pm_bb) ba = b.mul(ggml_cpy(ctx, ba, ggml_new_tensor(ctx, GGML_TYPE_F32, GGML_MAX_DIMS, ba->ne)), pm_bb);
        x = b.vw3(ba, D, nR, Bn, (size_t)D * ggml_type_size(ba->type) * Bn, (size_t)D * ggml_type_size(ba->type), 0);   // (d | token, band) view for the next layer
    }

    // ---------------------------------------------------------------- emission: up + fusion + post block
    ggml_tensor* final = x;
    if (sp.emit && stop_layer < 0) {
        const int nU = sp.nU, t0 = sp.t0;
        // up (ConvTranspose2d, k = stride = 4): xu[c, 4t + j, b] = sum_d Wt[d, c, j] x[d, t, b] + bias[c].
        // x is stored (token, band, d), so the nU tokens of the window are nU*128 contiguous rows: one 2-D GEMM
        // [512 = (j, c), nU*128 = (t, b)].  (A 4-D [576, nU, 1, 128] source takes the per-batch mul_mv path on
        // Metal: 0.8 ms instead of 0.03 ms.)  The GEMM output is (c | j, t, b) stored (t, b, j, c); a transposing
        // copy gives the contiguous (c | frame = 4t + j, b) layout.
        ggml_tensor* upin = ggml_view_2d(ctx, x, D, (int64_t)nU * Bn, D * ggml_type_size(x->type), (size_t)D * ggml_type_size(x->type) * Bn * t0);   // row = (t, b)
        const size_t ues = ggml_type_size(upin->type);   // upin may be F16 (SRF_NET_HACT bit 1/8)
        if (capture) cap("upin", ggml_cont(ctx, ggml_permute(ctx, b.vw4(upin, D, nU, 1, Bn, D * ues * (size_t)Bn, 0, D * ues, 0), 3, 1, 2, 0)));    // reference (f | t, ., d)
        ggml_tensor* gup = mm(w.up_w, upin);                                                          // [512 = (j, c), rows = (t, b)]
        ggml_tensor* upo = b.vw4(gup, kFD, 4, nU, Bn, f4(kFD), f4(kFD * 4) * (size_t)Bn, f4(kFD * 4), 0);        // (c | j, t, b): strides 128 | 128 | 512 | 512 floats
        ggml_tensor* xu = b.add(b.r3(ggml_cont(ctx, upo), kFD, 4 * nU, Bn), w.up_b);                  // [128, 4nU, B] = (c | frame, b)
        ggml_tensor* xenc = b.vw3(pre_c, kFD, 4 * nU, Bn, f4(kFD), f4(4 * nR * kFD), f4(4 * t0 * kFD));
        ggml_tensor* nd = b.mul(ggml_l2_norm(ctx, xu, kL2Eps), w.fnd);
        ggml_tensor* ne = b.mul(ggml_l2_norm(ctx, xenc, kL2Eps), w.fne);
        ggml_tensor* gv = mm(w.fi.w, b.r2(ggml_concat(ctx, nd, ne, 0), 2 * kFD, 4 * nU * Bn));  // [512, rows], bias fused below
        ggml_tensor* fused = ggml_srf_add3(ctx, b.r3(mm(w.fo.w, ggml_srf_swiglu(ctx, gv, w.fi.b, GGML_TYPE_F32)), kFD, 4 * nU, Bn), w.fo.b, xu, GGML_TYPE_F32);
        cap_dtf("fused", fused);
        // pf ring: drop the last 4 frames (the previous right-context token), append the fused frames, keep C
        // frames  (torch: cat([pf[:-4], x])[-C:], and cat([pf, x])[-C:] at the first emission when the ring is zero)
        ggml_tensor* pf_old = b.vw3(pf_ring, kFD, nC - 4 * nU, Bn, f4(kFD), f4(nC * kFD), f4((4 * nU - 4) * kFD));
        ggml_tensor* pf = ggml_cpy(ctx, ggml_concat(ctx, pf_old, fused, 1), pf_ring);
        ggml_tensor* tmp = time_mix(pf, sp.n_valid_post, w.post.mix, "post");              // [128, C, B]
        ggml_tensor* hp_bt = b.vw3(tmp, kFD, Bn, sp.L, f4(nC * kFD), f4(kFD), f4(sp.lo_i * kFD));     // window, (d | band, frame)
        ggml_tensor* hpb = band_block(hp_bt, w.post.fb, kFD, kHS, sp.L, rt);              // [128, B, L]
        cap_dtf_bt("hp", hpb);                                                            // reference (d, frame, band)
        const size_t hes = ggml_type_size(hpb->type);
        ggml_tensor* heads = b.add(b.r3(mm(w.heads.w, b.vw4(hpb, kFD, Bn, 1, sp.L, kFD * hes, 0, kFD * hes * (size_t)Bn, 0)), kStems * kFD, Bn, sp.L), w.heads.b);
        g->heads = heads;                                                                 // [512, B, L], memory (frame, band, stem|ch)
        cap("heads", ggml_cont(ctx, ggml_permute(ctx, heads, 2, 0, 1, 3)));                  // (band | frame, stem|ch) = reference (stem, ch, frame, band)
        final = heads;
    }
    roots.push_back(final);

    g->gf = ggml_new_graph_custom(ctx, 16384, false);
    for (ggml_tensor* r : roots) ggml_build_forward_expand(g->gf, r);
    for (int i = 0; i < ggml_graph_n_nodes(g->gf); ++i) {
        ggml_tensor* n = ggml_graph_node(g->gf, i);
        if (ggml_is_empty(n)) continue;
        if (!ggml_backend_supports_op(backend, n)) {
            throw std::runtime_error(std::string("net: backend does not support op ") + ggml_op_desc(n) + " (" + ggml_get_name(n) + ")");
        }
        if (is_metal && (n->op == GGML_OP_ADD || n->op == GGML_OP_SUB || n->op == GGML_OP_MUL || n->op == GGML_OP_DIV)) {
            // ggml_metal_op_bin only takes f32 operands although supports_op() accepts more: fail here with the names
            const ggml_tensor* s0 = n->src[0]; const ggml_tensor* s1 = n->src[1];
            if (s0->type != GGML_TYPE_F32 || s1->type != GGML_TYPE_F32) {
                std::fprintf(stderr, "net: %s with %s [%lld, %lld, %lld, %lld] '%s' and %s [%lld, %lld, %lld, %lld] '%s'\n", ggml_op_desc(n),
                             ggml_type_name(s0->type), (long long)s0->ne[0], (long long)s0->ne[1], (long long)s0->ne[2], (long long)s0->ne[3], ggml_get_name(s0),
                             ggml_type_name(s1->type), (long long)s1->ne[0], (long long)s1->ne[1], (long long)s1->ne[2], (long long)s1->ne[3], ggml_get_name(s1));
                throw std::runtime_error("net: non-f32 operand of a binary op on the Metal backend");
            }
        }
    }
    g->galloc = ggml_gallocr_new(ggml_backend_get_default_buffer_type(backend));
    return g.release();
}

// RoPE re-basing (engine.py: _rotate_cache): every cached key is rotated by an extra angle theta * (-shift), i.e. the
// positions become relative to the new base.  One graph per shift value; scratch is f32 so the op needs no f16 path.
void SubRoFormerNet::Impl::rebase(int shift) {
    if (!rebase_graph || rebase_shift != shift) {
        std::unique_ptr<Graph> g(new Graph);
        g->sig = "rebase|" + std::to_string(shift);
        g->ctx = ggml_init({(size_t)(4 << 20), nullptr, true});
        if (!g->ctx) throw std::runtime_error("net: cannot create the re-base graph context");
        ggml_context* ctx = g->ctx;
        std::vector<ggml_tensor*> roots;
        for (int l = 0; l < NL; ++l) {
            ggml_tensor* kv = kvring[(size_t)l];
            const size_t ts = ggml_type_size(kv->type);
            ggml_tensor* kview = ggml_view_4d(ctx, kv, kDH, Np, H, kBands, 2 * kDH * ts, 2 * (size_t)kDH * Np * ts,
                                              2 * (size_t)kDH * Np * H * ts, 0);        // the k half of every row
            ggml_tensor* t = ggml_cpy(ctx, kview, kv_tmp[(size_t)l]);                   // k half -> f32 scratch
            ggml_tensor* r = ggml_srf_rope(ctx, t, nullptr, w.rope, 2, -shift);         // (v is never rotated)
            roots.push_back(ggml_cpy(ctx, r, kview));                                   // scratch -> k half
        }
        g->gf = ggml_new_graph_custom(ctx, 1024, false);
        for (ggml_tensor* r : roots) ggml_build_forward_expand(g->gf, r);
        for (int i = 0; i < ggml_graph_n_nodes(g->gf); ++i) {
            ggml_tensor* n = ggml_graph_node(g->gf, i);
            if (!ggml_is_empty(n) && !ggml_backend_supports_op(backend, n)) throw std::runtime_error("net: backend does not support the re-base graph");
        }
        g->galloc = ggml_gallocr_new(ggml_backend_get_default_buffer_type(backend));
        rebase_graph = std::move(g);
        rebase_shift = shift;
    }
    compute(rebase_graph.get());
}

void SubRoFormerNet::Impl::set_inputs(const StepParams& sp) {
    const int k = sp.k;
    // new frames (frame, channel, band) -> (channel | frame, band); only the newest 4k frames are consumed
    const size_t nf = pending.size() / ((size_t)kFD * kBands);
    for (size_t f = 0; f < (size_t)4 * k; ++f) {
        const float* src = &pending[(nf - 4 * (size_t)k + f) * kFD * kBands];
        for (int b = 0; b < kBands; ++b) {
            float* dst = &feats_buf[(size_t)b * 4 * max_k * kFD + f * kFD];
            for (int c = 0; c < kFD; ++c) dst[c] = src[(size_t)c * kBands + b];
        }
    }
    ggml_backend_tensor_set(feats_in, feats_buf.data(), 0, feats_buf.size() * 4);
    std::vector<int32_t> pos(R), ids(R);
    std::vector<float> tm((size_t)D * R, 1.f), mask(Np);
    for (int t = 0; t < R; ++t) {
        const int tok = sp.lo + t;
        pos[(size_t)t] = std::max(tok - base, 0);                       // rel_q (padding tokens get an arbitrary valid angle)
        ids[(size_t)t] = (((tok + bug_slot_shift) % N) + N) % N;        // slot = token mod N (non-negative)
        if (t < sp.P) for (int c = 0; c < D; ++c) tm[(size_t)c + (size_t)t * D] = 0.f;
    }
    const int allowed = std::min(sp.hi, N);                             // slots [0, n_valid) hold tokens < hi
    for (int s = 0; s < Np; ++s) mask[(size_t)s] = s < allowed ? 0.f : -INFINITY;
    ggml_backend_tensor_set(pos_in, pos.data(), 0, (size_t)R * 4);
    ggml_backend_tensor_set(ids_in, ids.data(), 0, (size_t)R * 4);
    ggml_backend_tensor_set(tokmask_in, tm.data(), 0, tm.size() * 4);
    ggml_backend_tensor_set(mask_in, mask.data(), 0, (size_t)Np * 4);
    for (int t = 0; t < R; ++t) { last_slots[(size_t)t] = ids[(size_t)t]; last_relq[(size_t)t] = pos[(size_t)t]; }
    for (int s = 0; s < N; ++s) last_mask[(size_t)s] = mask[(size_t)s];
}

// ==================================================================================================
// public interface
// ==================================================================================================
SubRoFormerNet::SubRoFormerNet(const std::string& gguf_path, const StreamConfig& cfg, const std::string& backend, bool f32_weights)
    : impl_(new SubRoFormerNet::Impl()) {
    try {
        impl_->init(gguf_path, cfg, backend, f32_weights);
    } catch (...) {
        delete impl_;
        impl_ = nullptr;
        throw;
    }
}

SubRoFormerNet::~SubRoFormerNet() {
    delete impl_;
    impl_ = nullptr;
}

void SubRoFormerNet::model_dims(int& dim, int& heads, int& ffn, int& n_layers) const {
    dim = impl_->D; heads = impl_->H; ffn = impl_->FF; n_layers = impl_->NL;
}

NetWeights SubRoFormerNet::load_dsp_weights(const std::string& gguf_path) {
    NetWeights nw;
    GgufData g(gguf_path);
    // GGUF sb_filter.w [48000, 128] (tap + 48000 * band) -> [tap * 128 + band]
    std::vector<float> wv = to_f32(g.need("sb_filter.w", 48000 * 128));
    nw.sb_w.resize(wv.size());
    for (int tap = 0; tap < 48000; ++tap) for (int band = 0; band < 128; ++band) nw.sb_w[(size_t)tap * 128 + band] = wv[(size_t)tap + (size_t)(48000 * band)];
    nw.sb_up = to_f32(g.need("sb_filter.up", 12000));
    nw.sb_f_center = to_f32(g.need("sb_filter.f_center", 128));
    return nw;
}

void SubRoFormerNet::reset() {
    impl_->reset_state();
    n_feat = n = e0_next = tokens_emitted = rebase_count = 0;
    last_ns_build = last_ns_compute = last_ns_total = 0;
}

void SubRoFormerNet::add_features(const float* feats, int k) {
    Impl& I = *impl_;
    if (k <= 0) return;
    const size_t nf = kFPS * (size_t)k, frame = (size_t)kFD * kBands;
    // graph input of the next step: the newest frames the raw ring can hold
    I.pending.insert(I.pending.end(), feats, feats + nf * frame);
    if (I.pending.size() > (size_t)I.C * frame) I.pending.erase(I.pending.begin(), I.pending.end() - (size_t)I.C * frame);
    // host mirror of the raw ring (rotating; absolute frame f lives at f mod C)
    for (size_t f = 0; f < nf; ++f) {
        const size_t pos = ((size_t)I.frames_in + f) % (size_t)I.C;
        const float* src = feats + f * frame;
        for (int c = 0; c < kFD; ++c) {                               // (frame, channel, band) -> [channel][frame][band]
            std::memcpy(&I.raw_host[(size_t)c * kFD * I.C + pos * kFD], src + (size_t)c * kBands, (size_t)kBands * 4);
        }
    }
    I.frames_in += (long long)nf;
    n_feat += k;
}

int SubRoFormerNet::step(std::vector<std::complex<float>>& est) {
    Impl& I = *impl_;
    const long long t0 = now_ns();
    last_ns_build = last_ns_compute = last_ns_total = 0;
    const int hi = n_feat, lo = hi - I.R;
    if (hi - n <= 0) return 0;                                         // no new token
    StepParams sp;
    sp.k = (int)(I.pending.size() / ((size_t)kFPS * kFD * kBands));
    if (sp.k < 1) return 0;
    sp.hi = hi; sp.lo = lo; sp.P = std::max(0, -lo);
    long long ns_build = 0, ns_rebase = 0;
    if (hi - I.base >= env_int("SRF_NET_REBASE_LIMIT", kRebaseLimit)) {   // keep the RoPE positions inside the table
        const int shift = std::max(hi - I.N, 0) - I.base;             // new base = oldest token the context can hold
        const long long tb = now_ns();
        I.rebase(shift);
        ns_rebase = now_ns() - tb;
        I.base += shift;
        ++rebase_count;
    }
    sp.e0 = e0_next;
    sp.e1 = std::max(0, hi - I.cfg.A);                                // emitted = not yet emitted, with A newer processed tokens
    sp.emit = sp.e1 > sp.e0;
    sp.c1 = sp.emit ? std::min(hi, sp.e1 + 1) : hi;                  // [e0, c1) get up + fusion (c1 = right context)
    if (sp.emit && sp.e0 < lo) throw std::runtime_error("net: emitted token is outside the recomputed range (push smaller chunks)");
    sp.nE = sp.emit ? sp.e1 - sp.e0 : 0;
    sp.nU = sp.emit ? sp.c1 - sp.e0 : 0;
    sp.t0 = sp.emit ? sp.e0 - lo : 0;
    if (4 * sp.nU > I.C - kFPS) throw std::runtime_error("net: too many tokens per step for the pf ring");
    sp.i_end = I.C - kFPS * (sp.c1 - sp.e1);                          // pf's last 4 frames belong to the right-context token
    sp.i_start = sp.i_end - kFPS * sp.nE;                             // E's frames = pf[i_start : i_end]
    sp.lo_i = std::max(0, sp.i_start - 3);
    sp.L = sp.i_end + 3 - sp.lo_i;
    sp.n_valid_pre = std::min(kFPS * hi, I.C);
    sp.n_valid_post = std::min(kFPS * sp.c1, I.C);
    if (sp.emit && I.stop_layer < 0) {       // (stop_layer >= 0: profiling, the graph has no emission)
        if (I.pf_tok1 ? (I.pf_tok1 != sp.e0 + 1) : (sp.e0 != 0)) throw std::runtime_error("net: post-fusion ring is not aligned with the emitted range");
    }
    I.set_inputs(sp);
    Graph* g = I.get_graph(sp, ns_build);
    const long long t1 = now_ns();
    I.compute(g);
    I.cur = g;
    g->last_use = ++I.clock;
    const long long t2 = now_ns();

    sp.emit = sp.emit && I.stop_layer < 0;   // (stop_layer >= 0: profiling, the graph has no emission)
    // ---- masked spectra of the emitted frames: host complex product of the features and the stem masks
    //      est[s][ch][band][frame][bin] = complex(feats) * complex(mask),  channel = ch * 64 + bin * 2 + (re, im)
    if (sp.emit) {
        std::vector<float> heads;
        I.read(g->heads, heads);                                      // [512 = (stem, ch), B, L], memory (frame, band, stem|ch)
        const int L = sp.L, nE = sp.nE, lh0 = sp.i_start - sp.lo_i;
        for (int s = 0; s < kStems; ++s) for (int ch = 0; ch < 2; ++ch) for (int band = 0; band < kBands; ++band) {
            for (int l = 0; l < kFPS * nE; ++l) {
                const float* mk = &heads[((size_t)(lh0 + l) * kBands + (size_t)band) * (kStems * kFD) + (size_t)(s * kFD + ch * 64)];
                const size_t fpos = ((size_t)(kFPS * sp.e0 + l)) % (size_t)I.C;   // absolute frame 4*e0 + l
                const float* ft = &I.raw_host[(size_t)(ch * 64) * kFD * I.C + fpos * kFD + (size_t)band];
                for (int fbin = 0; fbin < 32; ++fbin) {
                    const float mr = mk[2 * fbin], mi = mk[2 * fbin + 1];
                    const float fr = ft[(size_t)(2 * fbin) * kFD * I.C], fi = ft[(size_t)(2 * fbin + 1) * kFD * I.C];
                    est.emplace_back(fr * mr - fi * mi, fr * mi + fi * mr);
                }
            }
        }
        I.pf_tok1 = sp.c1;
    }
    // ---- bookkeeping (engine.py)
    I.pending.clear();
    n = hi;
    if (sp.emit) { e0_next = sp.e1; tokens_emitted += sp.nE; }
    last_ns_build = ns_build;
    last_ns_compute = (t2 - t1) + ns_rebase;
    last_ns_total = now_ns() - t0;
    return sp.nE;
}

bool SubRoFormerNet::get_tensor(const std::string& name, std::vector<float>& out, std::vector<int64_t>& shape) const {
    Impl& I = *impl_;
    out.clear();
    shape.clear();
    auto ends = [&](const char* sfx) {
        const size_t n = std::strlen(sfx);
        return name.size() > n && name.compare(name.size() - n, n, sfx) == 0;
    };
    if (ends("_slots")) { for (int64_t v : I.last_slots) out.push_back((float)v); shape.assign(1, (int64_t)I.R); return true; }
    if (ends("_relq")) { for (int64_t v : I.last_relq) out.push_back((float)v); shape.assign(1, (int64_t)I.R); return true; }
    if (ends("_mask")) { out = I.last_mask; shape.assign(1, (int64_t)I.N); return true; }
    if (I.cur == nullptr) return false;                 // nothing has been computed yet
    if (ends("_kc") || ends("_vc")) {                   // ring (dim | slot, head, band; k dims [0,32), v [32,64)) -> reference (band, head, slot, dim)
        const int l = std::atoi(name.substr(1, 2).c_str());
        if (l < 0 || l >= I.NL) return false;
        std::vector<float> t;
        I.read(I.kvring[(size_t)l], t);
        const size_t kd = ends("_kc") ? 0 : kDH;        // k rows start at 0, v rows at 32
        out.assign((size_t)kBands * I.H * I.N * kDH, 0.f);
        for (int band = 0; band < kBands; ++band) for (int h = 0; h < I.H; ++h) for (int sl = 0; sl < I.N; ++sl) {
            const float* src = &t[(((size_t)(band * I.H + h) * I.Np + (size_t)sl) * (2 * kDH)) + kd];
            std::memcpy(&out[(((size_t)(band * I.H + h) * I.N + (size_t)sl) * kDH)], src, kDH * 4);
        }
        shape = {kBands, I.H, (int64_t)I.N, kDH};
        return true;
    }
    if (name == "raw" || name == "pf") {          // ring (ch | frame, band) -> reference (ch, frame, band)
        std::vector<float> t;
        I.read(name == "raw" ? I.raw_ring : I.pf_ring, t);
        out.resize(t.size());
        for (int b = 0; b < kBands; ++b) for (int fr = 0; fr < I.C; ++fr)
            for (int c = 0; c < kFD; ++c) out[(size_t)(c * I.C + fr) * kBands + b] = t[((size_t)(b * I.C + fr)) * kFD + c];
        shape = {kFD, (int64_t)I.C, kBands};
        return true;
    }
    auto it = I.cur->out.find(name);
    if (it == I.cur->out.end()) return false;
    I.read(it->second, out);
    ggml_tensor* t = it->second;
    for (int i = 3; i >= 0; --i) if (t->ne[i] > 1 || i == 0) shape.push_back(t->ne[i]);
    return true;
}

}  // namespace srf
