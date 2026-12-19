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
#if defined(SRF_HAVE_METAL)
#include "ggml-metal.h"
#endif
#if defined(SRF_HAVE_VULKAN)
#include "ggml-vulkan.h"
#endif
#include "gguf.h"

#include <algorithm>
#include <atomic>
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
#if defined(_WIN32)
#include <thread>
#endif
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
    ggml_tensor* depthwise = nullptr; // Vulkan CWHN kernel, seven taps per channel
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
    bool allocated = false;
    ggml_tensor* wdebug = nullptr;                   // debug: the pre TimeMix dense matrix
    ggml_tensor* heads = nullptr;                       // stem heads [512, L, B] in the graph layout (for est)
    int head_start = 0;                              // first emitted frame in heads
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

// ---------------------------------------------------------------------------------------------- standard-op path
// The fused GGML_OP_SRF_* kernels exist only in the CPU and Metal backends.  On any other backend (Vulkan, CUDA, ...)
// the same functions are composed from standard ggml ops; the definitions below follow ggml.h (ggml_srf_*) and the CPU
// kernels in ggml-cpu/ops.cpp term by term.  All of them return contiguous F32 tensors.
ggml_tensor* cast_to(ggml_context* c, ggml_tensor* t, ggml_type ty) { return ty == t->type ? t : ggml_cast(c, t, ty); }

ggml_tensor* std_add3(ggml_context* c, ggml_tensor* a, ggml_tensor* b, ggml_tensor* x, ggml_type ty) {
    return cast_to(c, ggml_add(c, ggml_add(c, a, b), x), ty);
}

ggml_tensor* std_rms(ggml_context* c, ggml_tensor* x, ggml_tensor* scale, ggml_tensor* bias, float eps, ggml_type ty) {
    ggml_tensor* v = bias ? ggml_add(c, x, bias) : x;
    return cast_to(c, ggml_mul(c, ggml_rms_norm(c, v, eps), scale), ty);
}

ggml_tensor* std_swiglu(ggml_context* c, ggml_tensor* x, ggml_tensor* bias, ggml_type ty) {
    return cast_to(c, ggml_swiglu(c, ggml_add(c, x, bias)), ty);   // silu(x[:ff] + b[:ff]) * (x[ff:] + b[ff:])
}

// RoPE through the standard kernel.  rope.w is the plain RoPE table (pairs (2j, 2j+1), theta_j = p * 10000^(-j/16))
// rounded to fp16 (check_rope_table), so normal-mode ggml_rope_ext reproduces ggml_srf_rope to fp16 precision, negative
// positions included.  x (32*nh, n1, n2, n3) contiguous; pos I32 [n1].
constexpr float kRopeBase = 10000.0f;

ggml_tensor* std_rope(ggml_context* c, ggml_tensor* x, ggml_tensor* pos) {
    if (!ggml_is_contiguous(x)) x = ggml_cont(c, x);
    ggml_tensor* x4 = ggml_reshape_4d(c, x, 32, x->ne[0] / 32, x->ne[1], x->ne[2] * x->ne[3]);   // positions on dim 2
    ggml_tensor* r = ggml_rope_ext(c, x4, pos, nullptr, 32, 0, 0, kRopeBase, 1.0f, 0.0f, 1.0f, 0.0f, 0.0f);
    return ggml_reshape_4d(c, r, x->ne[0], x->ne[1], x->ne[2], x->ne[3]);
}

// The standard-op path relies on rope.w being the base-10000 table; refuse a model whose table is anything else.
void check_rope_table(const std::vector<float>& t) {
    double worst = 0.0;
    for (int p = 0; p < (int)(t.size() / 32); ++p) {
        for (int j = 0; j < 16; ++j) {
            const double a = p * std::pow((double)kRopeBase, -j / 16.0);
            worst = std::max(worst, std::fabs(std::cos(a) - t[(size_t)32 * p + 2 * j]) + std::fabs(std::sin(a) - t[(size_t)32 * p + 2 * j + 1]));
        }
    }
    if (worst > 4e-3) throw std::runtime_error("net: rope.w is not the base-10000 RoPE table the standard-op path assumes");
}

// ggml_srf_nrrope: qkv bias, QK RMSNorm * scale over the whole d, RoPE (position pos[i1]) and v bias.  The k / v
// section of the output is (head, is_v, dim)-ordered.  w = [qkv bias (3d) | q norm scale (d) | k norm scale (d)].
struct AttentionHeads { ggml_tensor *q, *k, *v; };

AttentionHeads std_attention_heads(ggml_context* c, ggml_tensor* x, ggml_tensor* pos, ggml_tensor* w, float eps) {
    const int64_t d = x->ne[0] / 3, n1 = x->ne[1], n2 = x->ne[2], n3 = x->ne[3];
    ggml_tensor* xb = ggml_add(c, x, ggml_view_1d(c, w, 3 * d, 0));
    auto part = [&](int i) { return ggml_view_4d(c, xb, d, n1, n2, n3, xb->nb[1], xb->nb[2], xb->nb[3], (size_t)i * d * 4); };
    ggml_tensor* q = ggml_mul(c, ggml_rms_norm(c, part(0), eps), ggml_view_1d(c, w, d, (size_t)3 * d * 4));
    ggml_tensor* k = ggml_mul(c, ggml_rms_norm(c, part(1), eps), ggml_view_1d(c, w, d, (size_t)4 * d * 4));
    q = std_rope(c, q, pos);
    k = std_rope(c, k, pos);
    return {q, k, part(2)};
}

ggml_tensor* std_nrrope(ggml_context* c, ggml_tensor* x, ggml_tensor* pos, ggml_tensor* w, float eps) {
    const int64_t d = x->ne[0] / 3, n1 = x->ne[1], n2 = x->ne[2], n3 = x->ne[3], nh = d / 32, rows = n1 * n2 * n3;
    auto [q, k, v] = std_attention_heads(c, x, pos, w, eps);
    v = ggml_cont(c, v);
    ggml_tensor* kv = ggml_concat(c, ggml_reshape_4d(c, k, 32, 1, nh, rows), ggml_reshape_4d(c, v, 32, 1, nh, rows), 1);
    ggml_tensor* y = ggml_concat(c, ggml_reshape_2d(c, q, d, rows), ggml_reshape_2d(c, kv, 2 * d, rows), 0);
    return ggml_reshape_4d(c, y, 3 * d, n1, n2, n3);
}

// ggml_srf_attn: softmax(scale * q k^T + mask) v independently per (head, batch).  q (D, H, Q, B); k, v (D, H, KV, B);
// mask f32 [KV] or NULL.  Returns (D, H, Q, B).
ggml_tensor* std_attn(ggml_context* c, ggml_tensor* q, ggml_tensor* k, ggml_tensor* v, ggml_tensor* mask, float scale, ggml_type ty) {
    ggml_tensor* kq = ggml_mul_mat(c, ggml_permute(c, k, 0, 2, 1, 3), ggml_permute(c, q, 0, 2, 1, 3));   // [KV, Q, H, B]
    ggml_mul_mat_set_prec(kq, GGML_PREC_F32);
    ggml_tensor* m = mask ? ggml_repeat_4d(c, mask, mask->ne[0], kq->ne[1], 1, 1) : nullptr;
    kq = ggml_soft_max_ext(c, kq, m, scale, 0.0f);
    ggml_tensor* vt = ggml_cont(c, ggml_permute(c, v, 1, 2, 0, 3));                                      // [KV, D, H, B]
    ggml_tensor* o = ggml_mul_mat(c, vt, kq);                                                            // [D, Q, H, B]
    ggml_mul_mat_set_prec(o, GGML_PREC_F32);
    return cast_to(c, ggml_cont(c, ggml_permute(c, o, 0, 2, 1, 3)), ty);
}

// The same attention as one ggml_flash_attn_ext (used when the backend supports it for these shapes and types).
ggml_tensor* std_attn_fa(ggml_context* c, ggml_tensor* q, ggml_tensor* k, ggml_tensor* v, ggml_tensor* mask, float scale) {
    ggml_tensor* m = mask ? ggml_cast(c, ggml_repeat_4d(c, mask, mask->ne[0], q->ne[2], 1, 1), GGML_TYPE_F16) : nullptr;
    ggml_tensor* o = ggml_flash_attn_ext(c, ggml_permute(c, q, 0, 2, 1, 3), ggml_permute(c, k, 0, 2, 1, 3),
                                         ggml_permute(c, v, 0, 2, 1, 3), m, scale, 0.0f, 0.0f);   // (D, H, Q, B)
    ggml_flash_attn_ext_set_prec(o, GGML_PREC_F32);
    return o;
}

}  // namespace

// ==================================================================================================
struct SubRoFormerNet::Impl {
    // config / modes
    StreamConfig cfg;
    bool is_metal = false, f32w = false, capture = true;
    bool protect_up_projection = false;
    bool is_vulkan = false;
    bool fused_time_mix = false;
    bool geglu_fusion = false;
    bool simdgroup_projections = false;
    bool vk_srf_fusion = false;                      // Vulkan carries the fused srf_nrrope/srf_add3 kernels
    bool std_ops = false;                            // compose the SRF ops from standard ggml ops (non CPU / Metal backends)
    int abl_attn = 0, abl_gemm = 0, bug_slot_shift = 0, debug = 0;
    int stop_layer = -1, skip_attn = 0;
    ggml_type wtype = GGML_TYPE_F32, imtype = GGML_TYPE_F32, kvtype = GGML_TYPE_F32;
    int R = 0, N = 0, W = 0, C = 0, Np = 0, max_k = 0;
    int Cm = 0;                                       // host mirror period: 2*C so a deferred masks()
                                                      // product still sees the frames add_features rotated out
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
    ggml_tensor* pre_hidden_cache = nullptr;
    ggml_tensor* post_hidden_cache = nullptr;
    ggml_tensor* zeros3 = nullptr;                    // [128, 3, B]
    ggml_tensor* feats_in = nullptr;                  // [128, 4*max_k, B], or [128, B, 4*max_k] for Balanced
    ggml_tensor* pos_in = nullptr;                    // I32 [R]  RoPE position of each recomputed token
    ggml_tensor* ids_in = nullptr;                    // I32 [R]  K/V ring slot of each recomputed token
    ggml_tensor* mask_in = nullptr;                   // F32 [Np] additive attention mask over the ring slots
    ggml_tensor* tokmask_in = nullptr;                // F32 [576, R]  0 for padding tokens (every row = token mask)
    ggml_tensor* band_pos = nullptr;                  // I32 [128] = 0..127
    ggml_tensor* rebase_pos = nullptr;                // I32 [Np]; the packed Metal cache uses the first position
    ggml_tensor* kdown = nullptr;                     // im2col kernel shapes (data never read)
    ggml_tensor* kmix = nullptr;
    ggml_tensor* abl_zeros = nullptr;                 // benchmark ablations
    ggml_tensor* abl_idx = nullptr;
    // streaming state (engine.py: NeuralCore.reset)
    int base = 0, pf_tok1 = 0;
    int uploaded_valid_slots = -1;
    long long frames_in = 0;                          // frames pushed since reset (host mirror of the raw ring rotates)
    std::vector<float> raw_host;                      // rotating mirror for est: [channel][frame][band], or [frame][band][channel] for Balanced
    std::vector<float> pending;                       // frames added since the previous step, (frame, channel, band)
    std::vector<float> feats_buf;                     // upload staging, same layout as feats_in
    std::vector<float> heads_buf;                     // Balanced readback, emitted frames only
    std::vector<int64_t> last_slots, last_relq;
    std::vector<float> last_mask;                     // [N]
    // async step pipeline: submit -> flush -> masks (see step_submit).  flush() must run before the next
    // submit (the shared arena is reused); masks() only reads host buffers (the readback copy and the
    // raw-ring mirror), so it may run while the next graph is already executing.
    enum { PIPE_IDLE, PIPE_SUBMITTED, PIPE_FLUSHED } pipe_state = PIPE_IDLE;
    bool pipe_flushed = false;                  // a flushed step whose masks product has not run yet
    int pipe_e0 = 0, pipe_nE = 0;               // emission window of the flushed step (for masks())
    StepParams pipe_sp;
    Graph* pipe_g = nullptr;
    const float* pipe_shared_masks = nullptr;   // Metal: masks read straight out of the shared arena until masks()
    // graphs
    std::map<std::string, std::unique_ptr<Graph>> graphs;
    ggml_gallocr_t step_workspace = nullptr;
    std::atomic<uint64_t> peak_model_bytes{0};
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
    void compute(Graph* g, bool async = false);
    void rebase(int shift);
    void set_balanced_features(const float* src, int frames);
    void set_inputs(const StepParams& sp);
};

// ==================================================================================================
// construction
// ==================================================================================================
SubRoFormerNet::Impl::~Impl() {
    cur = nullptr;
    if (backend && pipe_state != PIPE_IDLE) ggml_backend_synchronize(backend);   // never free in-flight work
    graphs.clear();
    rebase_graph.reset();
    if (step_workspace) ggml_gallocr_free(step_workspace);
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
#if defined(SRF_HAVE_VULKAN)
    is_vulkan = ggml_backend_is_vk(backend);
    protect_up_projection = is_vulkan && ggml_backend_vk_uses_matrix_cores(backend);
#endif
#if defined(SRF_HAVE_METAL)
    is_metal = ggml_backend_is_metal(backend);
#endif
    // SRF_NET_STD_OPS=1 forces the standard-op path on CPU / Metal too (verification of that path against the fused ops)
    std_ops = (!is_metal && !ggml_backend_is_cpu(backend)) || env_int("SRF_NET_STD_OPS", 0) != 0;
#if defined(SRF_HAVE_VULKAN)
    // The fused GLSL kernels replace the std-op chains (bias+QK-norm+RoPE, a+b+c) with one dispatch
    // each.  SRF_NET_VK_FUSED=0 falls back to the streaming std-op path for A/B measurement.
    vk_srf_fusion = is_vulkan && c.optimize_balanced && !capture && !debug &&
                    env_int("SRF_NET_VK_FUSED", 1) != 0 && ggml_backend_vk_srf_fusion_kernels(backend);
#endif
#if defined(SRF_HAVE_METAL)
    // The fused kernels are validated on Apple GPUs only; other Metal devices (AMD on Intel
    // Macs) answer with invalid or non-deterministic audio, so compose from standard ops there.
    if (is_metal && !ggml_backend_metal_supports_family(backend, 7)) std_ops = true;
#endif
    // im2col output type: F16 on Metal (the depthwise / patch GEMMs then take the fast f16-activation mul_mm path;
    // mul_mm stages f32 activations through half internally anyway, so the numbers do not change).  The elementwise
    // ops after those GEMMs are f32 (ggml_metal_op_bin only accepts f32 operands).  The standard-op path stays F32.
    // The K/V rings are F16 on every accelerator.
    const bool f16_acts = is_metal && !f32w && !std_ops;
    imtype = (f16_acts && (env_int("SRF_NET_HACT", 6) & 4)) ? GGML_TYPE_F16 : GGML_TYPE_F32;
    kvtype = (!ggml_backend_is_cpu(backend) && !f32w && env_int("SRF_NET_KV_F16", 1)) ? GGML_TYPE_F16 : GGML_TYPE_F32;
#if defined(SRF_HAVE_METAL)
    fused_time_mix = is_metal && !std_ops && cfg.optimize_balanced && !capture && !debug && !abl_gemm &&
                     imtype == GGML_TYPE_F16 && ggml_backend_metal_supports_family(backend, 7);
#endif
    // The fused Metal attention kernel accepts an unpadded cache. The last
    // padded rows were masked out but still occupied space and rotated on rebase.
    // (Vulkan FlashAttention tiles over the same padding; skipping the dead slots measured
    // neutral-to-worse there — the ring stride alignment outweighs the saved slots — so it
    // stays Metal-only.)
    if (is_metal && !std_ops && cfg.optimize_balanced && !capture && !debug) Np = N;
    load_weights(gguf);
#if defined(SRF_HAVE_METAL)
    const bool eligible_shape = (D == 384 && FF == 1024 && NL == 6) ||
                                (geglu_fusion && D == kD && FF == kFF && NL == kNL);
    simdgroup_projections = fused_time_mix && eligible_shape && ggml_backend_metal_uses_simdgroup_mm(backend);
#endif
    init_data();
    if ((is_metal || is_vulkan) && cfg.optimize_balanced && !capture && !debug) {
        step_workspace = ggml_gallocr_new(ggml_backend_get_default_buffer_type(backend));
        if (!step_workspace) throw std::runtime_error("net: cannot create the step allocator");
    }
    reset_state();
}

void SubRoFormerNet::Impl::init_backend(const std::string& name) {
    if (name == "metal") {
#if defined(SRF_HAVE_METAL)
        backend = ggml_backend_metal_init();
#else
        throw std::runtime_error("net: this build does not include Metal");
#endif
    } else if (name == "cpu") {
        backend = ggml_backend_cpu_init();
    } else if (name == "auto") {
        ggml_backend_dev_t dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU);
        backend = dev ? ggml_backend_dev_init(dev, nullptr) : ggml_backend_cpu_init();
    } else if (name == "gpu") {
        // a dedicated GPU only: integrated GPUs register as GGML_BACKEND_DEVICE_TYPE_IGPU
        ggml_backend_dev_t dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU);
        if (!dev) throw std::runtime_error("net: no discrete GPU");
        backend = ggml_backend_dev_init(dev, nullptr);
    } else if (name.rfind("dev:", 0) == 0) {
        // one ggml device by name, e.g. "dev:Vulkan0" (tests and diagnostics)
        ggml_backend_dev_t dev = ggml_backend_dev_by_name(name.c_str() + 4);
        if (!dev) throw std::runtime_error("net: no device " + name.substr(4));
        backend = ggml_backend_dev_init(dev, nullptr);
    } else {
        throw std::runtime_error("net: unknown backend '" + name + "' (cpu | metal | gpu | auto | dev:<name>)");
    }
    if (!backend) throw std::runtime_error("net: cannot create backend " + name);
#if defined(_WIN32)
    const int recommended = std::clamp(static_cast<int>(std::thread::hardware_concurrency() / 2), 2, 12);
#else
    const int recommended = 0;
#endif
    const int nth = env_int("SRF_NET_THREADS", recommended);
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
    const int64_t fusion_key = gguf_find_key(g.gc, "srf.fusion");
    if (fusion_key >= 0) {
        if (gguf_get_kv_type(g.gc, fusion_key) != GGUF_TYPE_STRING)
            throw std::runtime_error("net: expected a string for srf.fusion");
        const std::string activation = gguf_get_val_str(g.gc, fusion_key);
        if (activation != "silu" && activation != "geglu")
            throw std::runtime_error("net: unsupported fusion activation " + activation);
        geglu_fusion = activation == "geglu";
    }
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
        if (fused_time_mix || (is_vulkan && !debug)) {
            // Pack channels contiguously within each tap.
            std::vector<float> taps(7 * kFD);
            for (int tap = 0; tap < 7; ++tap) for (int ch = 0; ch < kFD; ++ch) taps[tap * kFD + ch] = pwf[ch * 7 + tap];
            auto* packed = mk_w({kFD, 7, 1, 1}, wtype);
            upload(packed, taps);
            m.depthwise = fused_time_mix ? packed : ggml_permute(wctx, packed, 3, 0, 1, 2);
        } else {
            std::vector<float> dense((size_t)kFD * 7 * kFD, 0.f);                         // [out][in * 7 + tap], block diagonal
            for (int o = 0; o < kFD; ++o) for (int tap = 0; tap < 7; ++tap) dense[(size_t)o * (kFD * 7) + tap * kFD + o] = pwf[(size_t)(tap + 7 * o)];
            m.dense = mk_w({kFD * 7, kFD}, wtype); upload(m.dense, dense);
        }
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
        w.up_w = mk_w({D, 512}, protect_up_projection ? GGML_TYPE_F32 : wtype); upload(w.up_w, uw2);
        scalar(w.down_b, "down.bias", D);
        scalar(w.up_b, "up.bias", 128);
    }
    // Decoder/encoder fusion. RMSNorm2d is x / (||x|| * 128^-0.5 + 1e-8) * scale = x / (||x|| + 1e-8 * sqrt(128)) * (scale * sqrt(128));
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
    {
        std::vector<float> table = to_f32(g.need("rope.w", 2 * 16 * 8192));
        if (std_ops) check_rope_table(table);
        upload(w.rope, table);
    }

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
        if (!is_metal && !is_vulkan) kv_tmp.push_back(mk_d({kDH, Np, H, Bn}, GGML_TYPE_F32));
    }
    max_k = C / kFPS;                                  // a step digests at most a full ring of frames
    raw_ring = mk_d({kFD, C, Bn}, GGML_TYPE_F32);
    pf_ring = mk_d({kFD, C, Bn}, GGML_TYPE_F32);
    if (simdgroup_projections && w.pre.mix.pj.w->type == GGML_TYPE_F16 && w.post.mix.pj.w->type == GGML_TYPE_F16) {
        // Seven taps have a three-frame halo at either edge. Post-fusion also
        // rewrites the previous right-context token before appending new frames.
        const int stable = C - kFPS * cfg.S - 6;
        if (stable > 0) pre_hidden_cache = mk_d({kFFS, stable, Bn}, GGML_TYPE_F32);
        if (stable > kFPS) post_hidden_cache = mk_d({kFFS, stable - kFPS, Bn}, GGML_TYPE_F32);
    }
    zeros3 = mk_d({kFD, 3, Bn}, GGML_TYPE_F32);
    feats_in = cfg.optimize_balanced ? mk_d({kFD, Bn, 4 * max_k}, GGML_TYPE_F32)
                                     : mk_d({kFD, 4 * max_k, Bn}, GGML_TYPE_F32);
    pos_in = mk_d({R}, GGML_TYPE_I32);
    ids_in = mk_d({R}, GGML_TYPE_I32);
    mask_in = mk_d({Np}, GGML_TYPE_F32);
    tokmask_in = mk_d({D, R}, GGML_TYPE_F32);
    band_pos = mk_d({Bn}, GGML_TYPE_I32);
    rebase_pos = mk_d({Np}, GGML_TYPE_I32);
    kdown = mk_d({kFD, 4}, GGML_TYPE_F32);
    kmix = mk_d({kFD, 7}, GGML_TYPE_F32);
    abl_zeros = mk_d({4096, 1}, GGML_TYPE_F32);
    abl_idx = mk_d({8192}, GGML_TYPE_I32);
    dbuf = ggml_backend_alloc_ctx_tensors(dctx, backend);
    if (!dbuf) throw std::runtime_error("net: cannot allocate the state buffer");
    Cm = 2 * C;
    raw_host.assign((size_t)kFD * Cm * Bn, 0.f);
    feats_buf.assign((size_t)kFD * 4 * max_k * Bn, 0.f);
    last_slots.assign(R, 0);
    last_relq.assign(R, 0);
    last_mask.assign((size_t)N, 0.f);
}

void SubRoFormerNet::Impl::reset_state() {
    if (backend && pipe_state != PIPE_IDLE) ggml_backend_synchronize(backend);   // never clear state a graph is writing
    pipe_state = PIPE_IDLE;
    pipe_flushed = false;
    pipe_g = nullptr;
    pipe_shared_masks = nullptr;
    if (dbuf) ggml_backend_buffer_clear(dbuf, 0);
    if (band_pos) {
        std::vector<int32_t> bp(kBands);
        for (int i = 0; i < kBands; ++i) bp[(size_t)i] = i;
        ggml_backend_tensor_set(band_pos, bp.data(), 0, bp.size() * 4);
    }
    base = pf_tok1 = 0;
    uploaded_valid_slots = -1;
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
    if (step_workspace) {
        // Only one step runs at a time. Discard every binding to the old arena
        // before planning the new shape. The steady shape survives between steps.
        cur = nullptr;
        graphs.clear();
    }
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

// async = true: record and submit the graph without waiting for the GPU.  The submission is fully
// flushed and waited on by the next ggml_backend_synchronize() (step_flush); nothing else may touch
// the tensors or submit on this backend in between.
void SubRoFormerNet::Impl::compute(Graph* g, bool async) {
    auto allocator = g->galloc ? g->galloc : step_workspace;
    if (!cfg.optimize_balanced || !g->allocated) {
        // The reusable buffer grows to the largest startup/steady shape. Each
        // fresh graph needs its own placement plan even when node counts match.
        if (!g->galloc && !ggml_gallocr_reserve(allocator, g->gf))
            throw std::runtime_error("net: cannot reserve the shared graph memory");
        if (!ggml_gallocr_alloc_graph(allocator, g->gf) &&
            (!g->galloc || !ggml_gallocr_reserve(allocator, g->gf) || !ggml_gallocr_alloc_graph(allocator, g->gf)))
            throw std::runtime_error("net: cannot allocate the graph");
        g->allocated = true;
        if (is_metal || is_vulkan) {
            uint64_t bytes = ggml_backend_buffer_get_size(wbuf) + ggml_backend_buffer_get_size(dbuf);
            if (step_workspace) bytes += ggml_gallocr_get_buffer_size(step_workspace, 0);
            for (const auto& entry : graphs)
                if (entry.second->galloc) bytes += ggml_gallocr_get_buffer_size(entry.second->galloc, 0);
            if (rebase_graph) bytes += ggml_gallocr_get_buffer_size(rebase_graph->galloc, 0);
            peak_model_bytes.store(std::max(bytes, peak_model_bytes.load(std::memory_order_relaxed)), std::memory_order_relaxed);
        }
    }
    if (ggml_backend_graph_compute_async(backend, g->gf) != GGML_STATUS_SUCCESS) throw std::runtime_error("net: graph compute failed");
    // The sync wrapper already synchronizes before returning.
    if (!async || !cfg.optimize_balanced) ggml_backend_synchronize(backend);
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
        if (!abl_gemm) {
            ggml_tensor* r = ggml_mul_mat(ctx, wgt, x);
            // Vulkan defaults to fp16 accumulation; this network's activations reach the fp16 limit (see below).
            // SRF_NET_GEMM_F32ACC=0 keeps the faster fp16-accumulating kernels (S' tolerates it, see the
            // acceptance notes) on devices without matrix cores.
            if (std_ops && env_int("SRF_NET_GEMM_F32ACC", 1)) ggml_mul_mat_set_prec(r, GGML_PREC_F32);
            return r;
        }
        const int64_t n0 = wgt->ne[1], rows = ggml_nrows(x);
        ggml_tensor* z = ggml_get_rows(ctx, ggml_view_2d(ctx, abl_zeros, n0, 1, n0 * 4, 0), ggml_view_1d(ctx, abl_idx, rows, 0));
        const int64_t ne[4] = {n0, x->ne[1], x->ne[2], x->ne[3]};
        return ggml_reshape(ctx, z, ggml_new_tensor(ctx, GGML_TYPE_F32, 4, ne));
    };
    auto lin = [&](const Lin& l, ggml_tensor* x) -> ggml_tensor* { return b.add(mm(l.w, x), l.b); };
    // Residuals can exceed the FP16 range (upin reaches ~65520). Keep their
    // storage independent from the normalized inputs of the projection GEMMs.
    const ggml_type ot = (is_metal && !f32w && !std_ops) ? GGML_TYPE_F16 : GGML_TYPE_F32;
    const int hact = env_int("SRF_NET_HACT", 6);
    const ggml_type rt = (hact & 1) ? ot : GGML_TYPE_F32;  // residual / activation stream (rms outputs)
    // The F16 SIMD-group GEMM loads its right operand through half.
    // Store it once at RMSNorm's output for these dense projection shapes.
    auto projection_input_type = [&](const Lin& projection) {
        return simdgroup_projections && projection.w->type == GGML_TYPE_F16 ? GGML_TYPE_F16 : rt;
    };
    const ggml_type at = (hact & 2) ? ot : GGML_TYPE_F32;  // attention output
    const ggml_type a3t = (hact & 8) ? ot : GGML_TYPE_F32; // add3 outputs (residual stream tensors)
    const ggml_type swt = (hact & 16) ? ot : GGML_TYPE_F32; // swiglu outputs
    const size_t es = ggml_type_size(a3t);
    auto attn = [&](ggml_tensor* q4, ggml_tensor* k4, ggml_tensor* v4, ggml_tensor* msk) -> ggml_tensor* {
        if (abl_attn) return ggml_cont(ctx, q4);
        if (!std_ops) return ggml_srf_attn(ctx, q4, k4, v4, msk, attn_scale, at);
        if (vk_srf_fusion && env_int("SRF_NET_VK_ATTN", 1)) {   // the GLSL kernel beats FlashAttention on these tiny shapes many-fold
            ggml_tensor* fused = ggml_srf_attn(ctx, q4, k4, v4, msk, attn_scale, at);
            if (ggml_backend_supports_op(backend, fused)) return fused;
        }
        if (env_int("SRF_NET_STD_FA", 1)) {
            ggml_tensor* o = std_attn_fa(ctx, q4, k4, v4, msk, attn_scale);
            if (ggml_backend_supports_op(backend, o)) return cast_to(ctx, o, at);
        }
        return std_attn(ctx, q4, k4, v4, msk, attn_scale, at);
    };
    // the fused SRF ops, or their standard-op compositions (std_ops)
    auto rms = [&](ggml_tensor* x, ggml_tensor* s, ggml_tensor* bias, float eps, ggml_type ty) -> ggml_tensor* {
        return std_ops ? std_rms(ctx, x, s, bias, eps, ty) : ggml_srf_rms(ctx, x, s, bias, eps, ty);
    };
    auto swiglu = [&](ggml_tensor* x, ggml_tensor* bias, ggml_type ty) -> ggml_tensor* {
        if (is_vulkan && cfg.optimize_balanced) {
            auto* fused = ggml_srf_swiglu(ctx, x, bias, ty);
            if (ggml_backend_supports_op(backend, fused)) return fused;
        }
        return std_ops ? std_swiglu(ctx, x, bias, ty) : ggml_srf_swiglu(ctx, x, bias, ty);
    };
    auto add3 = [&](ggml_tensor* a, ggml_tensor* bias, ggml_tensor* x, ggml_type ty) -> ggml_tensor* {
        if (vk_srf_fusion && ty == GGML_TYPE_F32 && x->type == GGML_TYPE_F32) {   // the GLSL kernel is f32-only
            ggml_tensor* fused = ggml_srf_add3(ctx, a, bias, x, ty);
            if (ggml_backend_supports_op(backend, fused)) return fused;
        }
        return std_ops ? std_add3(ctx, a, bias, x, ty) : ggml_srf_add3(ctx, a, bias, x, ty);
    };
    auto nrrope = [&](ggml_tensor* x, ggml_tensor* pos, ggml_tensor* table, ggml_tensor* wv, float eps) -> ggml_tensor* {
        if (vk_srf_fusion) {
            ggml_tensor* fused = ggml_srf_nrrope(ctx, x, pos, table, wv, eps);
            if (ggml_backend_supports_op(backend, fused)) return fused;
        }
        return std_ops ? std_nrrope(ctx, x, pos, wv, eps) : ggml_srf_nrrope(ctx, x, pos, table, wv, eps);
    };
    // GEMM over a contiguous [n0, a, 1, c] activation: Metal prefers the 4-D form (see the up GEMM below), the other
    // backends the plain 2-D one (Vulkan's mul_mat does not broadcast over dim 3)
    auto mm_rows = [&](ggml_tensor* wgt, ggml_tensor* x, int64_t n0, int64_t a, int64_t c) -> ggml_tensor* {
        const size_t xes = ggml_type_size(x->type);
        if (is_metal) return mm(wgt, b.vw4(x, n0, a, 1, c, n0 * xes, 0, n0 * xes * (size_t)a, 0));
        return mm(wgt, ggml_view_2d(ctx, x, n0, a * c, n0 * xes, 0));
    };

    // TimeMixBlock over the frames of x (channel | frame, band), for every band.  Its GRN statistic is a per-channel L2
    // norm over the frames of the window, taken over the newest `n_valid` frames only (engine.py: _time_mix).
    // pwconv is a depthwise seven-tap convolution with three frames of zero padding.
    auto dbgc = [&](const char* tag, const char* what, ggml_tensor* t) {   // debug capture in the reference layout
        if (debug) cap(std::string("dbg_") + tag + '_' + what, ggml_cont(ctx, t));
    };
    // GRN needs every valid frame. Its normalized channel gains are shared across
    // time, so only project and add the residual for frames the next block reads.
    const bool streaming_vulkan = is_vulkan && cfg.optimize_balanced && !capture && !debug;
    const bool trim_time_mix = streaming_vulkan || fused_time_mix;
    auto time_mix = [&](ggml_tensor* x, int n_valid, const MixW& wm, const char* tag, int first, int count) -> ggml_tensor* {
        const int64_t Cx = x->ne[1];
        if (fused_time_mix) {
            const bool pre = &wm == &w.pre.mix;
            auto* cache = pre ? pre_hidden_cache : post_hidden_cache;
            const int advance = pre ? sp.k : sp.nE;
            const int skip = cache && advance == cfg.S && n_valid == Cx ? int(cache->ne[1]) : 0;
            auto* normalized = ggml_srf_depthwise_rms_skip(ctx, x, wm.depthwise, wm.pw_b, wm.norm, kRmsEps, skip);
            const int64_t fresh = Cx - skip;
            auto* hidden = swiglu(mm(wm.pj.w, b.r2(normalized, kFD, fresh * Bn)), wm.pj.b, GGML_TYPE_F32);
            auto* response = ggml_srf_grn_cached(ctx, b.r3(hidden, kFFS, fresh, Bn), wm.gamma, wm.beta,
                                                 cache, int(Cx), kFPS * cfg.S + 3, n_valid, first, count);
            auto* projected = b.add(mm(wm.po.w, b.r2(response, kFFS, count * Bn)), wm.po.b);
            auto* residual = b.vw3(x, kFD, count, Bn, f4(kFD), f4(Cx * kFD), f4(first * kFD));
            return b.add(residual, b.r3(projected, kFD, count, Bn));
        }
        ggml_tensor* projected;
        if (wm.depthwise) {
            // x is packed [channel, frame, band]. Treat each band as a batch of one-row images.
            auto* input = ggml_permute(ctx, b.r4(x, kFD, Cx, 1, Bn), 2, 0, 1, 3);
            auto* conv = ggml_conv_2d_dw_direct(ctx, wm.depthwise, input, 1, 1, 3, 0, 1, 1);
            projected = b.r2(ggml_permute(ctx, conv, 1, 2, 0, 3), kFD, Cx * Bn);
        } else {
            auto* pad = b.vw3(zeros3, kFD, 3, Bn, f4(kFD), f4(3 * kFD), 0);
            auto* xp = ggml_concat(ctx, ggml_concat(ctx, pad, x, 1), pad, 1);
            auto* im = ggml_im2col(ctx, kmix, b.r4(xp, kFD, Cx + 6, 1, Bn), 1, 1, 0, 0, 1, 1, true, imtype);
            projected = b.r2(mm(wm.dense, b.r2(im, kFD * 7, Cx * Bn)), kFD, Cx * Bn);
            dbgc(tag, "im", ggml_reshape_4d(ctx, im, kFD * 7, 1, Cx, Bn));
            dbgc(tag, "xp", xp);
        }
        auto* h = b.add(projected, wm.pw_b);
        dbgc(tag, "pw", b.r3(h, kFD, Cx, Bn));
        ggml_tensor* hid = swiglu(mm(wm.pj.w, rms(h, wm.norm, nullptr, kRmsEps, GGML_TYPE_F32)), wm.pj.b, GGML_TYPE_F32);   // [341, Cx * B]  (bias fused into the SwiGLU)
        dbgc(tag, "hid", b.r3(hid, kFFS, Cx, Bn));                                                   // (band, frame, hidden)
        ggml_tensor* hv = b.vw3(hid, kFFS, n_valid, Bn, f4(kFFS), f4(Cx * kFFS), f4((Cx - n_valid) * kFFS));
        ggml_tensor* g2 = ggml_sqrt(ctx, ggml_sum_rows(ctx, ggml_sqr(ctx, ggml_cont(ctx, ggml_permute(ctx, hv, 1, 0, 2, 3)))));   // [1, 341, B] = Gx
        ggml_tensor* gx = ggml_cont(ctx, ggml_permute(ctx, g2, 1, 0, 2, 3));                                                 // [341, 1, B]
        ggml_tensor* den = ggml_scale_bias(ctx, ggml_sum_rows(ctx, gx), 1.0f / kFFS, 1e-6f);                                 // [1, 1, B]
        ggml_tensor* nx = ggml_cont(ctx, ggml_permute(ctx, b.div(g2, den), 1, 0, 2, 3));                             // [341, 1, B] = Nx
        dbgc(tag, "gx", gx);                                                                          // (band, 1, hidden)
        auto slice = [&](ggml_tensor* t, int channels) {
            return b.vw3(t, channels, count, Bn, f4(channels), f4(Cx * channels), f4(first * channels));
        };
        auto* h_out = streaming_vulkan ? slice(hid, kFFS) : b.r3(hid, kFFS, Cx, Bn);
        auto* a1 = b.mul(h_out, nx);
        auto* a3 = b.add(b.add(b.mul(a1, wm.gamma), wm.beta), h_out);
        // All bands share the same output matrix. Give Vulkan one large 2-D GEMM.
        auto* po = b.add(b.r2(mm(wm.po.w, streaming_vulkan ? b.r2(a3, kFFS, count * Bn) : a3), kFD, count * Bn), wm.po.b);
        dbgc(tag, "po", b.r3(po, kFD, count, Bn));
        return b.add(streaming_vulkan ? slice(x, kFD) : x, b.r3(po, kFD, count, Bn));
    };
    // TransformerBlock over the 128 bands (sequence = bands, RoPE positions 0..127), independently per token.
    // x: logical (dim | band, token), rows contiguous.  Output: contiguous [dim, 128, R] (memory token, band, d).
    // out_ty = the block output type: F16 (ot) where the consumer accepts F16, F32 where it must stay F32 (the pre
    // block feeds the f32-only im2col input path).
    auto band_block = [&](ggml_tensor* x, const BlockW& wb, int dim, int heads, int ntok, ggml_type out_ty) -> ggml_tensor* {
        const size_t r3 = f4(3 * dim);
        ggml_tensor* hn = rms(x, wb.n1, nullptr, kRmsEps, projection_input_type(wb.qkv)); // [dim, 128, ntok]
        auto* qkv = b.r3(mm(wb.qkv.w, b.r2(hn, dim, Bn * ntok)), 3 * dim, Bn, ntok);
        ggml_tensor* o;
        if (streaming_vulkan && !vk_srf_fusion) {
            // Band attention has no KV ring. Its Vulkan kernel can read Q, K and
            // the strided V directly, avoiding three packing copies per block.
            auto a = std_attention_heads(ctx, qkv, band_pos, wb.nrw, kRmsEps);
            auto split_heads = [&](ggml_tensor* t) {
                return b.vw4(t, kDH, heads, Bn, ntok, f4(kDH), t->nb[1], t->nb[2], 0);
            };
            o = attn(split_heads(a.q), split_heads(a.k), split_heads(a.v), nullptr);
        } else {
            auto* y = nrrope(qkv, band_pos, w.rope, wb.nrw, kRmsEps);
            o = attn(b.vw4(y, kDH, heads, Bn, ntok, f4(kDH), r3, r3 * (size_t)Bn, 0),
                     b.vw4(y, kDH, heads, Bn, ntok, f4(2 * kDH), r3, r3 * (size_t)Bn, f4(dim)),
                     b.vw4(y, kDH, heads, Bn, ntok, f4(2 * kDH), r3, r3 * (size_t)Bn, f4(dim + kDH)), nullptr);
        }
        ggml_tensor* proj = mm_rows(wb.proj.w, o, dim, Bn, ntok);
        ggml_tensor* h1 = add3(b.r3(proj, dim, Bn, ntok), wb.proj.b, x, a3t);
        static bool dbg_once = false; if (debug && !dbg_once) { dbg_once = true; cap("dbg_bb_hn", ggml_cont(ctx, hn)); cap("dbg_bb_o", ggml_cont(ctx, o)); cap("dbg_bb_h1", ggml_cont(ctx, h1)); }
        auto* fn = rms(h1, wb.n2, nullptr, kRmsEps, projection_input_type(wb.gu));
        ggml_tensor* f = swiglu(mm(wb.gu.w, b.r2(fn, dim, Bn * ntok)), wb.gu.b, swt);
        static int dbg_i = 0;                                 // SRF_NET_DEBUG: capture the first band_block's internals
        if (debug && dbg_i < 2) {
            if (dbg_i == 0) cap("dbg_bb_dn", mm(wb.dn.w, f));
            else cap("dbg_bb_f", ggml_cont(ctx, f));
            ++dbg_i;
        }
        return add3(b.r3(mm(wb.dn.w, f), dim, Bn, ntok), wb.dn.b, h1, out_ty);   // [dim, 128, ntok]
    };

    // ---------------------------------------------------------------- raw ring + pre block
    ggml_tensor* raw_old = b.vw3(raw_ring, kFD, nC - 4 * sp.k, Bn, f4(kFD), f4(nC * kFD), f4(4 * sp.k * kFD));
    const size_t frame_stride = feats_in->nb[cfg.optimize_balanced ? 2 : 1];
    const size_t band_stride = feats_in->nb[cfg.optimize_balanced ? 1 : 2];
    ggml_tensor* raw_new = b.vw3(feats_in, kFD, 4 * sp.k, Bn, frame_stride, band_stride, 0);
    ggml_tensor* raw = ggml_cpy(ctx, ggml_concat(ctx, raw_old, raw_new, 1), raw_ring);                // view of the ring
    const int pre_first = trim_time_mix ? nC - 4 * nR : 0;
    const int pre_count = nC - pre_first;
    ggml_tensor* tm = time_mix(raw, sp.n_valid_pre, w.pre.mix, "pre", pre_first, pre_count);
    if (debug) {
        cap("dbg_dense", ggml_cont(ctx, w.pre.mix.dense));
        cap("dbg_raw_in", ggml_cont(ctx, raw));
    }
    ggml_tensor* pre_bt = b.vw3(tm, kFD, Bn, 4 * nR, f4(pre_count * kFD), f4(kFD), f4((pre_count - 4 * nR) * kFD));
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
        ggml_tensor* hn = rms(hin, wt.n1, nullptr, kRmsEps, projection_input_type(wt.qkv));
        ggml_tensor* qkvr = mm(wt.qkv.w, b.r2(hn, D, nR * Bn));      // raw qkv GEMM output [3D, R*B]
        ggml_tensor *q4, *kv_rows;
        if (streaming_vulkan && !vk_srf_fusion) {
            auto heads = std_attention_heads(ctx, b.r3(qkvr, 3 * D, nR, Bn), pos_in, wt.nrw, kRmsEps);
            auto split = [&](ggml_tensor* t) {
                return b.vw4(t, kDH, H, nR, Bn, f4(kDH), t->nb[1], t->nb[2], 0);
            };
            q4 = split(heads.q);
            // Only K and V go into the ring. Keep Q in place for the attention kernel.
            kv_rows = ggml_permute(ctx, ggml_concat(ctx, split(heads.k), split(heads.v), 0), 0, 2, 1, 3);
        } else {
            ggml_tensor* y = nrrope(b.r3(qkvr, 3 * D, nR, Bn), pos_in, w.rope, wt.nrw, kRmsEps);   // [3D, R, B]: qr | (k, v interleaved by head)
            if (l == 0 && capture) {
                // reference intermediates: q0/k0 recomputed from the raw GEMM output (capture-only), q1/k1/v views of y
                ggml_tensor* kq4 = b.vw4(y, kDH, H, nR, Bn, f4(2 * kDH), r3, r3 * (size_t)nR, f4(D));
                ggml_tensor* vv4 = b.vw4(y, kDH, H, nR, Bn, f4(2 * kDH), r3, r3 * (size_t)nR, f4(D + kDH));
                cap("l00_q0", rms(b.vw3(qkvr, D, nR, Bn, r3, r3 * (size_t)nR, 0), wt.nq, ggml_view_1d(ctx, wt.nrw, D, 0), kRmsEps, GGML_TYPE_F32));
                cap("l00_k0", rms(b.vw3(qkvr, D, nR, Bn, r3, r3 * (size_t)nR, f4(D)), wt.nk, ggml_view_1d(ctx, wt.nrw, D, f4(D)), kRmsEps, GGML_TYPE_F32));
                cap("l00_q1", ggml_cont(ctx, b.vw3(y, D, nR, Bn, r3, r3 * (size_t)nR, 0)));
                cap("l00_k1", b.r3(ggml_cont(ctx, kq4), D, nR, Bn));
                cap("l00_v", b.r3(ggml_cont(ctx, vv4), D, nR, Bn));
            }
            q4 = b.vw4(y, kDH, H, nR, Bn, f4(kDH), r3, r3 * (size_t)nR, 0);
            kv_rows = b.vw4(y, 2 * kDH, nR, H, Bn, r3, f4(2 * kDH), r3 * (size_t)nR, f4(D));
        }
        auto* kv_after = ggml_set_rows(ctx, kvring[(size_t)l], kv_rows, ids_in);
        const size_t rs = 2 * (size_t)kDH * ts;                        // ring row stride (one slot's 64 dims)
        ggml_tensor* o = skip_attn == 1 ? ggml_cont(ctx, q4) :
                      attn(q4,
                              ggml_permute(ctx, b.vw4(kv_after, kDH, Np, H, Bn, rs, rs * Np, rs * Np * H, 0), 0, 2, 1, 3),
                              ggml_permute(ctx, b.vw4(kv_after, kDH, Np, H, Bn, rs, rs * Np, rs * Np * H, kDH * ts), 0, 2, 1, 3), mask_in);   // [32, H, R, B]
        ggml_tensor* proj = mm(wt.proj.w, b.r2(o, D, nR * Bn));       // o memory (band, token, d')
        ggml_tensor* h1 = add3(b.r3(proj, D, nR, Bn), wt.proj.b, hin, a3t);
        auto* fn = rms(h1, wt.n2, nullptr, kRmsEps, projection_input_type(wt.gu));
        ggml_tensor* f = swiglu(mm(wt.gu.w, b.r2(fn, D, nR * Bn)), wt.gu.b, swt);
        ggml_tensor* ta = add3(b.r3(mm(wt.dn.w, f), D, nR, Bn), wt.dn.b, h1, a3t);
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
        // This residual can exceed 65504. Cooperative matrix kernels can round
        // the operand before their FP32 accumulation, so keep this GEMM in FP32.
        if (protect_up_projection && gup->op == GGML_OP_MUL_MAT)
            ggml_mul_mat_set_lowering(gup, GGML_MUL_MAT_LOWERING_VULKAN_F32_INPUTS);
        ggml_tensor* upo = b.vw4(gup, kFD, 4, nU, Bn, f4(kFD), f4(kFD * 4) * (size_t)Bn, f4(kFD * 4), 0);        // (c | j, t, b): strides 128 | 128 | 512 | 512 floats
        ggml_tensor* xu = b.add(b.r3(ggml_cont(ctx, upo), kFD, 4 * nU, Bn), w.up_b);                  // [128, 4nU, B] = (c | frame, b)
        ggml_tensor* xenc = b.vw3(pre_c, kFD, 4 * nU, Bn, f4(kFD), f4(4 * nR * kFD), f4(4 * t0 * kFD));
        ggml_tensor* nd = b.mul(ggml_l2_norm(ctx, xu, kL2Eps), w.fnd);
        ggml_tensor* ne = b.mul(ggml_l2_norm(ctx, xenc, kL2Eps), w.fne);
        ggml_tensor* gv = mm(w.fi.w, b.r2(ggml_concat(ctx, nd, ne, 0), 2 * kFD, 4 * nU * Bn));  // [512, rows], bias fused below
        ggml_tensor* hidden;
        if (geglu_fusion) {
            hidden = fused_time_mix ? ggml_srf_geglu_erf(ctx, gv, w.fi.b)
                                    : ggml_geglu_erf(ctx, b.add(gv, w.fi.b));
        } else {
            hidden = swiglu(gv, w.fi.b, GGML_TYPE_F32);
        }
        ggml_tensor* fused = add3(b.r3(mm(w.fo.w, hidden), kFD, 4 * nU, Bn), w.fo.b, xu, GGML_TYPE_F32);
        cap_dtf("fused", fused);
        // pf ring: drop the last 4 frames (the previous right-context token), append the fused frames, keep C
        // frames  (torch: cat([pf[:-4], x])[-C:], and cat([pf, x])[-C:] at the first emission when the ring is zero)
        ggml_tensor* pf_old = b.vw3(pf_ring, kFD, nC - 4 * nU, Bn, f4(kFD), f4(nC * kFD), f4((4 * nU - 4) * kFD));
        ggml_tensor* pf = ggml_cpy(ctx, ggml_concat(ctx, pf_old, fused, 1), pf_ring);
        // TimeMix still sees the complete window. The subsequent band block and stem
        // projection are independent per frame, so only run them for emitted frames.
        const bool trim_heads = cfg.optimize_balanced && !capture;
        const int head_frames = trim_heads ? kFPS * sp.nE : sp.L;
        const int first_frame = trim_heads ? sp.i_start : sp.lo_i;
        const int post_first = trim_time_mix ? first_frame : 0;
        const int post_count = trim_time_mix ? head_frames : nC;
        ggml_tensor* tmp = time_mix(pf, sp.n_valid_post, w.post.mix, "post", post_first, post_count);
        g->head_start = sp.i_start - first_frame;
        ggml_tensor* hp_bt = b.vw3(tmp, kFD, Bn, head_frames, f4(post_count * kFD), f4(kFD), f4((first_frame - post_first) * kFD));
        ggml_tensor* hpb = band_block(hp_bt, w.post.fb, kFD, kHS, head_frames, rt);
        cap_dtf_bt("hp", hpb);                                                            // reference (d, frame, band)
        ggml_tensor* heads = b.add(b.r3(mm_rows(w.heads.w, hpb, kFD, Bn, head_frames), kStems * kFD, Bn, head_frames), w.heads.b);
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
    if (!step_workspace) g->galloc = ggml_gallocr_new(ggml_backend_get_default_buffer_type(backend));
    return g.release();
}

// RoPE re-basing (engine.py: _rotate_cache): every cached key is rotated by an extra angle theta * (-shift), i.e. the
// positions become relative to the new base. Only keys are rotated.
void SubRoFormerNet::Impl::rebase(int shift) {
    // On Metal, changing the position input preserves the graph and its allocation.
    const bool packed_keys = fused_time_mix && kvtype == GGML_TYPE_F16;
    if (!rebase_graph || (!packed_keys && rebase_shift != shift)) {
        std::unique_ptr<Graph> g(new Graph);
        g->sig = "rebase";
        g->ctx = ggml_init({(size_t)(4 << 20), nullptr, true});
        if (!g->ctx) throw std::runtime_error("net: cannot create the re-base graph context");
        ggml_context* ctx = g->ctx;
        std::vector<ggml_tensor*> roots;
        for (int l = 0; l < NL; ++l) {
            ggml_tensor* kv = kvring[(size_t)l];
            if (packed_keys) {
                roots.push_back(ggml_srf_rebase_keys_inplace(ctx, kv, rebase_pos, w.rope));
                continue;
            }
            const size_t ts = ggml_type_size(kv->type);
            ggml_tensor* kview = ggml_view_4d(ctx, kv, kDH, Np, H, kBands, 2 * kDH * ts, 2 * (size_t)kDH * Np * ts,
                                              2 * (size_t)kDH * Np * H * ts, 0);        // the k half of every row
            // The accelerator graph can reuse cast scratch across layers.
            ggml_tensor* t = (is_metal || is_vulkan) ? ggml_cast(ctx, kview, GGML_TYPE_F32)
                                                   : ggml_cpy(ctx, kview, kv_tmp[(size_t)l]);
            ggml_tensor* r = std_ops ? std_rope(ctx, t, rebase_pos)
                : ggml_srf_rope(ctx, t, nullptr, w.rope, 2, -shift);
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
    if (packed_keys) {
        const int32_t pos = -shift;
        ggml_backend_tensor_set(rebase_pos, &pos, 0, sizeof(pos));
    } else if (std_ops) {
        const std::vector<int32_t> pos((size_t)Np, -shift);
        ggml_backend_tensor_set(rebase_pos, pos.data(), 0, pos.size() * sizeof(int32_t));
    }
    compute(rebase_graph.get());
}

void SubRoFormerNet::Impl::set_balanced_features(const float* src, int frames) {
    constexpr size_t frame_size = (size_t)kFD * kBands;
    constexpr int tile = 16;  // cache tile for the channel/band transpose
    static_assert(kFD % tile == 0 && kBands % tile == 0);
    for (int f = 0; f < frames; ++f) {
        const float* in = src + f * frame_size;
        float* packed = feats_buf.data() + f * frame_size;
        for (int b0 = 0; b0 < kBands; b0 += tile) for (int c0 = 0; c0 < kFD; c0 += tile) {
            for (int b = b0; b < b0 + tile; ++b) for (int c = c0; c < c0 + tile; ++c) {
                packed[b * kFD + c] = in[c * kBands + b];
            }
        }
        const size_t pos = (size_t)(frames_in - frames + f) % (size_t)Cm;
        std::memcpy(raw_host.data() + pos * frame_size, packed, frame_size * sizeof(float));
    }
    ggml_backend_tensor_set(feats_in, feats_buf.data(), 0, frames * frame_size * sizeof(float));
}

void SubRoFormerNet::Impl::set_inputs(const StepParams& sp) {
    const size_t frames = (size_t)kFPS * sp.k;
    const size_t nf = pending.size() / ((size_t)kFD * kBands);
    const float* src = pending.data() + (nf - frames) * kFD * kBands;
    if (cfg.optimize_balanced) {
        set_balanced_features(src, (int)frames);
    } else {
        for (size_t f = 0; f < frames; ++f) {
            const float* frame = src + f * kFD * kBands;
            for (int b = 0; b < kBands; ++b) {
                float* dst = &feats_buf[(size_t)b * kFPS * max_k * kFD + f * kFD];
                for (int c = 0; c < kFD; ++c) dst[c] = frame[(size_t)c * kBands + b];
            }
        }
        ggml_backend_tensor_set(feats_in, feats_buf.data(), 0, feats_buf.size() * sizeof(float));
    }
    std::vector<int32_t> pos(R), ids(R);
    for (int t = 0; t < R; ++t) {
        const int tok = sp.lo + t;
        pos[(size_t)t] = std::max(tok - base, 0);                       // rel_q (padding tokens get an arbitrary valid angle)
        ids[(size_t)t] = (((tok + bug_slot_shift) % N) + N) % N;        // slot = token mod N (non-negative)
    }
    ggml_backend_tensor_set(pos_in, pos.data(), 0, (size_t)R * 4);
    ggml_backend_tensor_set(ids_in, ids.data(), 0, (size_t)R * 4);
    if (sp.P > 0) { // Graphs only read tokmask_in while the left context is padded.
        std::vector<float> tm((size_t)D * R, 1.f);
        std::fill_n(tm.begin(), (size_t)D * sp.P, 0.f);
        ggml_backend_tensor_set(tokmask_in, tm.data(), 0, tm.size() * 4);
    }
    const int allowed = std::min(sp.hi, N);
    if (uploaded_valid_slots != allowed) {
        std::vector<float> mask(Np, -INFINITY);
        std::fill_n(mask.begin(), allowed, 0.f);
        ggml_backend_tensor_set(mask_in, mask.data(), 0, mask.size() * 4);
        std::copy_n(mask.begin(), N, last_mask.begin());
        uploaded_valid_slots = allowed;
    }
    for (int t = 0; t < R; ++t) { last_slots[(size_t)t] = ids[(size_t)t]; last_relq[(size_t)t] = pos[(size_t)t]; }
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

const char* SubRoFormerNet::device_description() const {
    return ggml_backend_dev_description(ggml_backend_get_device(impl_->backend));
}

bool SubRoFormerNet::uses_vulkan() const { return impl_->is_vulkan; }

uint64_t SubRoFormerNet::peak_model_bytes() const { return impl_->peak_model_bytes.load(std::memory_order_relaxed); }

bool SubRoFormerNet::vulkan_info(char* info, size_t size) const {
#if defined(SRF_HAVE_VULKAN)
    return ggml_backend_vk_runtime_info(impl_->backend, info, size);
#else
    (void)info; (void)size;
    return false;
#endif
}

void SubRoFormerNet::warm_rebase() {
    if (impl_->fused_time_mix && impl_->kvtype == GGML_TYPE_F16) impl_->rebase(0);
}

void SubRoFormerNet::reset() {
    impl_->reset_state();
    n_feat = n = e0_next = tokens_emitted = rebase_count = 0;
    last_ns_build = last_ns_compute = last_ns_readback = last_ns_mask = last_ns_total = 0;
}

void SubRoFormerNet::add_features(const float* feats, int k) {
    Impl& I = *impl_;
    if (k <= 0) return;
    const size_t nf = kFPS * (size_t)k, frame = (size_t)kFD * kBands;
    // graph input of the next step: the newest frames the raw ring can hold
    I.pending.insert(I.pending.end(), feats, feats + nf * frame);
    if (I.pending.size() > (size_t)I.C * frame) I.pending.erase(I.pending.begin(), I.pending.end() - (size_t)I.C * frame);
    // Balanced populates its host mirror while packing the same frames for upload.
    if (!I.cfg.optimize_balanced) {
        for (size_t f = 0; f < nf; ++f) {
            const size_t pos = ((size_t)I.frames_in + f) % (size_t)I.Cm;
            const float* src = feats + f * frame;
            for (int c = 0; c < kFD; ++c) {                           // (frame, channel, band) -> [channel][frame][band]
                std::memcpy(&I.raw_host[(size_t)c * kFD * I.Cm + pos * kFD], src + (size_t)c * kBands, (size_t)kBands * 4);
            }
        }
    }
    I.frames_in += (long long)nf;
    n_feat += k;
}

bool SubRoFormerNet::step_pending() const { return impl_ && impl_->pipe_state != Impl::PIPE_IDLE; }

int SubRoFormerNet::step_submit() {
    Impl& I = *impl_;
    const long long t0 = now_ns();
    last_ns_build = last_ns_compute = last_ns_readback = last_ns_mask = last_ns_total = 0;
    if (I.pipe_state == Impl::PIPE_SUBMITTED) throw std::runtime_error("net: step_submit while a step awaits flush");
    // a flushed-but-unmasked step is fine: its snapshot (pipe_e0/pipe_nE, heads_buf) is host-only and
    // survives this submit; masks() runs after it, overlapping the submitted graph.
    const int hi = n_feat, lo = hi - I.R;
    if (hi - n <= 0) return -1;                                        // no new token
    StepParams sp;
    sp.k = (int)(I.pending.size() / ((size_t)kFPS * kFD * kBands));
    if (sp.k < 1) return -1;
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
    I.compute(g, true);
    I.cur = g;
    g->last_use = ++I.clock;
    const long long t2 = now_ns();
    // ---- bookkeeping (engine.py); the host mirrors these live on are only read by masks(), which the
    // caller runs (on this thread) before the next submit.
    I.pending.clear();
    n = hi;
    sp.emit = sp.emit && I.stop_layer < 0;   // (stop_layer >= 0: profiling, the graph has no emission)
    if (sp.emit) { e0_next = sp.e1; tokens_emitted += sp.nE; I.pf_tok1 = sp.c1; }
    I.pipe_state = Impl::PIPE_SUBMITTED;
    I.pipe_sp = sp;
    I.pipe_g = g;
    last_ns_build = ns_build;
    last_ns_compute = (t2 - t1) + ns_rebase;   // submit duration; the GPU wait moves to step_flush()
    last_ns_total = now_ns() - t0;
    return sp.nE;
}

// Waits for the submitted graph and copies its masks out of the graph arena.  Must run before the
// next step_submit() (the arena placement is reused) and before anything else touches the backend.
int SubRoFormerNet::step_flush() {
    Impl& I = *impl_;
    if (I.pipe_state == Impl::PIPE_IDLE) return 0;
    if (I.pipe_state != Impl::PIPE_SUBMITTED) return I.pipe_sp.emit ? I.pipe_sp.nE : 0;
    const long long t0 = now_ns();
    ggml_backend_synchronize(I.backend);
    const long long t1 = now_ns();
    last_ns_compute += t1 - t0;               // the wait completes the compute timing of this step
    if (I.pipe_sp.emit) {
        Graph* g = I.pipe_g;
        const int n_frames = kFPS * I.pipe_sp.nE;
        constexpr size_t head_frame_size = (size_t)kBands * kStems * kFD;
        const size_t first = size_t(g->head_start) * head_frame_size;
        if (I.cfg.optimize_balanced && g->heads->type == GGML_TYPE_F32) {
#if defined(SRF_HAVE_METAL)
            // compute() has synchronized. Finish consuming the shared arena before the next graph;
            // valid until then because the deferred pipeline (Vulkan) never takes this branch.
            if (I.is_metal) I.pipe_shared_masks = static_cast<const float*>(ggml_backend_metal_get_shared_tensor_data(g->heads)) + first;
#endif
            if (!I.pipe_shared_masks) {
                I.heads_buf.resize(n_frames * head_frame_size);
                ggml_backend_tensor_get(g->heads, I.heads_buf.data(), first * sizeof(float), I.heads_buf.size() * sizeof(float));
            }
        } else {
            I.read(g->heads, I.heads_buf);
        }
        last_ns_readback = now_ns() - t1;
    }
    I.pipe_state = Impl::PIPE_FLUSHED;
    I.pipe_flushed = true;
    I.pipe_e0 = I.pipe_sp.emit ? I.pipe_sp.e0 : 0;
    I.pipe_nE = I.pipe_sp.emit ? I.pipe_sp.nE : 0;
    return I.pipe_sp.emit ? I.pipe_sp.nE : 0;
}

// Appends the masked spectra of the flushed step: host complex product of the features and the stem
// masks.  est[s][ch][band][frame][bin] = complex(feats) * complex(mask),  channel = ch * 64 + bin * 2 + (re, im).
int SubRoFormerNet::step_masks(std::vector<std::complex<float>>& est) {
    Impl& I = *impl_;
    if (!I.pipe_flushed) return 0;
    const int emit_e0 = I.pipe_e0, emit_nE = I.pipe_nE;
    const bool emit = emit_nE > 0;
    const long long t0 = now_ns();
    if (emit) {
        const int n_frames = kFPS * emit_nE;
        constexpr size_t head_frame_size = (size_t)kBands * kStems * kFD;
        const float* masks = I.pipe_shared_masks ? I.pipe_shared_masks : I.heads_buf.data();
        const size_t start = est.size();
        est.resize(start + size_t(n_frames) * head_frame_size / 2);
        auto* dest = est.data() + start;
        const size_t feature_stride = I.cfg.optimize_balanced ? 1 : (size_t)kFD * I.Cm;
        for (int s = 0; s < kStems; ++s) for (int ch = 0; ch < 2; ++ch) for (int band = 0; band < kBands; ++band) {
            for (int l = 0; l < n_frames; ++l) {
                const float* mk = &masks[((size_t)l * kBands + (size_t)band) * (kStems * kFD) + (size_t)(s * kFD + ch * 64)];
                const size_t fpos = ((size_t)(kFPS * emit_e0 + l)) % (size_t)I.Cm;  // absolute frame 4*e0 + l
                const size_t feature_offset = I.cfg.optimize_balanced ? (fpos * kBands + band) * kFD + ch * 64
                                                                       : (size_t)(ch * 64) * feature_stride + fpos * kFD + band;
                const float* ft = &I.raw_host[feature_offset];
                for (int fbin = 0; fbin < 32; ++fbin) {
                    const float mr = mk[2 * fbin], mi = mk[2 * fbin + 1];
                    const float fr = ft[(size_t)(2 * fbin) * feature_stride], fi = ft[(size_t)(2 * fbin + 1) * feature_stride];
                    dest[fbin] = {fr * mr - fi * mi, fr * mi + fi * mr};
                }
                dest += 32;
            }
        }
    }
    last_ns_mask = now_ns() - t0;
    // pipe_state and pipe_g stay as-is: the next submit may already be in flight and owns them.
    // masks() consumed the flushed snapshot (pipe_e0/pipe_nE, heads_buf) only.
    I.pipe_shared_masks = nullptr;
    I.pipe_flushed = false;
    return emit_nE;
}

int SubRoFormerNet::step(std::vector<std::complex<float>>& est) {
    // The classic synchronous step, verbatim (engine.py semantics).  The async pipeline splits this
    // into step_submit / step_flush / step_masks; both paths must stay equivalent.
    Impl& I = *impl_;
    const long long t0 = now_ns();
    last_ns_build = last_ns_compute = last_ns_readback = last_ns_mask = last_ns_total = 0;
    if (I.pipe_state == Impl::PIPE_SUBMITTED || I.pipe_flushed) throw std::runtime_error("net: step while a step awaits flush/masks");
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
        const int n_frames = kFPS * sp.nE;
        constexpr size_t head_frame_size = (size_t)kBands * kStems * kFD;
        int lh0 = g->head_start;
        std::vector<float> local_heads;
        auto& heads = I.cfg.optimize_balanced ? I.heads_buf : local_heads;
        const float* masks = nullptr;
        if (I.cfg.optimize_balanced && g->heads->type == GGML_TYPE_F32) {
            const size_t first = size_t(lh0) * head_frame_size;
#if defined(SRF_HAVE_METAL)
            // compute() has synchronized. Finish consuming the shared arena before the next graph.
            if (I.is_metal) masks = static_cast<const float*>(ggml_backend_metal_get_shared_tensor_data(g->heads));
#endif
            if (masks) {
                masks += first;
            } else {
                heads.resize(n_frames * head_frame_size);
                ggml_backend_tensor_get(g->heads, heads.data(), first * sizeof(float), heads.size() * sizeof(float));
                masks = heads.data();
            }
            lh0 = 0;
        } else {
            I.read(g->heads, heads);
            masks = heads.data();
        }
        const long long read_done = now_ns();
        last_ns_readback = read_done - t2;
        const size_t start = est.size();
        est.resize(start + size_t(n_frames) * head_frame_size / 2);
        auto* dest = est.data() + start;
        const size_t feature_stride = I.cfg.optimize_balanced ? 1 : (size_t)kFD * I.Cm;
        for (int s = 0; s < kStems; ++s) for (int ch = 0; ch < 2; ++ch) for (int band = 0; band < kBands; ++band) {
            for (int l = 0; l < n_frames; ++l) {
                const float* mk = &masks[((size_t)(lh0 + l) * kBands + (size_t)band) * (kStems * kFD) + (size_t)(s * kFD + ch * 64)];
                const size_t fpos = ((size_t)(kFPS * sp.e0 + l)) % (size_t)I.Cm;  // absolute frame 4*e0 + l
                const size_t feature_offset = I.cfg.optimize_balanced ? (fpos * kBands + band) * kFD + ch * 64
                                                                       : (size_t)(ch * 64) * feature_stride + fpos * kFD + band;
                const float* ft = &I.raw_host[feature_offset];
                for (int fbin = 0; fbin < 32; ++fbin) {
                    const float mr = mk[2 * fbin], mi = mk[2 * fbin + 1];
                    const float fr = ft[(size_t)(2 * fbin) * feature_stride], fi = ft[(size_t)(2 * fbin + 1) * feature_stride];
                    dest[fbin] = {fr * mr - fi * mi, fr * mi + fi * mr};
                }
                dest += 32;
            }
        }
        last_ns_mask = now_ns() - read_done;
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
