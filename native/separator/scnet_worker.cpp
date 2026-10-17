// scnet_worker.cpp — dependency-free SCNet inference (C++17, single file).
//
// Vendored from music_separation/streaming scnet_scratch.cpp for Sonicanvas;
// the engine and the offline file modes (--check-lstm/--check-stages/OLA/
// --pipeline) are kept so the copy can still be validated against the training
// repo. Stream modes added for the Sonicanvas "separator" node:
//
//   scnet-worker --stream [--weights DIR] [--ctx-frames 80] [--emit-frames 32]
//                [--margin-sec 0.75]
//     stdin : raw interleaved float32 stereo @48000 (EOF = shutdown: drain the
//             zero-padded tail passes and exit)
//     stdout: one handshake JSON line once the weights are loaded, then raw
//             interleaved float32 4ch @48000 — per-stem mono (L+R downmix) in
//             the order drums/bass/other/vocals. Logs go to stderr only.
//   scnet-worker --self-test LATENCY_SEC [--stall-every N --stall-ms M]
//     Same protocol without weights/model: ch0=L, ch1=R, ch2=(L+R)/2, ch3=0,
//     delayed by LATENCY_SEC. For protocol/PDC tests; the optional bursty
//     stall (sleep M ms every N input chunks) simulates compute jitter to
//     exercise the core-side adaptive playpoint.
//   scnet-worker --check-resampler
//     Round-trips a 1 kHz sine through the 48k<->44.1k polyphase pair and
//     reports SNR vs the delayed original (validates the tap/phase layout).
//
// Same WAV->stems pipeline as scnet_infer.cpp (OLA streaming, rect-window
// STFT/iSTFT via vDSP), but the spectral core is implemented from scratch
// instead of running onnxruntime: convs/GN/LSTM/DFT-matmuls built directly on
// Apple Accelerate (cblas_sgemm + vDSP + vecLib vector math). Weights come
// from export_weights.py (pretrained/scnet_scratch/{weights.bin,manifest.txt}).
//
// Optimized revision: all hot elementwise work vectorized (vforce/vDSP) and
// threaded (persistent pool); conv3x3 im2col is row-blocked memcpy into a
// reused thread-local buffer; the LSTM projects each gate with its own GEMM
// straight into (M,H) buffers so the recurrence is one small GEMM + ~10
// vector calls per step with zero allocations, and the two directions run on
// separate threads; the freq-LSTM consumes the (C,F,T) tensor through a
// strided lda so its big transposes disappear; ConvTranspose bands with
// k == s are one (k*Co, fb*T) GEMM over the un-stuffed input (each output row
// has exactly one non-zero tap -> k-fold FLOP cut); gelu uses the
// Abramowitz-Stegun erf polynomial (|err| <= 1.5e-7).
//
// Build: see build_scratch.sh (upstream); here built by `npm run build:worker`
// with -mavx2 -mfma for distribution. Validate: --check-stages compares every
// stage against the torch reference dumps from export_weights.py --stages.
//
// usage (offline, unchanged): scnet_worker <weights_dir> input.wav out_dir
//                            [--overlap 2] [--sessions 2]
// usage (streaming):      scnet_worker --stream/--self-test/... (see above)
//
// Validated against torch on the real checkpoint: spectral core ~112 dB,
// end-to-end stems 50-79 dB vs the Python OLA pipeline; multi-session output
// is bit-exact vs single-session. Performance vs the ORT binary (same flags):
// --sessions 8: 29-43% FASTER (shared work pool scales; ORT per-session
// thread pools contend); --sessions 1: ~28% slower (LSTM recurrence floor:
// 476 sequential steps x 12 BiLSTMs of small GEMMs). Batch/file throughput
// -> this binary; single-stream low latency -> the ORT binary. SCRATCH_WORKERS
// env var overrides the pool size; -DSCRATCH_PROF enables per-op profiling.

#include "scnet_common.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <functional>
#include <immintrin.h>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#if defined(__APPLE__)
#include <pthread/qos.h>
#endif

namespace fs = std::filesystem;

// Sonicanvas 核的音频线程走 CoreAudio 实时优先级，但无输出端点时的 10ms 兜底线程
// 是普通优先级——worker 的 5 级流水若同为 default QoS，满核时会与它同带竞争。
// USER_INITIATED：明确低于交互/音频带、高于 utility，吞吐基本不受影响。
static void set_stream_qos() {
#if defined(__APPLE__)
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INITIATED, 0); // 作用于调用线程自身
#endif
}

// wall-clock helper always available (used by the worker stage timers)
static inline double prof_now0() {
    return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count();
}

// ------------------------------------------------------------ profiling ----
struct Prof {
    std::map<std::string, double> t;
    std::map<std::string, int64_t> cnt;
    std::mutex mu;
    double total = 0;
    std::chrono::steady_clock::time_point t0;
    static Prof& get() { static Prof p; return p; }
    void begin() { t.clear(); cnt.clear(); t0 = std::chrono::steady_clock::now(); }
    void end() { total = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count(); }
    void add(const char* k, double s) {
        std::lock_guard<std::mutex> lk(mu);
        t[k] += s;
    }
    void bump(const char* k) {
        std::lock_guard<std::mutex> lk(mu);
        cnt[k]++;
    }
    void dump() {
        fprintf(stderr, "---- profile (total %.2fs) ----\n", total);
        double acc = 0;
        for (auto& [k, v] : t) {
            fprintf(stderr, "  %-34s %8.3fs  x%-4lld %5.1f%%\n", k.c_str(), v, (long long)cnt[k], 100 * v / total);
            acc += v;
        }
        fprintf(stderr, "  %-34s %8.3fs\n", "(sum)", acc);
    }
};
struct ScopeP {
    const char* k;
    std::chrono::steady_clock::time_point t0;
    ScopeP(const char* key) : k(key), t0(std::chrono::steady_clock::now()) {}
    ~ScopeP() {
        double s = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
        Prof::get().add(k, s);
        Prof::get().cnt[k]++;
    }
};
#ifdef SCRATCH_PROF
#define PROF_CONCAT_(a, b) a##b
#define PROF_CONCAT(a, b) PROF_CONCAT_(a, b)
#define PROF_SCOPE(name) ScopeP PROF_CONCAT(_sp_, __LINE__)(name)
static inline double prof_now() { return std::chrono::duration<double>(std::chrono::steady_clock::now().time_since_epoch()).count(); }
#else
#define PROF_SCOPE(name)
#endif

// ----------------------------------------------------------- thread pool ----
static thread_local int tpool_depth = 0;

struct Pool {
    struct Chunk {
        const std::function<void(int, int)>* fn;
        int b, e;
        std::atomic<int>* remain;
    };
    std::deque<Chunk> q;
    std::mutex mu;
    std::condition_variable cv;
    std::vector<std::thread> th;
    bool stop = false;

    static int nworker() {
        static int n = [] {
            const char* e = getenv("SCRATCH_WORKERS");
            if (e && atoi(e) >= 1) return atoi(e);
            return (int)std::max(1u, std::thread::hardware_concurrency());
        }();
        return n;
    }

    Pool() {  // workers start with the singleton (magic static = thread-safe)
        for (int i = 0; i < Pool::nworker(); i++)
            th.emplace_back([this] {
                for (;;) {
                    Pool::Chunk c;
                    {
                        std::unique_lock<std::mutex> lk(mu);
                        cv.wait(lk, [&] { return stop || !q.empty(); });
                        if (stop && q.empty()) return;
                        c = q.front();
                        q.pop_front();
                    }
                    tpool_depth = 1;
                    (*c.fn)(c.b, c.e);
                    tpool_depth = 0;
                    {
                        std::lock_guard<std::mutex> lk(mu);
                        c.remain->fetch_sub(1);
                        cv.notify_all();
                    }
                }
            });
    }
};

static Pool* pool_ptr() {
    static Pool* p = new Pool();
    return p;
}
static Pool& pool() { return *pool_ptr(); }

// run fn(begin, end) over [0, n) on the pool; falls back to serial when
// called from inside a pool chunk (nested), n is trivial, or the pool is
// single-worker (avoids queue round-trips on the SCRATCH_WORKERS=1 path)
static void parfor(int n, const std::function<void(int, int)>& fn) {
    if (n <= 1 || tpool_depth || Pool::nworker() <= 1) { fn(0, n); return; }
    Pool& p = pool();
    int nch = std::min(Pool::nworker(), n);
    int chunk = (n + nch - 1) / nch;
    std::atomic<int> remain{0};
    {
        std::lock_guard<std::mutex> lk(p.mu);
        for (int b = 0; b < n; b += chunk) {
            int e = std::min(n, b + chunk);
            p.q.push_back({&fn, b, e, &remain});
            remain.fetch_add(1);
        }
        p.cv.notify_all();
    }
    for (;;) {  // caller helps drain (any pending chunks, not just ours)
        Pool::Chunk c;
        bool got = false;
        {
            std::lock_guard<std::mutex> lk(p.mu);
            // only OUR chunks: a foreign chunk could resize a tls_scratch
            // slot that this thread's captured pointers still refer to
            if (!p.q.empty() && p.q.front().fn == &fn) { c = p.q.front(); p.q.pop_front(); got = true; }
        }
        if (!got) break;
        (*c.fn)(c.b, c.e);
        {
            std::lock_guard<std::mutex> lk(p.mu);
            c.remain->fetch_sub(1);
            p.cv.notify_all();
        }
    }
    std::unique_lock<std::mutex> lk(p.mu);
    p.cv.wait(lk, [&] { return remain == 0; });
}

// grow-only per-thread float scratch (one thread must not need two live
// buffers from the same slot)
static float* tls_scratch(int64_t n, int slot) {
    static thread_local std::vector<float> buf[5];
    auto& b = buf[slot];
    if ((int64_t)b.size() < n) b.resize(n);
    return b.data();
}

// ------------------------------------------------------------------ utils --

struct Arr {  // fp32 tensor, row-major, shape in "C, spatial..." order
    std::vector<int> shape;
    std::vector<float> v;
    int64_t size() const { return (int64_t)v.size(); }
};

static void die(const char* m) { fprintf(stderr, "%s\n", m); exit(1); }

struct Weights {
    std::map<std::string, Arr> m;
    std::vector<float> blob;

    explicit Weights(const std::string& dir) {
        fprintf(stderr, "loading weights from %s\n", dir.c_str());
        FILE* f = fopen((dir + "/manifest.txt").c_str(), "r");
        if (!f) die("cannot open manifest");
        int n;
        if (fscanf(f, "%d", &n) != 1) die("bad manifest");
        char name[256];
        std::vector<std::pair<std::string, Arr>> flat;
        int64_t max_off = 0;
        for (int i = 0; i < n; i++) {
            int nd;
            if (fscanf(f, "%255s %d", name, &nd) != 2) die("bad manifest row");
            Arr a;
            a.shape.resize(nd);
            int64_t cnt = 1;
            for (int d = 0; d < nd; d++) { fscanf(f, "%d", &a.shape[d]); cnt *= a.shape[d]; }
            int64_t off;
            fscanf(f, "%lld", (long long*)&off);
            flat.push_back({name, a});
            m[name] = a;
            offsets[name] = off;
            max_off = std::max(max_off, off + cnt);
        }
        fclose(f);
        blob.resize(max_off);
        FILE* bf = fopen((dir + "/weights.bin").c_str(), "rb");
        if (!bf || fread(blob.data(), 4, max_off, bf) != (size_t)max_off) die("cannot read weights");
        fclose(bf);
    }
    std::map<std::string, int64_t> offsets;
    const float* operator[](const std::string& name) const {
        auto it = offsets.find(name);
        if (it == offsets.end()) { fprintf(stderr, "missing weight %s\n", name.c_str()); exit(1); }
        return blob.data() + it->second;
    }
};

// ------------------------------------------------------------------ ops ----

// MLAS-style packed-B GEMM (ported from onnxruntime core/mlas/lib/sgemm.cpp +
// FgemmKernelFma3Common.h): B is pre-packed into 16-column tiles laid out
// [n16][k][16] (zero-padded along N); the driver sweeps n-panels (128 wide)
// with the panel L2-resident while A streams through unpacked, 4 rows at a
// time against all 8 tiles of the panel, k innermost (8 FMAs per 2 B loads +
// 4 broadcasts). zero=false accumulates into C (beta=1), like ORT's
// per-timestep recurrent GEMM.
struct PackedB {
    std::vector<float> t;  // [ceil(N/16)][K][16]
    int N = 0, K = 0;
};

static PackedB pack_b(const float* B, int N, int K) {
    // B row-major (N, K) — e.g. a torch weight (Out, In); the packed tile for
    // 16 output columns holds each K-run of those columns contiguously.
    PackedB p;
    p.N = N;
    p.K = K;
    int n16 = (N + 15) / 16;
    p.t.assign((int64_t)n16 * K * 16, 0.f);
    for (int b = 0; b < n16; b++) {
        int c = std::min(16, N - b * 16);
        float* dst = p.t.data() + (int64_t)b * K * 16;
        for (int j = 0; j < c; j++) {
            const float* src = B + (int64_t)(b * 16 + j) * K;
            for (int k = 0; k < K; k++) dst[(int64_t)k * 16 + j] = src[k];
        }
    }
    return p;
}

// C (M,N) = A (M,K) @ Bp^T (+C when zero==false). A row stride lda.
static void gemm_nt_packed_t(const float* A, int lda, const float* tiles, float* C, int ldc,
                              int M, int N, int K, bool zero) {
    const int n16all = (N + 15) / 16;
    const int KP = K;  // k-panel sub-blocking measured slower (C r/w per panel); disabled
    for (int k0 = 0; k0 < K; k0 += KP) {
    const int kn = std::min(K, k0 + KP);
    const bool z0 = zero && k0 == 0;
    for (int n0 = 0; n0 < n16all; n0 += 8) {  // 8 tiles = 128 columns
        int nb = std::min(8, n16all - n0);
        for (int m0 = 0; m0 < M; m0 += 4) {
            const int mr = std::min(4, M - m0);
            float* cbase = C + (int64_t)m0 * ldc;
            const float* a0 = A + (int64_t)m0 * lda;
            for (int bi = 0; bi < nb; bi++) {
                const float* tile = tiles + (int64_t)(n0 + bi) * K * 16;
                __m256 acc[4][2];
                if (z0) {
                    for (int r = 0; r < 4; r++) acc[r][0] = acc[r][1] = _mm256_setzero_ps();
                } else {
                    float* c = cbase + (n0 + bi) * 16;
                    // only the mr rows in range — a full 4-row load overruns C
                    // when M % 4 != 0
                    for (int r = 0; r < mr; r++) {
                        acc[r][0] = _mm256_loadu_ps(c + (int64_t)r * ldc);
                        acc[r][1] = _mm256_loadu_ps(c + (int64_t)r * ldc + 8);
                    }
                    for (int r = mr; r < 4; r++) acc[r][0] = acc[r][1] = _mm256_setzero_ps();
                }
                if (mr == 4) {
                    // branch-free fast path, k unrolled by 2
                    int k = k0;
                    for (; k + 2 <= kn; k += 2) {
                        const float* bk = tile + (int64_t)k * 16;
                        const float* bk1 = tile + (int64_t)(k + 1) * 16;
                        __m256 b0 = _mm256_loadu_ps(bk), b1 = _mm256_loadu_ps(bk + 8);
                        __m256 c0 = _mm256_loadu_ps(bk1), c1 = _mm256_loadu_ps(bk1 + 8);
                        __m256 av0 = _mm256_broadcast_ss(a0 + k);
                        __m256 av1 = _mm256_broadcast_ss(a0 + lda + k);
                        __m256 av2 = _mm256_broadcast_ss(a0 + 2 * lda + k);
                        __m256 av3 = _mm256_broadcast_ss(a0 + 3 * lda + k);
                        __m256 bv0 = _mm256_broadcast_ss(a0 + k + 1);
                        __m256 bv1 = _mm256_broadcast_ss(a0 + lda + k + 1);
                        __m256 bv2 = _mm256_broadcast_ss(a0 + 2 * lda + k + 1);
                        __m256 bv3 = _mm256_broadcast_ss(a0 + 3 * lda + k + 1);
                        acc[0][0] = _mm256_fmadd_ps(av0, b0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(av0, b1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(av1, b0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(av1, b1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(av2, b0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(av2, b1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(av3, b0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(av3, b1, acc[3][1]);
                        acc[0][0] = _mm256_fmadd_ps(bv0, c0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(bv0, c1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(bv1, c0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(bv1, c1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(bv2, c0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(bv2, c1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(bv3, c0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(bv3, c1, acc[3][1]);
                        if (k + 4 > kn) break;
                        const float* bk2 = tile + (int64_t)(k + 2) * 16;
                        const float* bk3 = tile + (int64_t)(k + 3) * 16;
                        __m256 d0 = _mm256_loadu_ps(bk2), d1 = _mm256_loadu_ps(bk2 + 8);
                        __m256 e0 = _mm256_loadu_ps(bk3), e1 = _mm256_loadu_ps(bk3 + 8);
                        __m256 cv0 = _mm256_broadcast_ss(a0 + k + 2);
                        __m256 cv1 = _mm256_broadcast_ss(a0 + lda + k + 2);
                        __m256 cv2 = _mm256_broadcast_ss(a0 + 2 * lda + k + 2);
                        __m256 cv3 = _mm256_broadcast_ss(a0 + 3 * lda + k + 2);
                        __m256 dv0 = _mm256_broadcast_ss(a0 + k + 3);
                        __m256 dv1 = _mm256_broadcast_ss(a0 + lda + k + 3);
                        __m256 dv2 = _mm256_broadcast_ss(a0 + 2 * lda + k + 3);
                        __m256 dv3 = _mm256_broadcast_ss(a0 + 3 * lda + k + 3);
                        acc[0][0] = _mm256_fmadd_ps(cv0, d0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(cv0, d1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(cv1, d0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(cv1, d1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(cv2, d0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(cv2, d1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(cv3, d0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(cv3, d1, acc[3][1]);
                        acc[0][0] = _mm256_fmadd_ps(dv0, e0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(dv0, e1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(dv1, e0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(dv1, e1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(dv2, e0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(dv2, e1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(dv3, e0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(dv3, e1, acc[3][1]);
                        k += 2;
                    }
                    for (; k < kn; k++) {
                        const float* bk = tile + (int64_t)k * 16;
                        __m256 b0 = _mm256_loadu_ps(bk), b1 = _mm256_loadu_ps(bk + 8);
                        __m256 av0 = _mm256_broadcast_ss(a0 + k);
                        __m256 av1 = _mm256_broadcast_ss(a0 + lda + k);
                        __m256 av2 = _mm256_broadcast_ss(a0 + 2 * lda + k);
                        __m256 av3 = _mm256_broadcast_ss(a0 + 3 * lda + k);
                        acc[0][0] = _mm256_fmadd_ps(av0, b0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(av0, b1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(av1, b0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(av1, b1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(av2, b0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(av2, b1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(av3, b0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(av3, b1, acc[3][1]);
                    }
                } else {
                    for (int k = k0; k < kn; k++) {
                        const float* bk = tile + (int64_t)k * 16;
                        __m256 b0 = _mm256_loadu_ps(bk), b1 = _mm256_loadu_ps(bk + 8);
                        for (int r = 0; r < mr; r++) {
                            __m256 av = _mm256_broadcast_ss(a0 + (int64_t)r * lda + k);
                            acc[r][0] = _mm256_fmadd_ps(av, b0, acc[r][0]);
                            acc[r][1] = _mm256_fmadd_ps(av, b1, acc[r][1]);
                        }
                    }
                }
                float* c = cbase + (n0 + bi) * 16;
                const int valid = N - (n0 + bi) * 16;  // columns left in this tile
                if (valid >= 16) {
                    for (int r = 0; r < mr; r++) {
                        _mm256_storeu_ps(c + (int64_t)r * ldc, acc[r][0]);
                        _mm256_storeu_ps(c + (int64_t)r * ldc + 8, acc[r][1]);
                    }
                } else {  // tail tile: masked store
                    const __m256i idxlo = _mm256_setr_epi32(0, 1, 2, 3, 4, 5, 6, 7);
                    const __m256i idxhi = _mm256_setr_epi32(8, 9, 10, 11, 12, 13, 14, 15);
                    const __m256i vv = _mm256_set1_epi32(valid);
                    const __m256i vlo = _mm256_cmpgt_epi32(vv, idxlo);
                    const __m256i vhi = _mm256_cmpgt_epi32(vv, idxhi);
                    for (int r = 0; r < mr; r++) {
                        _mm256_maskstore_ps(c + (int64_t)r * ldc, vlo, acc[r][0]);
                        _mm256_maskstore_ps(c + (int64_t)r * ldc + 8, vhi, acc[r][1]);
                    }
                }
            }
        }
    }
}
}
static void sgemm_nt(float* C, const float* A, const float* B, int M, int N, int K,
                     float beta = 0.f) {  // C(M,N) = A(M,K) B(K,N), B stored (N,K)
    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, M, N, K, 1.f, A, K, B, K, beta, C, N);
}

static void sgemm_nn(float* C, const float* A, const float* B, int M, int N, int K,
                     float beta = 0.f) {  // C(M,N) = A(M,K) B(K,N), both row-major
    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, M, N, K, 1.f, A, K, B, N, beta, C, N);
}

// C(M,N) = A(M,K) B(N,K)^T — B row-major (N,K), so the kernel streams its
// rows and writes C row-major. Used where the output must land in (M, N)
// layout directly (no follow-up transpose).
static void sgemm_nn_t(float* C, const float* A, const float* B, int M, int N, int K) {
    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, M, N, K, 1.f, A, K, B, K, 0.f, C, N);
}

// gate-scatter variant: each 16-column tile lands directly in its gate plane
// (zg[g], row stride H) instead of an interleaved (M, N) row-major C. Used by
// the LSTM projection (N = 4H -> 4 planes) and recurrence (N = 4H -> 4 planes)
// so neither pays the interleaved split afterwards. Requires H % 16 == 0.
// When bih/bhh are non-null their sum (bih[g*H+j] + bhh[g*H+j]) is added to
// every output element of gate g — the LSTM input projection folds both bias
// vectors into the store so the caller skips a second pass over the planes.
static void gemm_nt_packed_gates(const float* A, int lda, const float* tiles, float* const* zg,
                                 int H, int M, int N, int K, bool zero,
                                 const float* bih = nullptr, const float* bhh = nullptr) {
    const int n16all = (N + 15) / 16;
    if (H % 16 != 0) {
        // generic path (tiny H, unit-test only): a 16-wide tile spans gates
        for (int t = 0; t < n16all; t++) {
            const float* tile = tiles + (int64_t)t * K * 16;
            for (int m = 0; m < M; m++) {
                const float* a = A + (int64_t)m * lda;
                for (int j = 0; j < 16; j++) {
                    int col = t * 16 + j;
                    if (col >= N) break;
                    int g = col / H, off = col % H;
                    float s = (bih ? bih[g * H + off] + bhh[g * H + off] : 0.f);
                    for (int k = 0; k < K; k++) s += a[k] * tile[(int64_t)k * 16 + j];
                    float* d = zg[g] + (int64_t)m * H + off;
                    *d = zero ? s : *d + s;
                }
            }
        }
        return;
    }
    // panel structure like the flat driver: 8 tiles (=128 cols) per pass; for
    // the model's H in {128, 256} a panel lands inside ONE gate plane with
    // contiguous offsets, so the 8 tile destinations are one row block.
    for (int t0 = 0; t0 < n16all; t0 += 8) {
        const int nb = std::min(8, n16all - t0);
        const int g = (t0 * 16) / H;
        const int off0 = (t0 * 16) % H;
        const float* panel = tiles + (int64_t)t0 * K * 16;
        float* gbase = zg[g] + off0;
        for (int m0 = 0; m0 < M; m0 += 4) {
            const int mr = std::min(4, M - m0);
            const float* a0 = A + (int64_t)m0 * lda;
            for (int bi = 0; bi < nb; bi++) {
                const float* tile = panel + (int64_t)bi * K * 16;
                float* cb = gbase + (int64_t)m0 * H + bi * 16;
                __m256 acc[4][2];
                if (zero) {
                    for (int r = 0; r < 4; r++) acc[r][0] = acc[r][1] = _mm256_setzero_ps();
                } else {
                    // only touch the mr rows actually present — reading all 4
                    // overruns the plane when M % 4 != 0 (e.g. batch = F = 57)
                    for (int r = 0; r < mr; r++) {
                        acc[r][0] = _mm256_loadu_ps(cb + (int64_t)r * H);
                        acc[r][1] = _mm256_loadu_ps(cb + (int64_t)r * H + 8);
                    }
                    for (int r = mr; r < 4; r++) acc[r][0] = acc[r][1] = _mm256_setzero_ps();
                }
                if (mr == 4) {
                    // branch-free fast path matching gemm_nt_packed_t: A
                    // broadcasts unrolled 4x and k unrolled 2x
                    int k = 0;
                    for (; k + 2 <= K; k += 2) {
                        const float* bk = tile + (int64_t)k * 16;
                        const float* bk1 = tile + (int64_t)(k + 1) * 16;
                        __m256 b0 = _mm256_loadu_ps(bk), b1 = _mm256_loadu_ps(bk + 8);
                        __m256 c0 = _mm256_loadu_ps(bk1), c1 = _mm256_loadu_ps(bk1 + 8);
                        __m256 av0 = _mm256_broadcast_ss(a0 + k);
                        __m256 av1 = _mm256_broadcast_ss(a0 + lda + k);
                        __m256 av2 = _mm256_broadcast_ss(a0 + 2 * lda + k);
                        __m256 av3 = _mm256_broadcast_ss(a0 + 3 * lda + k);
                        __m256 bv0 = _mm256_broadcast_ss(a0 + k + 1);
                        __m256 bv1 = _mm256_broadcast_ss(a0 + lda + k + 1);
                        __m256 bv2 = _mm256_broadcast_ss(a0 + 2 * lda + k + 1);
                        __m256 bv3 = _mm256_broadcast_ss(a0 + 3 * lda + k + 1);
                        acc[0][0] = _mm256_fmadd_ps(av0, b0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(av0, b1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(av1, b0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(av1, b1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(av2, b0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(av2, b1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(av3, b0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(av3, b1, acc[3][1]);
                        acc[0][0] = _mm256_fmadd_ps(bv0, c0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(bv0, c1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(bv1, c0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(bv1, c1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(bv2, c0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(bv2, c1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(bv3, c0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(bv3, c1, acc[3][1]);
                    }
                    for (; k < K; k++) {
                        const float* bk = tile + (int64_t)k * 16;
                        __m256 b0 = _mm256_loadu_ps(bk), b1 = _mm256_loadu_ps(bk + 8);
                        __m256 av0 = _mm256_broadcast_ss(a0 + k);
                        __m256 av1 = _mm256_broadcast_ss(a0 + lda + k);
                        __m256 av2 = _mm256_broadcast_ss(a0 + 2 * lda + k);
                        __m256 av3 = _mm256_broadcast_ss(a0 + 3 * lda + k);
                        acc[0][0] = _mm256_fmadd_ps(av0, b0, acc[0][0]);
                        acc[0][1] = _mm256_fmadd_ps(av0, b1, acc[0][1]);
                        acc[1][0] = _mm256_fmadd_ps(av1, b0, acc[1][0]);
                        acc[1][1] = _mm256_fmadd_ps(av1, b1, acc[1][1]);
                        acc[2][0] = _mm256_fmadd_ps(av2, b0, acc[2][0]);
                        acc[2][1] = _mm256_fmadd_ps(av2, b1, acc[2][1]);
                        acc[3][0] = _mm256_fmadd_ps(av3, b0, acc[3][0]);
                        acc[3][1] = _mm256_fmadd_ps(av3, b1, acc[3][1]);
                    }
                } else {
                    for (int k = 0; k < K; k++) {
                        const float* bk = tile + (int64_t)k * 16;
                        __m256 b0 = _mm256_loadu_ps(bk), b1 = _mm256_loadu_ps(bk + 8);
                        for (int r = 0; r < mr; r++) {
                            __m256 av = _mm256_broadcast_ss(a0 + (int64_t)r * lda + k);
                            acc[r][0] = _mm256_fmadd_ps(av, b0, acc[r][0]);
                            acc[r][1] = _mm256_fmadd_ps(av, b1, acc[r][1]);
                        }
                    }
                }
                if (bih) {  // fold bih+bhh of this gate column block into the accumulators
                    const int cbase = g * H + off0 + bi * 16;
                    __m256 bb0 = _mm256_setzero_ps(), bb1 = _mm256_setzero_ps();
                    if (zero) {
                        bb0 = _mm256_loadu_ps(bih + cbase);
                        bb1 = _mm256_loadu_ps(bih + cbase + 8);
                        bb0 = _mm256_add_ps(bb0, _mm256_loadu_ps(bhh + cbase));
                        bb1 = _mm256_add_ps(bb1, _mm256_loadu_ps(bhh + cbase + 8));
                    }
                    for (int r = 0; r < mr; r++) {
                        acc[r][0] = _mm256_add_ps(acc[r][0], bb0);
                        acc[r][1] = _mm256_add_ps(acc[r][1], bb1);
                    }
                }
                for (int r = 0; r < mr; r++) {
                    _mm256_storeu_ps(cb + (int64_t)r * H, acc[r][0]);
                    _mm256_storeu_ps(cb + (int64_t)r * H + 8, acc[r][1]);
                }
            }
        }
    }
}

static void gemm_nt_packed(const float* A, int lda, const PackedB& Bp, float* C, int ldc, int M,
                           int N, int K, bool zero) {
    gemm_nt_packed_t(A, lda, Bp.t.data(), C, ldc, M, N, K, zero);
}

static void sigmoid_(float* y, int64_t n) {
    // sigmoid(x) = 0.5*(1 + tanh(x/2)) — all vDSP/vv calls, no scalar loops.
    // The old exp + 1/(1+q) form had two scalar passes and was ~2x slower.
    const float half = 0.5f;
    vDSP_vsmul(y, 1, &half, y, 1, (vDSP_Length)n);
    int m = (int)n;
    vvtanhf(y, y, &m);
    vDSP_vsmsa(y, 1, &half, &half, y, 1, (vDSP_Length)n);
}

static void tanh_(float* y, int64_t n) {
    for (int64_t i = 0; i < n;) {
        int m = (int)std::min<int64_t>(1 << 30, n - i);
        vvtanhf(y + i, y + i, &m);
        i += m;
    }
}

// tc = tanh(x), separate in/out
static void tanh_(float* tc, const float* x, int64_t n) {
    for (int64_t i = 0; i < n;) {
        int m = (int)std::min<int64_t>(1 << 30, n - i);
        vvtanhf(tc + i, x + i, &m);
        i += m;
    }
}

// gelu(x) = 0.5 x (1 + erf(x/sqrt(2))); erf via Abramowitz-Stegun 7.1.26
// (|eps| <= 1.5e-7)
static void gelu_(float* y, int64_t n) {
    const int64_t B = 1024;
    float a[B], e[B];
    for (int64_t i = 0; i < n; i += B) {
        int m = (int)std::min<int64_t>(B, n - i);
        float* p = y + i;
        for (int j = 0; j < m; j++) {
            a[j] = fabsf(p[j]) * 0.70710678f;
            e[j] = -a[j] * a[j];
        }
        vvexpf(e, e, &m);
        for (int j = 0; j < m; j++) {
            float t = 1.f / (1.f + 0.3275911f * a[j]);
            float poly = t * (0.254829592f +
                              t * (-0.284496736f +
                                   t * (1.421413741f + t * (-1.453152027f + t * 1.061405429f))));
            float erf = 1.f - poly * e[j];
            float x = p[j];
            p[j] = 0.5f * x * (1.f + (x < 0 ? -erf : erf));
        }
    }
}

// swish(x) = x * sigmoid(x)
static void swish_(float* y, int64_t n) {
    const int64_t B = 1024;
    float e[B];
    for (int64_t i = 0; i < n; i += B) {
        int m = (int)std::min<int64_t>(B, n - i);
        float* p = y + i;
        for (int j = 0; j < m; j++) e[j] = -p[j];
        vvexpf(e, e, &m);
        for (int j = 0; j < m; j++) p[j] = p[j] / (1.f + e[j]);
    }
}

// GroupNorm(num_groups=1), per-channel affine (torch semantics, double
// accumulation like ATen CPU). batch_lead = number of leading batch dims.
static void groupnorm_(Arr& x, const float* gamma, const float* beta, int C, int batch_lead) {
    PROF_SCOPE("gn");
    int64_t lead = 1;
    for (int d = 0; d < batch_lead; d++) lead *= x.shape[d];
    int64_t per = x.size() / lead;
    int64_t per_c = per / C;

    auto row_stats = [&](const float* p, double* mean_o, double* var_o) {
        double s0 = 0, s1 = 0, s2 = 0, s3 = 0, q0 = 0, q1 = 0, q2 = 0, q3 = 0;
        int64_t i = 0;
        for (; i + 4 <= per; i += 4) {
            s0 += p[i];    s1 += p[i + 1]; s2 += p[i + 2]; s3 += p[i + 3];
            double a0 = p[i], a1 = p[i + 1], a2 = p[i + 2], a3 = p[i + 3];
            q0 += a0 * a0; q1 += a1 * a1;  q2 += a2 * a2;  q3 += a3 * a3;
        }
        for (; i < per; i++) { double a = p[i]; s0 += a; q0 += a * a; }
        double sum = (s0 + s1) + (s2 + s3), sq = (q0 + q1) + (q2 + q3);
        double mean = sum / per;
        *mean_o = mean;
        *var_o = sq / per - mean * mean;
    };
    auto affine_row = [&](float* xb, double mean, double var) {
        float inv = (float)(1.0 / sqrt(var + 1e-5));
        for (int c = 0; c < C; c++) {
            float a = inv * gamma[c], b = beta[c] - (float)mean * inv * gamma[c];
            float* q = xb + (int64_t)c * per_c;
            for (int64_t i = 0; i < per_c; i++) q[i] = q[i] * a + b;
        }
    };

    if (lead >= 8) {
        parfor((int)lead, [&](int rb, int re) {
            for (int64_t m = rb; m < re; m++) {
                double mean, var;
                row_stats(x.v.data() + m * per, &mean, &var);
                affine_row(x.v.data() + m * per, mean, var);
            }
        });
    } else if (per >= (1 << 17)) {
        // single big row: parallel partial reductions then parallel affine
        int nch = std::min(Pool::nworker(), (int)((per + (1 << 16) - 1) >> 16));
        if (tpool_depth || nch < 2) nch = 1;
        int64_t clen = (per + nch - 1) / nch;
        std::vector<double> ps(nch, 0.0), pq(nch, 0.0);
        parfor(nch, [&](int rb, int re) {
            for (int id = rb; id < re; id++) {
                int64_t b = (int64_t)id * clen, e = std::min(per, b + clen);
                double s = 0, q = 0;
                const float* p = x.v.data();
                for (int64_t i = b; i < e; i++) { double a = p[i]; s += a; q += a * a; }
                ps[id] = s;
                pq[id] = q;
            }
        });
        double sum = 0, sq = 0;
        for (int i = 0; i < nch; i++) { sum += ps[i]; sq += pq[i]; }
        double mean = sum / per;
        double var = sq / per - mean * mean;
        float inv = (float)(1.0 / sqrt(var + 1e-5));
        parfor(C, [&](int cb, int ce) {
            for (int c = cb; c < ce; c++) {
                float a = inv * gamma[c], b = beta[c] - (float)mean * inv * gamma[c];
                float* q = x.v.data() + (int64_t)c * per_c;
                for (int64_t i = 0; i < per_c; i++) q[i] = q[i] * a + b;
            }
        });
    } else {
        for (int64_t m = 0; m < lead; m++) {
            double mean, var;
            row_stats(x.v.data() + m * per, &mean, &var);
            affine_row(x.v.data() + m * per, mean, var);
        }
    }
}

// standard conv1d, k odd with symmetric pad, on rows (M, C, L)
static Arr conv1d(const Arr& x, const float* w, const float* b, int Co, int Ci, int k, int pad) {
    PROF_SCOPE("conv1d");
    const int M = x.shape[0], C = x.shape[1], L = x.shape[2];
    const int Lo = L - k + 1 + 2 * pad;
    // one GEMM for every m: col (Ci*k, M*Lo), C (Co, M*Lo), then a per-row
    // scatter that also adds the bias (replaces M separate small GEMMs)
    float* col = tls_scratch((int64_t)Ci * k * M * Lo, 0);
    parfor(Ci * k, [&](int pb, int pe) {
        for (int pid = pb; pid < pe; pid++) {
            int ci = pid / k, kk = pid % k;
            float* dst = col + (int64_t)pid * M * Lo;
            for (int m = 0; m < M; m++) {
                float* dm = dst + (int64_t)m * Lo;
                int o = kk - pad;
                int lo = (o < 0) ? -o : 0, hi = (o > 0) ? L - o : L;
                if (lo > 0) memset(dm, 0, (size_t)lo * 4);
                if (lo < hi)
                    memcpy(dm + lo, x.v.data() + ((int64_t)m * C + ci) * L + lo + o,
                           (size_t)(hi - lo) * 4);
                if (hi < Lo) memset(dm + hi, 0, (size_t)(Lo - hi) * 4);
            }
        }
    });
    Arr y;
    y.shape = {M, Co, Lo};
    y.v.assign((int64_t)M * Co * Lo, 0.f);
    {
        float* cbuf = tls_scratch((int64_t)Co * M * Lo, 3);
        sgemm_nn(cbuf, w, col, Co, M * Lo, Ci * k);
        parfor(M, [&](int mb, int me) {
            for (int m = mb; m < me; m++)
                for (int co = 0; co < Co; co++) {
                    const float* sp = cbuf + ((int64_t)co * M + m) * Lo;
                    float* dp2 = y.v.data() + ((int64_t)(m * Co + co)) * Lo;
                    if (b)
                        for (int t = 0; t < Lo; t++) dp2[t] = sp[t] + b[co];
                    else
                        memcpy(dp2, sp, (size_t)Lo * 4);
                }
        });
    }
    return y;
}

// depthwise conv1d (groups=C), symmetric pad
static Arr conv1d_dw(const Arr& x, const float* w, const float* b, int C, int k, int pad) {
    PROF_SCOPE("conv1d_dw");
    const int M = x.shape[0], L = x.shape[2];
    const int Lo = L - k + 1 + 2 * pad;
    Arr y;
    y.shape = {M, C, Lo};
    y.v.assign((int64_t)M * C * Lo, 0.f);
    float* yv = y.v.data();
    parfor(M, [&](int mb, int me) {
        std::vector<float> xp((size_t)Lo + k - 1);  // vDSP_conv reads N + L - 1 inputs
        for (int m = mb; m < me; m++)
            for (int c = 0; c < C; c++) {
                const float* xs = x.v.data() + ((int64_t)m * C + c) * L;
                memset(xp.data(), 0, xp.size() * 4);
                memcpy(xp.data() + pad, xs, (size_t)L * 4);
                float* ys = yv + ((int64_t)m * C + c) * Lo;
                vDSP_conv(xp.data(), 1, w + (int64_t)c * k, 1, ys, 1, Lo, k);
            }
    });
    if (b)
        parfor(M, [&](int mb, int me) {
            for (int m = mb; m < me; m++)
                for (int c = 0; c < C; c++) {
                    float* ys = yv + ((int64_t)m * C + c) * Lo;
                    for (int t = 0; t < Lo; t++) ys[t] += b[c];
                }
        });
    return y;
}

// conv over the F axis of (C, F, T), reading band rows [f0, f0+Fb):
// kernel (Co, Ci, k, 1), stride (s, 1), total pad `pad` applied as
// pad_left = pad/2, pad_right = pad - pad/2
static Arr conv_freq(const Arr& x, int f0, int Fb, const float* w, const float* b, int Co, int Ci,
                     int k, int s, int pad) {
    PROF_SCOPE("conv_freq");
    const int F = x.shape[1], T = x.shape[2];
    const int pad_l = pad / 2;
    const int Fo = (Fb + pad - k) / s + 1;
    const int64_t cols = (int64_t)Fo * T;
    float* col = tls_scratch((int64_t)Ci * k * cols, 0);
    const int npl = Ci * k;
    parfor(npl, [&](int pb, int pe) {
        for (int pid = pb; pid < pe; pid++) {
            int ci = pid / k, kk = pid % k;
            float* dst = col + (int64_t)pid * cols;
            const float* xc = x.v.data() + (int64_t)ci * F * T;
            for (int fo = 0; fo < Fo; fo++) {
                int fs = fo * s + kk - pad_l;
                if (fs >= 0 && fs < Fb)
                    memcpy(dst + (int64_t)fo * T, xc + (int64_t)(f0 + fs) * T, (size_t)T * 4);
                else
                    memset(dst + (int64_t)fo * T, 0, (size_t)T * 4);
            }
        }
    });
    Arr y;
    y.shape = {Co, Fo, T};
    y.v.assign((int64_t)Co * Fo * T, 0.f);
    sgemm_nn(y.v.data(), w, col, Co, (int)cols, Ci * k);
    if (b)
        parfor(Co, [&](int cb, int ce) {
            for (int co = cb; co < ce; co++) {
                float* q = y.v.data() + (int64_t)co * cols;
                for (int64_t i = 0; i < cols; i++) q[i] += b[co];
            }
        });
    return y;
}

// 3x3 conv with pad 1 over (C, F, T). im2col is row-blocked memcpy (each
// (ci, df, dt) tap plane is F shifted row copies) into a reused buffer; a
// trailing all-ones row lets the GEMM absorb the bias (w_ext is packed at
// model load as (Co, Ci*9+1) with the bias in the last column).
static Arr conv3x3_unused_packed(const Arr& x, const float* c3w, int Co, int Ci) {
    PROF_SCOPE("conv3x3");
    const int F = x.shape[1], T = x.shape[2];
    const int64_t cols = (int64_t)F * T;
    const int64_t K = (int64_t)Ci * 9 + 1;
    // ncnn/MLAS-style: gather im2col straight into 16-column tiles [n16][k][16]
    // (zero-padded), then drive the packed kernel with A = the small static
    // weight matrix (M = Co rows), giving a channel-major (Co, cols) output.
    const int T2 = T + 2;
    const int64_t n16 = (cols + 15) / 16;
    float* tiles = tls_scratch(n16 * K * 16, 0);
    float* xp = tls_scratch((int64_t)Ci * (F + 2) * T2, 3);
    {
        parfor(Ci, [&](int cb, int ce) {
            for (int ci = cb; ci < ce; ci++) {
                float* dst = xp + (int64_t)ci * (F + 2) * T2;
                memset(dst, 0, (size_t)(F + 2) * T2 * 4);
                for (int f = 0; f < F; f++)
                    memcpy(dst + (int64_t)(f + 1) * T2 + 1,
                           x.v.data() + ((int64_t)ci * F + f) * T, (size_t)T * 4);
            }
        });
        // gather per tap into tile rows; a 16-wide tile may straddle two F
        // rows (T % 16 != 0), so split the copy at the row boundary
        parfor((int)n16, [&](int rb, int re) {
            for (int b = rb; b < re; b++) {
                const int c0 = b * 16;
                const int n = (int)std::min<int64_t>(16, cols - c0);
                const int fo = c0 / T, t0 = c0 % T;
                const int n1 = std::min(n, T - t0);
                for (int ci = 0; ci < Ci; ci++) {
                    const float* row0 = xp + (int64_t)ci * (F + 2) * T2 + (int64_t)fo * T2;  // + df*T2 below gives padded row fo+df
                    const float* row1 = row0 + T2;
                    for (int df = 0; df < 3; df++) {
                        for (int dt = 0; dt < 3; dt++) {
                            float* dst = tiles + (int64_t)b * K * 16 +
                                         ((int64_t)ci * 9 + df * 3 + dt) * 16;
                            memset(dst, 0, 16 * 4);
                            memcpy(dst, row0 + (int64_t)df * T2 + t0 + dt, (size_t)n1 * 4);
                            if (n > n1)
                                memcpy(dst + n1, row1 + (int64_t)df * T2 + dt, (size_t)(n - n1) * 4);
                        }
                    }
                }
            }
        });
        // ones row for the bias (k = Ci*9)
        parfor((int)n16, [&](int rb, int re) {
            for (int b = rb; b < re; b++) {
                float* dst = tiles + (int64_t)b * K * 16 + (int64_t)Ci * 9 * 16;
                for (int j = 0; j < 16; j++) dst[j] = 1.f;
            }
        });
    }
    Arr y;
    y.shape = {Co, F, T};
    y.v.assign((int64_t)Co * cols, 0.f);
    {
        const int nw = Pool::nworker();
        const int per = 4 * std::max(1, (Co + 4 * nw - 1) / (4 * std::max(1, nw)));
        int nb = (Co + per - 1) / per;
        if (tpool_depth || nb <= 1) nb = 1;
        parfor(nb, [&](int b0, int e0) {
            for (int id = b0; id < e0; id++) {
                int r0 = id * per, r1 = std::min(Co, r0 + per);
                if (r1 > r0)
                    gemm_nt_packed_t(c3w + (int64_t)r0 * K, (int)K, tiles,
                                     y.v.data() + (int64_t)r0 * cols, (int)cols, r1 - r0,
                                     (int)cols, (int)K, true);
            }
        });
    }
    return y;
}
static Arr conv3x3(const Arr& x, const float* c3w, int Co, int Ci) {
    PROF_SCOPE("conv3x3");
    const int F = x.shape[1], T = x.shape[2];
    const int64_t cols = (int64_t)F * T;
    const int64_t K = (int64_t)Ci * 9 + 1;
    float* col = tls_scratch((int64_t)Ci * 9 * cols + cols, 0);
#ifdef SCRATCH_PROF
    double _t0 = prof_now();
#endif
    const int npl = Ci * 9;
    parfor(npl, [&](int pb, int pe) {
        for (int pid = pb; pid < pe; pid++) {
            int ci = pid / 9, df = (pid % 9) / 3, dt = pid % 3;
            const float* xc = x.v.data() + (int64_t)ci * F * T;
            float* dst = col + (int64_t)pid * cols;
            for (int f = 0; f < F; f++) {
                int ff = f + df - 1;
                float* d = dst + (int64_t)f * T;
                if (ff < 0 || ff >= F) { memset(d, 0, (size_t)T * 4); continue; }
                const float* sc = xc + (int64_t)ff * T;
                if (dt == 1) memcpy(d, sc, (size_t)T * 4);
                else if (dt == 0) { d[0] = 0.f; memcpy(d + 1, sc, (size_t)(T - 1) * 4); }
                else { memcpy(d, sc + 1, (size_t)(T - 1) * 4); d[T - 1] = 0.f; }
            }
        }
    });
    {
        float* ones_pl = col + (int64_t)npl * cols;
        for (int64_t i = 0; i < cols; i++) ones_pl[i] = 1.f;
    }
#ifdef SCRATCH_PROF
    Prof::get().add("conv3x3.gather", prof_now() - _t0);
    Prof::get().bump("conv3x3.gather");
    _t0 = prof_now();
#endif
    Arr y;
    y.shape = {Co, F, T};
    y.v.resize((int64_t)Co * cols);  // sgemm_nn writes the whole buffer
    // B (im2col) is 30-90 MB here; packing it for the NT kernel costs more than
    // it saves, and a streaming NN kernel is TLB-bound on the k stride. cblas's
    // own blocking is the right tool for this (tiny M, huge N) shape.
    sgemm_nn(y.v.data(), c3w, col, Co, (int)cols, (int)K);
    return y;
}

// dst (R, S) = src^T where src is (S, R) row-major; tiled + parallel
static void transpose_tiled(const float* src, float* dst, int64_t R, int64_t S) {
    const int64_t RB = 64, SB = 32;
    const int nrb = (int)((R + RB - 1) / RB), nsb = (int)((S + SB - 1) / SB);
    parfor(nrb * nsb, [&](int rb, int re) {
        for (int id = rb; id < re; id++) {
            int64_t r0 = (int64_t)(id / nsb) * RB, s0 = (int64_t)(id % nsb) * SB;
            int64_t r1 = std::min(R, r0 + RB), s1 = std::min(S, s0 + SB);
            for (int64_t s = s0; s < s1; s++)
                for (int64_t r = r0; r < r1; r++)
                    dst[r * S + s] = src[s * R + r];
        }
    });
}

// C (Mb, N) = A (Mb, K) @ B^T where Bt (K, N) is the pre-transposed weight
// (row k contiguous). Single-threaded AVX2 FMA kernel, two-level blocked:
// 256-row A chunks stay in L2, the 32-wide Bt panel stays in L1 across the
// chunk, and 4-row register blocking feeds 16 FMAs per 4 loads.
static void small_gemm_nt(const float* A, const float* Bt, float* C, int Mb, int N, int K) {
    for (int mc = 0; mc < Mb; mc += 256) {
        int me = std::min(Mb, mc + 256);
        for (int n0 = 0; n0 < N; n0 += 32) {
            for (int m0 = mc; m0 < me; m0 += 4) {
                const int mr = std::min(4, me - m0);
                __m256 acc[4][4];
                for (int r = 0; r < 4; r++)
                    for (int j = 0; j < 4; j++) acc[r][j] = _mm256_setzero_ps();
                for (int k = 0; k < K; k++) {
                    const float* bk = Bt + (int64_t)k * N + n0;
                    __m256 b0 = _mm256_loadu_ps(bk), b1 = _mm256_loadu_ps(bk + 8);
                    __m256 b2 = _mm256_loadu_ps(bk + 16), b3 = _mm256_loadu_ps(bk + 24);
                    for (int r = 0; r < mr; r++) {
                        __m256 av = _mm256_broadcast_ss(A + (int64_t)(m0 + r) * K + k);
                        acc[r][0] = _mm256_fmadd_ps(av, b0, acc[r][0]);
                        acc[r][1] = _mm256_fmadd_ps(av, b1, acc[r][1]);
                        acc[r][2] = _mm256_fmadd_ps(av, b2, acc[r][2]);
                        acc[r][3] = _mm256_fmadd_ps(av, b3, acc[r][3]);
                    }
                }
                for (int r = 0; r < mr; r++)
                    for (int j = 0; j < 4; j++)
                        _mm256_storeu_ps(C + (int64_t)(m0 + r) * N + n0 + 8 * j, acc[r][j]);
            }
        }
    }
}

// BiLSTM over rows (S*M, In); row stride `lda`. The input projection runs
// PER TIME STEP — one (M, In)@(In, 4H) packed GEMM per direction, written
// straight into the 4 gate planes with ih+hh bias folded into the store —
// instead of a single (S*M, 8H) GEMM up front. The one-shot variant needed
// an SM*8H scratch (30 MB at T=128) that the recurrence then streamed back
// step by step; per-step projection keeps the live set at 4*M*H floats and
// lets the recurrent GEMM accumulate into the same planes (zero=false).
// h is zero on the first step of each direction, so that recurrent GEMM is
// skipped. Recurrence is 2*SL batch slices in one parfor (>=48 rows/slice).
// out rows (s*M + m) hold interleaved [fwd | bwd]. torch gate order i,f,g,o.
// (A fused [x|h] @ [Wx;Wh] variant was tried and measured 4% slower: the
// per-step A copy costs more than the second GEMM call.)
static void bilstm2(const float* xp, int64_t lda, const PackedB& wcat, const PackedB& whh_f,
                    const PackedB& whh_b, const float* bih_f, const float* bhh_f,
                    const float* bih_b, const float* bhh_b, int S, int M, int In, int H,
                    float* out) {
    const int H4 = 4 * H;
    const float* wih_t[2] = {wcat.t.data(), wcat.t.data() + (int64_t)H4 * In};
    const int SL = std::max(1, std::min(M / 48, Pool::nworker()));  // >=48 rows/slice
    struct DirP {
        bool back;
        const PackedB* whh;
        const float* bih;
        const float* bhh;
        const float* wit;
    };
    const DirP dp[2] = {{false, &whh_f, bih_f, bhh_f, wih_t[0]},
                        {true, &whh_b, bih_b, bhh_b, wih_t[1]}};
    const int ntask = 2 * SL;
    parfor(ntask, [&](int tb, int te) {
        for (int id = tb; id < te; id++) {
            int d = id / SL, sl = id % SL;
            int m0 = (int)((int64_t)M * sl / SL), m1 = (int)((int64_t)M * (sl + 1) / SL);
            const int Mb = m1 - m0;
            if (Mb <= 0) continue;
            const int MHb = Mb * H;
            const DirP& D = dp[d];
            std::vector<float> h(MHb, 0.f), c(MHb, 0.f), ct(MHb), tc(MHb);
            std::vector<float> z((int64_t)4 * MHb);
            float* zg0 = z.data(), *zg1 = zg0 + MHb, *zg2 = zg1 + MHb, *zg3 = zg2 + MHb;
#ifdef SCRATCH_PROF
            double _acc_proj = 0, _acc_rec = 0, _acc_act = 0;
#endif
            for (int step = 0; step < S; step++) {
                int t = D.back ? (S - 1 - step) : step;
                float* zgs[4] = {zg0, zg1, zg2, zg3};
#ifdef SCRATCH_PROF
                double _ta = prof_now();
#endif
                // projected input + bias (bias folded into the gate-scatter store)
                gemm_nt_packed_gates(xp + (int64_t)(t * M + m0) * lda, lda, D.wit, zgs, H, Mb,
                                     H4, In, true, D.bih, D.bhh);
#ifdef SCRATCH_PROF
                double _tb = prof_now();
                _acc_proj += _tb - _ta;
#endif
                if (step > 0)  // h == 0 at step 0: z already holds x@W + bias
                    gemm_nt_packed_gates(h.data(), H, D.whh->t.data(), zgs, H, Mb, H4, H, false);
#ifdef SCRATCH_PROF
                double _tc = prof_now();
                _acc_rec += _tc - _tb;
#endif
                sigmoid_(zg0, MHb);
                sigmoid_(zg1, MHb);
                tanh_(zg2, MHb);
                sigmoid_(zg3, MHb);
                vDSP_vmul(zg0, 1, zg2, 1, tc.data(), 1, MHb);
                vDSP_vma(zg1, 1, c.data(), 1, tc.data(), 1, ct.data(), 1, MHb);
                c.swap(ct);
                tanh_(tc.data(), c.data(), MHb);
                vDSP_vmul(zg3, 1, tc.data(), 1, h.data(), 1, MHb);
                for (int m = 0; m < Mb; m++)
                    memcpy(out + ((int64_t)t * M + m0 + m) * 2 * H + (D.back ? H : 0),
                           h.data() + (int64_t)m * H, (size_t)H * 4);
#ifdef SCRATCH_PROF
                _acc_act += prof_now() - _tc;
#endif
            }
#ifdef SCRATCH_PROF
            Prof::get().add("lstm.proj", _acc_proj);
            Prof::get().bump("lstm.proj");
            Prof::get().add("lstm.recurrence", _acc_rec);
            Prof::get().bump("lstm.recurrence");
            Prof::get().add("lstm.act", _acc_act);
            Prof::get().bump("lstm.act");
#endif
        }
    });
}

// linear over last dim: (rows, In) @ w^T + b
static void linear_(Arr& x, const float* w, const float* b, int In, int Out) {
    PROF_SCOPE("linear");
    int64_t rows = x.size() / In;
    std::vector<float> y(rows * Out);
    sgemm_nt(y.data(), x.v.data(), w, (int)rows, Out, In);
    if (b)
        parfor((int)rows, [&](int rb, int re) {
            for (int64_t r = rb; r < re; r++)
                for (int o = 0; o < Out; o++) y[r * Out + o] += b[o];
        });
    x.v = std::move(y);
    x.shape = {(int)rows, Out};
}

// ------------------------------------------------------------------ model --

static void write_arr(const char* path, const Arr& a);

struct Model {
    Weights W;
    int dims[4] = {4, 32, 64, 128};
    std::vector<float> su_w[3][3];  // [decoder idx][band] pre-packed weights
    std::vector<float> c3_gc[3];    // globalconv (Co, Ci*9+1) with bias column
    std::vector<float> c3_fc[3];    // fusion conv, weight-folded (2C, C*9+1):
                                    // cat feeds [v | v], so the two channel
                                    // halves of the kernel sum into one
    struct LstmPack {
        PackedB wcat, whh_f, whh_b;
    };
    LstmPack lstm_p[6][2];  // [dp module][0=freq, 1=time]
    PackedB fc_p[6][2];     // DFT matrices [module][re|im]
    PackedB lin0_p[6];      // freq-path linear weights
    PackedB lin1_p[6];      // time-path linear weights
    PackedB c3_gc_p[3], c3_fc_p[3];  // packed versions of the conv3x3 kernels
    std::vector<int> band_split(int Fr) const {  // ceil ratios like SDlayer
        int lo = (int)ceil(Fr * 0.175);
        int lo_hi = (int)ceil(Fr * (0.175 + 0.392));
        return {0, lo, lo_hi, Fr};
    }

    // pack conv3x3 weights (Co, Ci, 3, 3) + bias into (Co, Ci*9+1)
    std::vector<float> pack_c3(const std::string& wpfx, int Co, int Ci) {
        std::vector<float> we((int64_t)Co * (Ci * 9 + 1));
        const float* w = W[wpfx + ".weight"];
        const float* b = W[wpfx + ".bias"];
        for (int co = 0; co < Co; co++)
            for (int k = 0; k < Ci * 9; k++)
                we[(int64_t)co * (Ci * 9 + 1) + k] = w[(int64_t)co * Ci * 9 + k];
        for (int co = 0; co < Co; co++) we[(int64_t)co * (Ci * 9 + 1) + Ci * 9] = b[co];
        return we;
    }

    explicit Model(const std::string& wdir) : W(wdir) {
        static const int strides[3] = {1, 4, 16}, kernels[3] = {3, 4, 16};
        for (int i = 0; i < 3; i++) {
            char gp[96];
            snprintf(gp, sizeof gp, "encoder.%d.globalconv", i);
            c3_gc[i] = pack_c3(gp, dims[i + 1], dims[i + 1]);
        }
        for (int i = 0; i < 3; i++) {  // fusion: fold the duplicated halves
            int C = (i == 0) ? dims[3] : dims[3 - i];
            int Co = 2 * C;
            char fp[96];
            snprintf(fp, sizeof fp, "decoder.%d.0.conv", i);
            const float* w = W[std::string(fp) + ".weight"];  // (2C, 2C, 3, 3)
            const float* b = W[std::string(fp) + ".bias"];
            c3_fc[i].resize((int64_t)Co * (C * 9 + 1));
            for (int co = 0; co < Co; co++) {
                float* dst = c3_fc[i].data() + (int64_t)co * (C * 9 + 1);
                for (int k = 0; k < C * 9; k++)
                    dst[k] = w[(int64_t)co * Co * 9 + k] + w[(int64_t)co * Co * 9 + (int64_t)C * 9 + k];
                dst[C * 9] = b[co];
            }
        }
        for (int i = 0; i < 3; i++) {
            c3_gc_p[i] = pack_b(c3_gc[i].data(), dims[i + 1], dims[i + 1] * 9 + 1);
            int C = (i == 0) ? dims[3] : dims[3 - i];
            c3_fc_p[i] = pack_b(c3_fc[i].data(), 2 * C, C * 9 + 1);
        }
        for (int i = 0; i < 6; i++) {  // DFT matrices + time-path linear
            char nm[112];
            for (int d = 0; d < 2; d++) {
                snprintf(nm, sizeof nm, "separation_net.feature_conversion.%d.%s", i, d ? "im" : "re");
                std::string s(nm);
                fc_p[i][d] = pack_b(W[s], W.m[s].shape[0], W.m[s].shape[1]);
            }
            snprintf(nm, sizeof nm, "separation_net.dp_modules.%d.linear_layers.0.weight", i);
            std::string s0(nm);
            lin0_p[i] = pack_b(W[s0], W.m[s0].shape[0], W.m[s0].shape[1]);
            snprintf(nm, sizeof nm, "separation_net.dp_modules.%d.linear_layers.1.weight", i);
            std::string s(nm);
            lin1_p[i] = pack_b(W[s], W.m[s].shape[0], W.m[s].shape[1]);
        }
        for (int m2 = 0; m2 < 6; m2++) {  // dp module LSTMs
            int Hh = (m2 % 2 == 0) ? dims[3] : dims[3] * 2;
            for (int path = 0; path < 2; path++) {
                char lp[112];
                snprintf(lp, sizeof lp, "separation_net.dp_modules.%d.lstm_layers.%d", m2, path);
                std::string s(lp);
                const float* wih_f = W[s + ".weight_ih_l0"];
                const float* wih_b = W[s + ".weight_ih_l0_reverse"];
                LstmPack& Q = lstm_p[m2][path];
                std::vector<float> wcat((int64_t)8 * Hh * Hh);
                memcpy(wcat.data(), wih_f, (size_t)4 * Hh * Hh * 4);
                memcpy(wcat.data() + (int64_t)4 * Hh * Hh, wih_b, (size_t)4 * Hh * Hh * 4);
                Q.wcat = pack_b(wcat.data(), 8 * Hh, Hh);
                Q.whh_f = pack_b(W[s + ".weight_hh_l0"], 4 * Hh, Hh);
                Q.whh_b = pack_b(W[s + ".weight_hh_l0_reverse"], 4 * Hh, Hh);
            }
        }
        for (int idx = 0; idx < 3; idx++) {
            int Co = (idx == 2) ? dims[0] * 4 : dims[2 - idx];
            int Ci = (idx == 0) ? dims[3] : dims[3 - idx];
            for (int b = 0; b < 3; b++) {
                int k = kernels[b];
                char wp[96];
                snprintf(wp, sizeof wp, "decoder.%d.1.convtrs.%d.weight", idx, b);
                const float* wt = W[wp];
                if (strides[b] == kernels[b]) {
                    // k == s: pack (k*Co, Ci): row (i*Co+co) = W[:, co, i]
                    su_w[idx][b].resize((int64_t)k * Co * Ci);
                    for (int ci = 0; ci < Ci; ci++)
                        for (int co = 0; co < Co; co++)
                            for (int i = 0; i < k; i++)
                                su_w[idx][b][((int64_t)i * Co + co) * Ci + ci] =
                                    wt[((int64_t)ci * Co + co) * k + i];
                } else {
                    // dense band (k=3, s=1): pack (Co, Ci*k) unflipped
                    su_w[idx][b].resize((int64_t)Co * Ci * k);
                    for (int ci = 0; ci < Ci; ci++)
                        for (int co = 0; co < Co; co++)
                            for (int i = 0; i < k; i++)
                                su_w[idx][b][((int64_t)co * Ci + ci) * k + i] =
                                    wt[((int64_t)ci * Co + co) * k + i];
                }
            }
        }
    }

    // ConvolutionModule (depth layers share one Sequential layout):
    // [GN, conv1d(C->2h), GLU, dw-conv1d(h), GN, swish, conv1d(h->C)]
    Arr conv_module(const Arr& x, const std::string& p, int depth) const {
        const int C = x.shape[1];  // x is (M, C, T) with M = B*f bands rows
        const int h = C / 4;       // compress
        Arr y = x;
        for (int d = 0; d < depth; d++) {
            Arr t = y;  // residual: y = y + layer(y)
            Arr& rr = t;
            char q[64];
            snprintf(q, sizeof q, "%s.layers.%d", p.c_str(), d);
            groupnorm_(rr, W[std::string(q) + ".0.weight"], W[std::string(q) + ".0.bias"], C, 1);
            rr = conv1d(rr, W[std::string(q) + ".1.weight"], W[std::string(q) + ".1.bias"],
                        2 * h, C, 3, 1);
            // GLU over channels: a (first h) * sigmoid(b), compacted to (M, h, L)
            {
                PROF_SCOPE("cm.glu");
                const int M = rr.shape[0], L = rr.shape[2];
                Arr cp;
                cp.shape = {M, h, L};
                cp.v.resize((int64_t)M * h * L);
                parfor(M, [&](int mb, int me) {
                    for (int m = mb; m < me; m++) {
                        sigmoid_(rr.v.data() + ((int64_t)m * 2 * h + h) * L, (int64_t)h * L);
                        for (int c = 0; c < h; c++) {
                            const float* a = rr.v.data() + ((int64_t)m * 2 * h + c) * L;
                            const float* b = rr.v.data() + ((int64_t)m * 2 * h + h + c) * L;
                            float* d = cp.v.data() + ((int64_t)m * h + c) * L;
                            for (int t = 0; t < L; t++) d[t] = a[t] * b[t];
                        }
                    }
                });
                rr = std::move(cp);
            }
            rr = conv1d_dw(rr, W[std::string(q) + ".3.weight"], W[std::string(q) + ".3.bias"], h, 3, 1);
            groupnorm_(rr, W[std::string(q) + ".4.weight"], W[std::string(q) + ".4.bias"], h, 1);
            { PROF_SCOPE("cm.swish"); swish_(rr.v.data(), rr.v.size()); }
            rr = conv1d(rr, W[std::string(q) + ".6.weight"], W[std::string(q) + ".6.bias"],
                        C, h, 1, 0);
            int64_t n = y.v.size();
            float* yv = y.v.data();
            const float* rv = rr.v.data();
            parfor((int)n, [&](int rb, int re) {
                for (int64_t i = rb; i < re; i++) yv[i] += rv[i];
            });
        }
        return y;
    }

    // SDblock: returns {out, skip, lens, origs}
    struct EncOut { Arr out, skip; std::vector<int> lens, origs; };
    EncOut sd_block(const Arr& x, int idx) const {
        char p[64];
        snprintf(p, sizeof p, "encoder.%d", idx);
        const int Co = dims[idx + 1];
        const int Fr = x.shape[1], T = x.shape[2];
        auto sp = band_split(Fr);
        static const int strides[3] = {1, 4, 16}, kernels[3] = {3, 4, 16}, depths[3] = {3, 2, 1};
        EncOut eo;
        // per-band output lengths are deterministic; compute up front
        int Ftot = 0;
        for (int b = 0; b < 3; b++) {
            int Fb = sp[b + 1] - sp[b];
            int s = strides[b], k = kernels[b];
            int pad = (s == 1) ? (k - s) : ((s - Fb % s) % s);
            eo.lens.push_back((Fb + pad - k) / s + 1);
            eo.origs.push_back(Fb);
            Ftot += eo.lens[b];
        }
        Arr full;  // the concat over F doubles as the skip connection
        full.shape = {Co, Ftot, T};
        full.v.assign((int64_t)Co * Ftot * T, 0.f);
        int off = 0;
        for (int b = 0; b < 3; b++) {
            int Fb = sp[b + 1] - sp[b];
            int s = strides[b], k = kernels[b];
            int pad = (s == 1) ? (k - s) : ((s - Fb % s) % s);
            char wp[96];
            snprintf(wp, sizeof wp, "encoder.%d.SDlayer.convs.%d", idx, b);
            Arr sub = conv_freq(x, sp[b], Fb, W[std::string(wp) + ".weight"],
                                W[std::string(wp) + ".bias"], Co, x.shape[0], k, s, pad);
            const int fb = sub.shape[1];
            // transpose (Co, fb, T) -> (fb, Co, T): conv_module runs per freq row
            Arr cm;
            cm.shape = {fb, Co, T};
            {
                PROF_SCOPE("enc.transpose.alloc");
                cm.v.resize((int64_t)fb * Co * T);
            }
            {
                PROF_SCOPE("enc.transpose.par");
                parfor(fb, [&](int fb0, int fe) {
                    for (int f = fb0; f < fe; f++)
                        for (int c = 0; c < Co; c++)
                            memcpy(cm.v.data() + ((int64_t)f * Co + c) * T,
                                   sub.v.data() + ((int64_t)c * fb + f) * T, (size_t)T * 4);
                });
            }
            cm = conv_module(cm, std::string(p) + ".conv_modules." + std::to_string(b), depths[b]);
            // transpose back straight into the concat buffer, applying F.gelu
            PROF_SCOPE("enc.tgelu");
            parfor(Co, [&](int cb, int ce) {
                for (int c = cb; c < ce; c++)
                    for (int f = 0; f < fb; f++) {
                        const float* src = cm.v.data() + ((int64_t)f * Co + c) * T;
                        float* dst = full.v.data() + (int64_t)(c * Ftot + off + f) * T;
                        memcpy(dst, src, (size_t)T * 4);
                        gelu_(dst, T);
                    }
            });
            off += fb;
        }
        eo.skip = full;
        eo.out = conv3x3(full, c3_gc[idx].data(), Co, Co);
        return eo;
    }

    // DualPathRNN + Linear on (C, F, T)
    Arr dual_path(const Arr& x, const std::string& p, int idx) const {
        PROF_SCOPE("dual_path");
        const int C = x.shape[0], F = x.shape[1], T = x.shape[2];
        const int64_t FT = (int64_t)F * T;
        Arr y = x;
        Arr gn = x;
        groupnorm_(gn, W[p + ".norm_layers.0.weight"], W[p + ".norm_layers.0.bias"], C, 0);
        // freq path: rows (f*T + t); transpose the (C, F*T) tensor to (F*T, C)
        {
            float* xt = tls_scratch(FT * C, 4);
            transpose_tiled(gn.v.data(), xt, FT, C);
            Arr out;
            out.shape = {(int)FT, 2 * C};
            out.v.resize(FT * 2 * C);  // bilstm2 writes every row — no zero-fill
            bilstm2(xt, C, lstm_p[idx][0].wcat, lstm_p[idx][0].whh_f, lstm_p[idx][0].whh_b,
                    W[p + ".lstm_layers.0.bias_ih_l0"], W[p + ".lstm_layers.0.bias_hh_l0"],
                    W[p + ".lstm_layers.0.bias_ih_l0_reverse"],
                    W[p + ".lstm_layers.0.bias_hh_l0_reverse"], F, T, C, C, out.v.data());
            // linear in one shot into y's own (C, F*T) layout: C = W @ out^T
            // via TransB, so the residual add is a sequential axpy and there
            // is no (F*T,C) transpose at all. W (C, 2C) is small and static;
            // out (F*T, 2C) is streamed once.
            float* yt = tls_scratch(FT * C, 3);
            sgemm_nn_t(yt, W[p + ".linear_layers.0.weight"], out.v.data(), C, (int)FT, 2 * C);
            const float* lb = W[p + ".linear_layers.0.bias"];
            parfor(C, [&](int cb, int ce) {
                for (int c = cb; c < ce; c++) {
                    float* yr2 = y.v.data() + (int64_t)c * FT;
                    const float* ys = yt + (int64_t)c * FT;
                    const float bias = lb[c];
                    for (int64_t m = 0; m < FT; m++) yr2[m] += ys[m] + bias;
                }
            });
        }
        Arr base = y;  // residual base: the freq-path sum BEFORE norm 1
        groupnorm_(y, W[p + ".norm_layers.1.weight"], W[p + ".norm_layers.1.bias"], C, 0);
        // time path: (C,F,T) -> (T, F, C), tiled transpose
        {
            float* seq = tls_scratch((int64_t)T * F * C, 4);
            const int TB = 64, CB = 32;
            const int ntb = (T + TB - 1) / TB;
            parfor(F * ntb, [&](int rb, int re) {
                for (int id = rb; id < re; id++) {
                    int f = id / ntb, t0 = (id % ntb) * TB;
                    int t1 = std::min(T, t0 + TB);
                    for (int c0 = 0; c0 < C; c0 += CB) {
                        int c1 = std::min(C, c0 + CB);
                        for (int t = t0; t < t1; t++)
                            for (int c = c0; c < c1; c++)
                                seq[((int64_t)t * F + f) * C + c] =
                                    y.v[((int64_t)c * F + f) * T + t];
                    }
                }
            });
            Arr out;
            out.shape = {T * F, 2 * C};
            out.v.resize((int64_t)T * F * 2 * C);  // bilstm2 writes every row
            bilstm2(seq, C, lstm_p[idx][1].wcat, lstm_p[idx][1].whh_f, lstm_p[idx][1].whh_b,
                    W[p + ".lstm_layers.1.bias_ih_l0"], W[p + ".lstm_layers.1.bias_hh_l0"],
                    W[p + ".lstm_layers.1.bias_ih_l0_reverse"],
                    W[p + ".lstm_layers.1.bias_hh_l0_reverse"], T, F, C, C, out.v.data());
            {
                PROF_SCOPE("linear");
                int64_t rows = out.size() / (2 * C);
                std::vector<float> y2(rows * C);
                gemm_nt_packed(out.v.data(), 2 * C, lin1_p[idx], y2.data(), C, (int)rows, C, 2 * C, true);
                const float* lb = W[p + ".linear_layers.1.bias"];
                parfor((int)rows, [&](int rb, int re) {
                    for (int64_t r = rb; r < re; r++)
                        for (int o = 0; o < C; o++) y2[r * C + o] += lb[o];
                });
                out.v = std::move(y2);
                out.shape = {(int)rows, C};
            }
            parfor(F * ntb, [&](int rb, int re) {
                for (int id = rb; id < re; id++) {
                    int f = id / ntb, t0 = (id % ntb) * TB;
                    int t1 = std::min(T, t0 + TB);
                    for (int c0 = 0; c0 < C; c0 += CB) {
                        int c1 = std::min(C, c0 + CB);
                        for (int t = t0; t < t1; t++)
                            for (int c = c0; c < c1; c++)
                                base.v[((int64_t)c * F + f) * T + t] +=
                                    out.v[((int64_t)t * F + f) * C + c];
                    }
                }
            });
        }
        return base;
    }

    // DFT-matmul FeatureConversion (weights already matrices): (C,F,T) <-> (2C,F,K)
    Arr feature_conv(const Arr& x, int i) const {
        PROF_SCOPE("feature_conv");
        char p[64];
        snprintf(p, sizeof p, "separation_net.feature_conversion.%d", i);
        const bool inverse = (i % 2 == 1);
        const int C = x.shape[0], F = x.shape[1];
        if (!inverse) {
            const int T = x.shape[2];
            const int K = T / 2 + 1;
            Arr y;
            y.shape = {2 * C, F, K};
            y.v.assign((int64_t)2 * C * F * K, 0);
            // rows (C*F, T) @ re^T (T,K) -> re part; @ im^T -> im part
            gemm_nt_packed(x.v.data(), T, fc_p[i][0], y.v.data(), K, (int)((int64_t)C * F), K, T, true);
            gemm_nt_packed(x.v.data(), T, fc_p[i][1], y.v.data() + (int64_t)C * F * K, K,
                           (int)((int64_t)C * F), K, T, true);
            return y;
        } else {
            const int K = x.shape[2];
            const int T = 2 * (K - 1);
            const int c2 = C / 2;
            Arr y;
            y.shape = {c2, F, T};
            y.v.assign((int64_t)c2 * F * T, 0);
            // out = a @ re^T - b @ im^T, matrices stored (T, K)
            gemm_nt_packed(x.v.data(), K, fc_p[i][0], y.v.data(), T, (int)((int64_t)c2 * F), T, K, true);
            {
                std::vector<float> tmp((int64_t)c2 * F * T);
                gemm_nt_packed(x.v.data() + (int64_t)c2 * F * K, K, fc_p[i][1], tmp.data(), T,
                               (int)((int64_t)c2 * F), T, K, true);
                for (int64_t i2 = 0; i2 < (int64_t)c2 * F * T; i2++) y.v[i2] -= tmp[i2];
            }
            return y;
        }
    }

    // FusionLayer: x += skip; cat channels; conv3x3; GLU. The channel-cat of
    // [v|v] is folded into the packed kernel, so conv3x3 runs on C channels.
    Arr fusion(const Arr& x, const Arr& skip, int idx) const {
        PROF_SCOPE("fusion");
        const int C = x.shape[0];
        const int64_t n = (int64_t)x.shape[1] * x.shape[2];
        Arr v;
        v.shape = x.shape;
        v.v.resize(n * C);
        parfor(C, [&](int cb, int ce) {
            for (int c = cb; c < ce; c++) {
                const float* s = x.v.data() + (int64_t)c * n;
                const float* k = skip.v.data() + (int64_t)c * n;
                float* d = v.v.data() + (int64_t)c * n;
                for (int64_t i = 0; i < n; i++) d[i] = s[i] + k[i];
            }
        });
        Arr y = conv3x3(v, c3_fc[idx].data(), 2 * C, C);
        parfor(C, [&](int cb, int ce) {
            for (int c = cb; c < ce; c++) sigmoid_(y.v.data() + (int64_t)(C + c) * n, n);
        });
        Arr out;
        out.shape = {C, y.shape[1], y.shape[2]};
        out.v.resize((int64_t)C * n);
        parfor(C, [&](int cb, int ce) {
            for (int c = cb; c < ce; c++) {
                const float* a = y.v.data() + (int64_t)c * n;
                const float* b = y.v.data() + (int64_t)(C + c) * n;
                float* d = out.v.data() + (int64_t)c * n;
                for (int64_t i = 0; i < n; i++) d[i] = a[i] * b[i];
            }
        });
        return out;
    }

    // SUlayer: per-band transposed conv over F. Bands with k == s take the
    // sub-pixel shortcut: output row v = f*s + i touches exactly one tap, so
    // the whole band is one (k*Co, fb*T) GEMM over the un-stuffed input.
    // Band 0 (k=3, s=1) is a dense flipped-kernel conv over F.
    Arr su_layer(const Arr& x, const std::vector<int>& lens, const std::vector<int>& origs,
                 int idx, int Co) const {
        PROF_SCOPE("su_layer");
        static const int strides[3] = {1, 4, 16}, kernels[3] = {3, 4, 16};
        const int Ci = x.shape[0], T = x.shape[2];
        std::vector<int> sp = {0, lens[0], lens[0] + lens[1], lens[0] + lens[1] + lens[2]};
        Arr out;
        int Ftot = origs[0] + origs[1] + origs[2];
        out.shape = {Co, Ftot, T};
        out.v.assign((int64_t)Co * Ftot * T, 0.f);
        int dst_off = 0;
        for (int b = 0; b < 3; b++) {
            const int s = strides[b], k = kernels[b];
            const int fb = lens[b];
            char bp[96];
            snprintf(bp, sizeof bp, "decoder.%d.1.convtrs.%d.bias", idx, b);
            const float* bb = W[bp];
            if (s == k) {
                const int Fo = fb * s;
                const int64_t bcols = (int64_t)fb * T;
                float* Xb = tls_scratch((int64_t)Ci * bcols, 0);
                parfor(Ci, [&](int cb, int ce) {
                    for (int ci = cb; ci < ce; ci++)
                        memcpy(Xb + (int64_t)ci * bcols,
                               x.v.data() + ((int64_t)ci * x.shape[1] + sp[b]) * T,
                               (size_t)bcols * 4);
                });
                float* Y = tls_scratch((int64_t)k * Co * bcols, 3);
                sgemm_nn(Y, su_w[idx][b].data(), Xb, k * Co, (int)bcols, Ci);
                const int dist = std::abs(origs[b] - Fo) / 2;
                parfor(Co, [&](int cb, int ce) {
                    for (int co = cb; co < ce; co++)
                        for (int f = 0; f < fb; f++)
                            for (int i = 0; i < k; i++) {
                                int fin = f * s + i - dist;
                                if (fin < 0 || fin >= origs[b]) continue;
                                const float* src = Y + ((int64_t)(i * Co + co) * fb + f) * T;
                                float* dst = out.v.data() + (int64_t)(co * Ftot + dst_off + fin) * T;
                                for (int t = 0; t < T; t++) dst[t] = src[t] + bb[co];
                            }
                });
            } else {
                const int Fo = fb + k - 1;
                const int64_t cols2 = (int64_t)Fo * T;
                float* col = tls_scratch((int64_t)Ci * k * cols2, 0);
                const int npl = Ci * k;
                parfor(npl, [&](int pb, int pe) {
                    for (int pid = pb; pid < pe; pid++) {
                        int ci = pid / k, kk = pid % k;
                        float* dst = col + (int64_t)pid * cols2;
                        const float* xc = x.v.data() + (int64_t)ci * x.shape[1] * T;
                        for (int v = 0; v < Fo; v++) {
                            int u = v - kk;
                            if (u >= 0 && u < fb)
                                memcpy(dst + (int64_t)v * T, xc + (int64_t)(sp[b] + u) * T, (size_t)T * 4);
                            else
                                memset(dst + (int64_t)v * T, 0, (size_t)T * 4);
                        }
                    }
                });
                float* yb = tls_scratch((int64_t)Co * cols2, 3);
                sgemm_nn(yb, su_w[idx][b].data(), col, Co, (int)cols2, Ci * k);
                const int dist = std::abs(origs[b] - Fo) / 2;
                parfor(Co, [&](int cb, int ce) {
                    for (int co = cb; co < ce; co++)
                        for (int f = 0; f < origs[b]; f++) {
                            const float* src = yb + (int64_t)co * cols2 + (int64_t)(dist + f) * T;
                            float* dst = out.v.data() + (int64_t)(co * Ftot + dst_off + f) * T;
                            for (int t = 0; t < T; t++) dst[t] = src[t] + bb[co];
                        }
                });
            }
            dst_off += origs[b];
        }
        return out;
    }

    // full spectral core: spec (4, Fr, T) -> est (16, Fr, T)
    void forward_spec(const Arr& spec, Arr& est) {
        Arr x = spec;
        std::vector<Arr> skips;
        std::vector<std::vector<int>> lens, origs;
        for (int i = 0; i < 3; i++) {
            EncOut eo = sd_block(x, i);
            skips.push_back(eo.skip);
            lens.push_back(eo.lens);
            origs.push_back(eo.origs);
            x = eo.out;
        }
        for (int i = 0; i < 6; i++) {
            char p[64];
            snprintf(p, sizeof p, "separation_net.dp_modules.%d", i);
            x = dual_path(x, p, i);
            x = feature_conv(x, i);
        }
        for (int i = 0; i < 3; i++) {  // decoder.0 (bottleneck side) runs first
            int Co = (i == 2) ? dims[0] * 4 : dims[2 - i];
            x = fusion(x, skips[2 - i], i);
            x = su_layer(x, lens[2 - i], origs[2 - i], i, Co);
        }
        est = x;  // (16, Fr, T)
    }
};


// ------------------------------------------------------- streaming pipeline --
// Sechet hop-readout streaming, pipelined across module boundaries: each pass
// recomputes a C-frame context independently, so consecutive passes form a
// software pipeline — encoder / dp[0:3] / dp[3:6] / decoder / iSTFT each run
// on their own thread (stage-local scratch via tls), connected by bounded
// FIFOs. Throughput = slowest stage, not the pass sum.

struct Job {
    int idx = 0;          // pass index
    int64_t s0 = 0;       // absolute sample offset of the context
    Arr spec;             // (4, Fr, T) normalized input
    float mean = 0, sd = 1;
    bool do_norm = false;
    bool silent = false;  // 全零上下文：流水线各级直接放行（stems 已预置零）——空闲图不烧 CPU
    // intermediates (owned by whichever stage currently holds the job)
    Arr x;                // encoder out
    std::vector<Arr> skips;
    std::vector<std::vector<int>> lens, origs;
    Arr est;              // (16, Fr, T)
    std::vector<float> stems;  // (nsrc*ch) x C samples, denormalized
};

struct Chan {
    std::deque<Job*> q;
    std::mutex mu;
    std::condition_variable cv;
    size_t cap;
    bool closed = false;
    explicit Chan(size_t c) : cap(c) {}
    void push(Job* j) {
        std::unique_lock<std::mutex> lk(mu);
        cv.wait(lk, [&] { return q.size() < cap || closed; });
        q.push_back(j);
        cv.notify_all();
    }
    Job* pop() {
        std::unique_lock<std::mutex> lk(mu);
        cv.wait(lk, [&] { return !q.empty() || closed; });
        if (q.empty()) return nullptr;
        Job* j = q.front();
        q.pop_front();
        cv.notify_all();
        return j;
    }
    void close() {
        std::lock_guard<std::mutex> lk(mu);
        closed = true;
        cv.notify_all();
    }
};

struct PipeTimers {
    std::atomic<double> t[5]{};
    std::atomic<long> n[5]{};
};

static void pipe_stage(int sid, const Model& model, Stft& stft, Chan& in, Chan& out,
                       PipeTimers& pt) {
    set_stream_qos();
    tpool_depth = 1;  // parfor stays serial inside a pipeline stage
    while (Job* jp = in.pop()) {
        Job& j = *jp;
        if (j.silent) {  // 静音旁路：stems 预置零，sink 照常发射（保持流连续）
            out.push(jp);
            continue;
        }
        double t0 = prof_now0();
        if (sid == 0) {  // encoder: 3 sd_blocks
            Arr x = j.spec;
            std::vector<Arr> skips;
            std::vector<std::vector<int>> lens, origs;
            for (int i = 0; i < 3; i++) {
                Model::EncOut eo = model.sd_block(x, i);
                skips.push_back(std::move(eo.skip));
                lens.push_back(std::move(eo.lens));
                origs.push_back(std::move(eo.origs));
                x = std::move(eo.out);
            }
            j.x = std::move(x);
            j.skips = std::move(skips);
            j.lens = std::move(lens);
            j.origs = std::move(origs);
        } else if (sid <= 3) {  // dp module pairs: 1->(0,1) 2->(2,3) 3->(4,5)
            for (int i = (sid - 1) * 2; i < sid * 2; i++) {
                char p[64];
                snprintf(p, sizeof p, "separation_net.dp_modules.%d", i);
                j.x = model.dual_path(j.x, p, i);
                j.x = model.feature_conv(j.x, i);
            }
        } else {  // sid == 4: decoder + iSTFT + denormalize
            for (int i = 0; i < 3; i++) {
                int Co = (i == 2) ? model.dims[0] * 4 : model.dims[2 - i];
                j.x = model.fusion(j.x, j.skips[2 - i], i);
                j.x = model.su_layer(j.x, j.lens[2 - i], j.origs[2 - i], i, Co);
            }
            j.est = std::move(j.x);
            const int ch = 2, nsrc = 4, Fr = 2049;
            const int seg_len = (int)(j.stems.size() / (nsrc * ch));
            const int Tf = seg_len / stft.hop + 1;
            std::vector<float> envb((size_t)seg_len), wave((size_t)seg_len);
            stft.compute_env(Tf, seg_len, envb.data());
            for (int s1 = 0; s1 < nsrc * ch; s1++) {
                stft.inverse_ch(j.est.v.data() + (size_t)s1 * 2 * Fr * Tf, Tf, seg_len,
                                wave.data(), envb.data());
                memcpy(j.stems.data() + (size_t)s1 * seg_len, wave.data(), (size_t)seg_len * 4);
            }
            if (j.do_norm) {
                const float m = j.mean, sv = j.sd;
                for (auto& v : j.stems) v = v * sv + m;
            }
        }
        pt.t[sid] = pt.t[sid].load() + (prof_now0() - t0);
        pt.n[sid]++;
        out.push(jp);
    }
    out.close();
}

// file-mode pipeline driver: one context every `emit_frames` hops, Sechet
// readout (pass 0 emits the stream head, later passes the rolling block)
static int run_pipeline(const std::string& wdir, const std::string& in_path,
                        const std::string& out_dir, int ctx_frames, int emit_frames) {
    const int nfft = 4096, hop = 1024, ch = 2, nsrc = 4, Fr = nfft / 2 + 1;
    const int T = ctx_frames;
    const int64_t C = (int64_t)(T - 1) * hop;
    const int64_t step = (int64_t)emit_frames * hop;
    const int64_t head_end = C - nfft + hop;                        // n_k + H, k=0
    const int64_t blk0 = C - nfft - (emit_frames - 1) * (int64_t)hop;  // block start (pass>=1)
    fprintf(stderr, "pipeline: T=%d C=%lld step=%lld (%.0fms) oldest-sample latency %.0fms\n",
            T, (long long)C, (long long)step, step / 44100.0 * 1e3,
            (nfft + (emit_frames - 1.0) * hop) / 44100.0 * 1e3);

    Wav w = read_wav(in_path);
    if (w.channels == 1) {
        std::vector<float> st(w.inter.size() * 2);
        for (size_t i = 0; i < w.inter.size(); i++) st[2 * i] = st[2 * i + 1] = w.inter[i];
        w.inter = std::move(st);
    }
    const int64_t L = (int64_t)w.inter.size() / 2;
    std::vector<float> mix((size_t)L * 2);
    for (int64_t i = 0; i < L; i++) { mix[i] = w.inter[2 * i]; mix[L + i] = w.inter[2 * i + 1]; }

    Model model(wdir);  // one shared read-only model across all stages
    const int NSTAGE = 5;
    std::deque<Chan> chans;  // chans[s]: input of stage s; chans[NSTAGE]: sink
    for (int i = 0; i <= NSTAGE; i++) chans.emplace_back(2);
    PipeTimers pt;
    std::vector<std::unique_ptr<Stft>> stfts(NSTAGE);
    for (int s = 0; s < NSTAGE; s++) stfts[s] = std::make_unique<Stft>(nfft, hop);
    std::vector<std::thread> threads;
    for (int s = 0; s < NSTAGE; s++)
        threads.emplace_back([&, s] { pipe_stage(s, model, *stfts[s], chans[s], chans[s + 1], pt); });

    std::vector<float> out((size_t)nsrc * ch * L, 0.f);
    std::thread sink([&] {
        while (Job* jp = chans[NSTAGE].pop()) {
            std::unique_ptr<Job> j(jp);
            const int64_t s0 = j->s0;
            const int seg = (int)(j->stems.size() / (nsrc * ch));
            int64_t e0, off;
            if (j->idx == 0) {
                e0 = 0;
                off = 0;
            } else {
                e0 = s0 + blk0;
                off = blk0;
            }
            int64_t e1 = (j->idx == 0) ? std::min(head_end, L) : std::min(e0 + step, L);
            if (e1 > e0) {
                int64_t n = e1 - e0;
                for (int k = 0; k < nsrc * ch; k++)
                    memcpy(out.data() + (size_t)k * L + e0,
                           j->stems.data() + (size_t)k * seg + off, (size_t)n * 4);
            }
        }
    });

    auto wall0 = std::chrono::steady_clock::now();
    Stft pstft(nfft, hop);
    int npass = 0;
    for (int64_t s = 0;; s += step, npass++) {
        if (npass > 0 && s + head_end >= L + step) break;
        Job* j = new Job();
        j->idx = npass;
        j->s0 = s;
        j->spec.shape = {ch * 2, Fr, T};
        j->spec.v.assign((size_t)ch * 2 * Fr * T, 0.f);
        j->stems.assign((size_t)nsrc * ch * C, 0.f);
        std::vector<float> seg((size_t)ch * C);
        for (int c = 0; c < ch; c++) {
            int64_t n = std::min<int64_t>(C, L - s);
            if (n > 0) memcpy(seg.data() + (size_t)c * C, mix.data() + (size_t)c * L + s, (size_t)n * 4);
        }
        double sum = 0;
        for (int64_t i = 0; i < C; i++) sum += 0.5 * (seg[i] + seg[(size_t)C + i]);
        double mean = sum / C;
        double var = 0;
        for (int64_t i = 0; i < C; i++) {
            double d = 0.5 * (seg[i] + seg[(size_t)C + i]) - mean;
            var += d * d;
        }
        double sd = sqrt(var / C);
        j->do_norm = sd > 1e-4;
        j->mean = (float)mean;
        j->sd = (float)sd;
        if (j->do_norm) {
            const float m = (float)mean, sv = (float)sd;
            for (auto& v : seg) v = (v - m) / sv;
        }
        const float* xp[2] = {seg.data(), seg.data() + C};
        for (int c = 0; c < ch; c++)
            pstft.forward_ch(xp[c], (int)C, j->spec.v.data() + (size_t)(2 * c) * Fr * T);
        chans[0].push(j);
    }
    chans[0].close();
    for (auto& t : threads) t.join();
    chans[NSTAGE].close();
    sink.join();

    double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - wall0).count();
    const char* names[5] = {"enc", "dp0-1", "dp2-3", "dp4-5", "dec+istft"};
    fprintf(stderr, "pipeline: %d passes, %.1fs audio in %.2fs -> %.2fx realtime\n", npass,
            L / 44100.0, secs, secs / (L / 44100.0));
    for (int s = 0; s < NSTAGE; s++)
        fprintf(stderr, "  stage %-7s %6.1f ms/pass (x%ld)\n", names[s],
                pt.n[s] ? pt.t[s] / pt.n[s] * 1e3 : 0.0, pt.n[s].load());

    fs::create_directories(out_dir);
    const char* sn[4] = {"drums", "bass", "other", "vocals"};
    std::string base = fs::path(in_path).stem().string();
    std::vector<float> inter((size_t)L * 2);
    for (int s2 = 0; s2 < nsrc; s2++) {
        for (int64_t i = 0; i < L; i++) {
            inter[2 * i] = out[((size_t)(s2 * ch)) * L + i];
            inter[2 * i + 1] = out[((size_t)(s2 * ch + 1)) * L + i];
        }
        std::string p0 = out_dir + "/" + base + "_" + sn[s2] + ".wav";
        write_wav_f32(p0, inter.data(), 2, inter.size(), 44100);
        fprintf(stderr, "saved %s\n", p0.c_str());
    }
    return 0;
}


// ------------------------------------------------------------ stream mode --
// Sonicanvas separator worker protocol (see native/separator_host.swift):
//   stdin : raw interleaved float32 stereo @48000; EOF = drain the zero-padded
//           tail passes and exit
//   stdout: one handshake JSON line once the weights are loaded, then raw
//           interleaved float32 4ch @48000, per-stem mono (L+R downmix) in the
//           order drums/bass/other/vocals. All logs go to stderr.
// The model runs at 44100; both directions are bridged by stateful polyphase
// resamplers (exact rational 160:147, so the composite stream never drifts).

// Rational streaming resampler: upsample by `up`, windowed-sinc FIR, decimate
// by `down`. Polyphase: output m sits at upsampled index m*down; with anchor
// q = floor(m*down/up) and phase r = (m*down) mod up it evaluates
// y[m] = sum_t h[r + t*up] * x[q - t] over the P inputs ending at the anchor.
// An output is emitted as soon as its anchor input arrives (works for both
// down < up and down > up; wraps advance q by any number of inputs).
struct PolyRes {
    int up, down, P;
    std::vector<float> h;    // P*up taps, DC gain normalized to `up`
    std::vector<float> hist; // last P inputs, newest at the back
    int64_t i = -1;          // absolute index of the newest input
    int64_t q = 0;           // anchor input index of the next output
    int r = 0;               // phase in [0, up) of the next output

    PolyRes(int up_, int down_, int P_ = 24) : up(up_), down(down_), P(P_) {
        const int L = P * up;
        h.resize(L);
        const double fc = 0.45 / std::max(up, down);  // below the lower Nyquist
        double dc = 0;
        for (int k = 0; k < L; k++) {
            const double t = k - (L - 1) * 0.5;
            const double s = std::fabs(t) < 1e-9
                                 ? 2 * fc
                                 : std::sin(2 * M_PI * fc * t) / (M_PI * t);
            const double w = 0.5 * (1 - std::cos(2 * M_PI * k / (L - 1)));  // Hann
            h[k] = (float)(s * w);
            dc += h[k];
        }
        const float g = (float)(up / dc);
        for (auto& v : h) v *= g;
        hist.reserve(P + 16);
    }

    double delay_in_inputs() const { return (P * up - 1) / 2.0 / up; }

    void process(const float* x, size_t n, std::vector<float>& out) {
        for (size_t k = 0; k < n; k++) {
            hist.push_back(x[k]);
            i++;
            if ((int64_t)hist.size() > P) hist.erase(hist.begin());
            const bool warm = (int64_t)hist.size() >= P;
            const size_t hs = hist.size();
            while (q == i) {
                if (warm) {
                    float acc = 0;
                    for (int t = 0; t < P; t++)
                        acc += h[(size_t)r + (size_t)t * up] * hist[hs - 1 - t];
                    out.push_back(acc);
                }
                r += down;
                while (r >= up) {
                    r -= up;
                    q++;
                }
            }
        }
    }
};

static void stream_handshake(double latency_sec) {
    printf("{\"ok\":true,\"latency_sec\":%.4f,\"out_channels\":4,"
           "\"stems\":[\"drums\",\"bass\",\"other\",\"vocals\"],\"sample_rate\":48000}\n",
           latency_sec);
    fflush(stdout);
}

static void stream_fail(const char* msg) {
    printf("{\"ok\":false,\"error\":\"%s\"}\n", msg);
    fflush(stdout);
    fprintf(stderr, "scnet-worker: %s\n", msg);
}

// stream driver: same per-pass work as run_pipeline, but the producer waits on
// stdin filling the rolling context (instead of a whole-file buffer) and the
// sink writes each emitted block to stdout as it completes.
static int run_stream(const std::string& wdir, int ctx_frames, int emit_frames,
                      double margin_sec) {
    set_stream_qos();  // 生产者/主线程
    const int nfft = 4096, hop = 1024, ch = 2, nsrc = 4, Fr = nfft / 2 + 1;
    const int T = ctx_frames;
    const int64_t C = (int64_t)(T - 1) * hop;
    const int64_t step = (int64_t)emit_frames * hop;
    const int64_t head_end = C - nfft + hop;
    const int64_t blk0 = C - nfft - (emit_frames - 1) * (int64_t)hop;
    if (T < 8 || emit_frames < 1) { stream_fail("bad --ctx-frames/--emit-frames"); return 1; }

    // ctx_frames must equal the DFT length baked into the weight bundle; a
    // mismatch is silent garbage (docs/native_inference.md), so verify the
    // manifest shape before touching the 46 MB blob.
    {
        FILE* f = fopen((wdir + "/manifest.txt").c_str(), "r");
        if (!f) { stream_fail("cannot open manifest.txt in weights dir"); return 1; }
        int n = 0;
        if (fscanf(f, "%d", &n) != 1) { fclose(f); stream_fail("bad manifest"); return 1; }
        char name[256];
        int manifestT = -1;
        for (int i = 0; i < n; i++) {
            int nd = 0;
            if (fscanf(f, "%255s %d", name, &nd) != 2 || nd < 1 || nd > 8) {
                fclose(f);
                stream_fail("bad manifest row");
                return 1;
            }
            int dims[8];
            for (int d = 0; d < nd; d++) fscanf(f, "%d", &dims[d]);
            long long off;
            fscanf(f, "%lld", &off);
            if (!strcmp(name, "separation_net.feature_conversion.0.re")) {
                manifestT = dims[nd - 1];
                break;
            }
        }
        fclose(f);
        if (manifestT != T) {
            fprintf(stderr, "scnet-worker: ctx_frames %d != manifest DFT T %d\n", T, manifestT);
            stream_fail("--ctx-frames does not match the weight bundle (needs the matching scnet_scratch_tXX dir)");
            return 1;
        }
    }

    Model model(wdir);  // one shared read-only model across all stages
    const int NSTAGE = 5;
    std::deque<Chan> chans;
    for (int i = 0; i <= NSTAGE; i++) chans.emplace_back(2);
    PipeTimers pt;
    std::vector<std::unique_ptr<Stft>> stfts(NSTAGE);
    for (int s = 0; s < NSTAGE; s++) stfts[s] = std::make_unique<Stft>(nfft, hop);
    std::vector<std::thread> threads;
    for (int s = 0; s < NSTAGE; s++)
        threads.emplace_back([&, s] { pipe_stage(s, model, *stfts[s], chans[s], chans[s + 1], pt); });

    // oldest-sample algorithmic latency + one pass of compute margin (the core
    // paces its jitter buffer on this) + both resampler group delays.
    PolyRes dn0(147, 160), dn1(147, 160);  // 48k -> 44.1k
    PolyRes up[4] = {{160, 147}, {160, 147}, {160, 147}, {160, 147}};  // 44.1k -> 48k
    const double lat = (nfft + (emit_frames - 1.0) * hop) / 44100.0 + margin_sec +
                       dn0.delay_in_inputs() / 48000.0 + up[0].delay_in_inputs() / 44100.0;
    fprintf(stderr, "stream: T=%d C=%lld step=%lld margin=%.2fs latency=%.3fs\n", T,
            (long long)C, (long long)step, margin_sec, lat);
    stream_handshake(lat);

    std::atomic<int64_t> Lfinal{-1};
    std::thread sink([&] {
        set_stream_qos();
        std::vector<float> mono[4], upout[4], inter;
        while (Job* jp = chans[NSTAGE].pop()) {
            std::unique_ptr<Job> j(jp);
            const int64_t s0 = j->s0;
            const int seg = (int)(j->stems.size() / (nsrc * ch));
            const int64_t e0 = (j->idx == 0) ? 0 : s0 + blk0;
            const int64_t lim = Lfinal.load();
            const int64_t e1 = std::min((j->idx == 0) ? head_end : s0 + head_end,
                                        lim >= 0 ? lim : INT64_MAX);
            if (e1 <= e0) continue;
            const int64_t n = e1 - e0;
            const int64_t off = e0 - s0;
            for (int s2 = 0; s2 < nsrc; s2++) {
                mono[s2].clear();
                const float* Lp = j->stems.data() + (size_t)(s2 * ch) * seg + off;
                const float* Rp = j->stems.data() + (size_t)(s2 * ch + 1) * seg + off;
                for (int64_t i = 0; i < n; i++) mono[s2].push_back(0.5f * (Lp[i] + Rp[i]));
                upout[s2].clear();
                up[s2].process(mono[s2].data(), (size_t)n, upout[s2]);
            }
            // the four resamplers see identical input counts, so their phases
            // stay in lockstep and emit the same number of samples per block
            size_t m = upout[0].size();
            for (int s2 = 1; s2 < nsrc; s2++)
                if (upout[s2].size() != m) {
                    fprintf(stderr, "stream: resampler desync %zu vs %zu\n", m, upout[s2].size());
                    m = std::min(m, upout[s2].size());
                }
            inter.resize(m * 4);
            for (size_t i = 0; i < m; i++)
                for (int s2 = 0; s2 < 4; s2++) inter[i * 4 + s2] = upout[s2][i];
            if (fwrite(inter.data(), 4, inter.size(), stdout) != inter.size()) break;
            fflush(stdout);
        }
    });

    auto wall0 = std::chrono::steady_clock::now();
    Stft pstft(nfft, hop);
    std::vector<float> pl[2];  // 44.1k planar buffers covering [base, base+len)
    int64_t base = 0;
    std::vector<float> raw(8192), dtmp;
    int64_t s = 0;
    int npass = 0;
    bool eof = false;

    auto dispatch = [&](int64_t sPos, int64_t avail) {
        Job* j = new Job();
        j->idx = npass++;
        j->s0 = sPos;
        j->spec.shape = {ch * 2, Fr, T};
        j->spec.v.assign((size_t)ch * 2 * Fr * T, 0.f);
        j->stems.assign((size_t)nsrc * ch * C, 0.f);
        std::vector<float> seg((size_t)ch * C);
        int64_t n = std::min<int64_t>(C, avail - sPos);
        if (n > 0) {
            for (int c = 0; c < ch; c++)
                memcpy(seg.data() + (size_t)c * C, pl[c].data() + (size_t)(sPos - base),
                       (size_t)n * 4);
        }
        double sum = 0;
        float maxAbs = 0;
        for (int64_t i = 0; i < C; i++) {
            const float m = 0.5f * (seg[i] + seg[(size_t)C + i]);
            sum += m;
            maxAbs = std::max(maxAbs, std::fabs(m));
        }
        if (maxAbs < 1e-9f) {
            // 全零上下文：跳过归一化/STFT/前向（stems 已预置零），流水线直通 ——
            // 空闲图（无输入或上游静音）不再满核空转
            j->silent = true;
            chans[0].push(j);
            return;
        }
        double mean = sum / C;
        double var = 0;
        for (int64_t i = 0; i < C; i++) {
            double d = 0.5 * (seg[i] + seg[(size_t)C + i]) - mean;
            var += d * d;
        }
        double sd = sqrt(var / C);
        j->do_norm = sd > 1e-4;
        j->mean = (float)mean;
        j->sd = (float)sd;
        if (j->do_norm) {
            const float m = (float)mean, sv = (float)sd;
            for (auto& v : seg) v = (v - m) / sv;
        }
        const float* xp[2] = {seg.data(), seg.data() + C};
        for (int c = 0; c < ch; c++)
            pstft.forward_ch(xp[c], (int)C, j->spec.v.data() + (size_t)(2 * c) * Fr * T);
        chans[0].push(j);
    };

    while (!eof) {
        // every pass whose full context has arrived can be dispatched now
        while (base + (int64_t)pl[0].size() >= s + C) {
            dispatch(s, base + (int64_t)pl[0].size());
            s += step;
            const int64_t drop = std::min<int64_t>(s - base, (int64_t)pl[0].size());
            if (drop > 0) {
                for (int c = 0; c < ch; c++) pl[c].erase(pl[c].begin(), pl[c].begin() + (size_t)drop);
                base += drop;
            }
        }
        size_t got = fread(raw.data(), 4, raw.size(), stdin);
        if (got == 0) { eof = true; Lfinal.store(base + (int64_t)pl[0].size()); break; }
        if (got & 1) got--;
        const size_t frames = got / 2;
        for (int c = 0; c < ch; c++) {
            dtmp.clear();
            dtmp.reserve(frames);
            for (size_t i = 0; i < frames; i++) dtmp.push_back(raw[i * 2 + c]);
            (c ? dn1 : dn0).process(dtmp.data(), frames, pl[c]);
        }
    }
    // zero-padded tail passes until every real sample has been emitted
    const int64_t L = Lfinal.load();
    for (;; s += step) {
        if (npass > 0 && s + head_end >= L + step) break;
        dispatch(s, L);
    }
    chans[0].close();
    for (auto& t : threads) t.join();
    chans[NSTAGE].close();
    sink.join();

    double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - wall0).count();
    fprintf(stderr, "stream: %d passes, %.1fs audio in %.2fs -> %.2fx realtime\n", npass,
            L / 44100.0, secs, secs / (L / 44100.0));
    return 0;
}

// protocol self-test: no weights, no model — delayed 4ch echo (ch0=L, ch1=R,
// ch2=(L+R)/2, ch3=silence) with the declared latency. Optional bursty stall
// (--stall-every N --stall-ms M: every N input chunks sleep M ms) simulates a
// compute-jittery worker so the core-side adaptive playpoint can be tested
// without weights.
static int run_self_test(double lat_sec, int stall_every, int stall_ms) {
    if (lat_sec < 0 || lat_sec > 30) lat_sec = 0.5;
    set_stream_qos();
    stream_handshake(lat_sec);
    const int64_t D = (int64_t)(lat_sec * 48000);
    std::deque<float> rl, rr;
    std::vector<float> raw(8192), out;
    long chunk = 0;
    while (true) {
        size_t got = fread(raw.data(), 4, raw.size(), stdin);
        if (!got) break;
        if (got & 1) got--;
        const size_t frames = got / 2;
        for (size_t i = 0; i < frames; i++) {
            rl.push_back(raw[2 * i]);
            rr.push_back(raw[2 * i + 1]);
        }
        out.clear();
        for (int64_t i = 0, emit = (int64_t)rl.size() - D; i < emit; i++) {
            const float l = rl.front();
            rl.pop_front();
            const float r = rr.front();
            rr.pop_front();
            out.push_back(l);
            out.push_back(r);
            out.push_back(0.5f * (l + r));
            out.push_back(0.f);
        }
        if (!out.empty()) {
            if (fwrite(out.data(), 4, out.size(), stdout) != out.size()) break;
            fflush(stdout);
        }
        if (stall_every > 0 && stall_ms > 0 && ++chunk % stall_every == 0) {
            fprintf(stderr, "self-test: stall %dms\n", stall_ms);
            usleep(stall_ms * 1000);
        }
    }
    return 0;
}

// round-trip a 100 Hz sine through the 48k<->44.1k resampler pair and report
// the best-lag SNR against the original — catches tap/phase layout mistakes
// (a broken layout lands near 0 dB, a correct one far above 35 dB; the
// fractional composite delay and Hann stopband cap the measurable SNR around
// ~57 dB). The filter warmup drops the first ~P/2 samples, so the correct lag
// is NEGATIVE: y[m] corresponds to x[m + D].
static int check_resampler() {
    const int N = 48000;
    std::vector<float> x(N);
    for (int i = 0; i < N; i++) x[i] = (float)(0.8 * std::sin(2 * M_PI * 100.0 * i / 48000.0));
    PolyRes dn(147, 160), up(160, 147);
    std::vector<float> mid, y;
    dn.process(x.data(), x.size(), mid);
    up.process(mid.data(), mid.size(), y);
    double best = -1e9;
    int bestLag = 0;
    for (int lag = -64; lag <= 64; lag++) {
        double se = 0, sg = 0;
        int n = 0;
        for (int i = 4096; i < N; i++) {
            const int j = i + lag;
            if (j < 0 || j >= (int)y.size()) continue;
            const double d = y[j] - x[i];
            se += d * d;
            sg += (double)x[i] * x[i];
            n++;
        }
        if (n < 1000) continue;
        const double snr = 10 * std::log10(sg / std::max(se, 1e-30));
        if (snr > best) { best = snr; bestLag = lag; }
    }
    fprintf(stderr, "resampler round-trip: SNR %.1f dB at lag %d (%s)\n", best, bestLag,
            best > 35.0 ? "PASS" : "FAIL");
    return best > 35.0 ? 0 : 1;
}


static Arr read_arr(const char* path, std::vector<int> shape) {
    Arr a;
    a.shape = shape;
    int64_t n = 1;
    for (int d : shape) n *= d;
    a.v.resize(n);
    FILE* f = fopen(path, "rb");
    if (!f || fread(a.v.data(), 4, n, f) != (size_t)n) die("cannot read arr");
    fclose(f);
    return a;
}

static void write_arr(const char* path, const Arr& a) {
    FILE* f = fopen(path, "wb");
    fwrite(a.v.data(), 4, a.size(), f);
    fclose(f);
}

struct WinOut {
    std::vector<float> stems;   // (nsrc*ch) x window, denormalized
    int64_t start = 0;
    bool first = false, last_pad = false;
};

int main(int argc, char** argv) {
    if (argc >= 2 && !strcmp(argv[1], "--self-test")) {
        int stall_every = 0, stall_ms = 0;
        for (int i = 3; i < argc; i++) {
            if (!strcmp(argv[i], "--stall-every") && i + 1 < argc) stall_every = atoi(argv[++i]);
            else if (!strcmp(argv[i], "--stall-ms") && i + 1 < argc) stall_ms = atoi(argv[++i]);
        }
        return run_self_test(argc >= 3 ? atof(argv[2]) : 0.5, stall_every, stall_ms);
    }
    if (argc >= 2 && !strcmp(argv[1], "--check-resampler")) return check_resampler();
    if (argc >= 2 && !strcmp(argv[1], "--stream")) {
        std::string wdir;
        int T = 64, N = 32;
        double margin = 0.9;
        for (int i = 2; i < argc; i++) {
            if (!strcmp(argv[i], "--weights") && i + 1 < argc) wdir = argv[++i];
            else if (!strcmp(argv[i], "--ctx-frames") && i + 1 < argc) T = atoi(argv[++i]);
            else if (!strcmp(argv[i], "--emit-frames") && i + 1 < argc) N = atoi(argv[++i]);
            else if (!strcmp(argv[i], "--margin-sec") && i + 1 < argc) margin = atof(argv[++i]);
        }
        if (wdir.empty()) {
            if (const char* e = getenv("SONICANVAS_SEPARATOR_WEIGHTS")) wdir = e;
        }
        if (wdir.empty()) { stream_fail("--weights or SONICANVAS_SEPARATOR_WEIGHTS required"); return 1; }
        return run_stream(wdir, T, N, margin);
    }
    if (argc >= 2 && !strcmp(argv[1], "--check-lstm")) {
        Model model(getenv("SCRATCH_WDIR") ? getenv("SCRATCH_WDIR") : "pretrained/scnet_scratch");
        const int M = 3, S = 6, In = 5, H = 4;
        Arr x;
        x.shape = {S, M, In};   // seq-major, rows (s*M + m)
        x.v.resize((int64_t)S * M * In);
        {
            FILE* f = fopen("/tmp/lstm_x.npy", "rb");
            // quick .npy float32 2D-ish loader: skip 128-byte header (torch saves <2MB unpadded)
            fseek(f, 128, SEEK_SET);
            std::vector<float> raw((size_t)M * S * In);
            fread(raw.data(), 4, raw.size(), f);
            fclose(f);
            for (int m = 0; m < M; m++)
                for (int s0 = 0; s0 < S; s0++)
                    for (int c = 0; c < In; c++)
                        x.v[((int64_t)s0 * M + m) * In + c] = raw[(m * S + s0) * In + c];
        }
        auto loadw = [&](const char* name, std::vector<float>& v) {
            FILE* f = fopen(("/tmp/lstm_" + std::string(name) + ".npy").c_str(), "rb");
            fseek(f, 128, SEEK_SET);
            v.resize(4096);
            size_t n = fread(v.data(), 4, 4096, f);
            v.resize(n);
            fclose(f);
        };
        std::vector<float> wih, whh, bih, bhh, wihb, whhb, bihb, bhhb, ref;
        loadw("weight_ih_l0", wih); loadw("weight_hh_l0", whh);
        loadw("bias_ih_l0", bih); loadw("bias_hh_l0", bhh);
        loadw("weight_ih_l0_reverse", wihb); loadw("weight_hh_l0_reverse", whhb);
        loadw("bias_ih_l0_reverse", bihb); loadw("bias_hh_l0_reverse", bhhb);
        loadw("out", ref);
        Arr out;
        out.shape = {S, M, 2 * H};
        out.v.assign((int64_t)S * M * 2 * H, 0.f);
        std::vector<float> wcat((size_t)8 * H * In);
        memcpy(wcat.data(), wih.data(), (size_t)4 * H * In * 4);
        memcpy(wcat.data() + (size_t)4 * H * In, wihb.data(), (size_t)4 * H * In * 4);
        PackedB wc = pack_b(wcat.data(), 8 * H, In);
        PackedB wf = pack_b(whh.data(), 4 * H, H);
        PackedB wb = pack_b(whhb.data(), 4 * H, H);
        bilstm2(x.v.data(), In, wc, wf, wb, bih.data(), bhh.data(),
                bihb.data(), bhhb.data(), S, M, In, H, out.v.data());
        double e = 0, r = 0;
        int bad = -1;
        std::vector<float> refT((size_t)S * M * 2 * H);
        for (int m = 0; m < M; m++)          // ref is (M, S, 2H) batch-major
            for (int t = 0; t < S; t++)
                memcpy(refT.data() + ((size_t)t * M + m) * 2 * H,
                       ref.data() + ((size_t)m * S + t) * 2 * H, (size_t)2 * H * 4);
        for (int64_t i = 0; i < (int64_t)S * M * 2 * H; i++) {
            double d = out.v[i] - refT[i];
            if (fabs(d) > 1e-4 && bad < 0) bad = (int)i;
            e += d * d; r += (double)refT[i] * refT[i];
        }
        printf("lstm check: SNR %.1f dB, first bad idx %d (S=%d M=%d H=%d 2H=%d)\n",
               10 * log10(r / e), bad, S, M, H, 2 * H);
        if (bad >= 0) {
            int t = bad / (M * 2 * H);
            printf("bad at t=%d: mine %f ref %f\n", t, out.v[bad], refT[bad]);
        }
        return 0;
    }
    if (argc >= 2 && !strcmp(argv[1], "--check-stages")) {
        Model model(getenv("SCRATCH_WDIR") ? getenv("SCRATCH_WDIR") : "pretrained/scnet_scratch");
        int TT = (int)(fs::file_size("/tmp/scratch_ref/spec_in.bin") / 4 / 2049 / 4);
        Arr spec = read_arr("/tmp/scratch_ref/spec_in.bin", {4, 2049, TT});
        Arr est;
        Prof::get().begin();
        model.forward_spec(spec, est);
        Prof::get().end();
        Prof::get().dump();
        write_arr("/tmp/scratch_est.bin", est);
        printf("est (%d,%d,%d) written; compare with /tmp/scratch_ref/est_spec.bin\n",
               est.shape[0], est.shape[1], est.shape[2]);
        return 0;
    }
    if (argc < 4) {
        fprintf(stderr, "usage: %s <weights_dir> input.wav out_dir [--overlap 2] "
                        "[--sessions 2] [--pipeline T N] | --check-stages\n", argv[0]);
        return 1;
    }
    for (int i = 4; i + 2 < argc; i++) {
        if (!strcmp(argv[i], "--pipeline"))
            return run_pipeline(argv[1], argv[2], argv[3], atoi(argv[i + 1]), atoi(argv[i + 2]));
    }
    std::string wdir = argv[1], in_path = argv[2], out_dir = argv[3];
    int overlap = 2, sessions = 2, threads = 8, window = 485100, nfft = 4096, hop = 1024;
    std::vector<char*> rest(argv + 4, argv + argc);
    for (size_t i = 0; i + 1 < rest.size(); i += 2) {
        std::string k = rest[i];
        int v = atoi(rest[i + 1]);
        if (k == "--overlap") overlap = v;
        else if (k == "--sessions") sessions = v;
        else if (k == "--threads") threads = v;
        else if (k == "--window") window = v;
    }
    if (overlap < 1) overlap = 1;
    const int ch = 2, nsrc = 4, fade = window / 10, step = window / overlap;
    int even_pad = hop - window % hop;
    if ((window + even_pad) / hop % 2 == 0) even_pad += hop;
    const int T = (window + even_pad) / hop + 1, Fr = nfft / 2 + 1;
    const int seg_len = window + even_pad;

    Wav w = read_wav(in_path);
    if (w.channels == 1) {
        std::vector<float> st(w.inter.size() * 2);
        for (size_t i = 0; i < w.inter.size(); i++) st[2 * i] = st[2 * i + 1] = w.inter[i];
        w.inter = std::move(st);
    }
    const int64_t L = (int64_t)w.inter.size() / 2;
    fprintf(stderr, "input %.2fs @ %d Hz | scratch backend | %d sessions\n",
            L / 44100.0, w.sr, sessions);

    std::vector<float> mix((size_t)L * 2);
    for (int64_t i = 0; i < L; i++) { mix[i] = w.inter[2 * i]; mix[L + i] = w.inter[2 * i + 1]; }
    std::vector<float> win_arr(window, 1.0f);
    for (int i = 0; i < fade; i++) win_arr[i] = (float)i / (fade - 1);
    for (int i = 0; i < fade; i++) win_arr[window - fade + i] = 1.0f - (float)i / (fade - 1);

    std::vector<int64_t> starts;
    for (int64_t s0 = 0; s0 < L; s0 += step) starts.push_back(s0);
    const int n_win = (int)starts.size();
    std::vector<WinOut> results(n_win);
    std::vector<int> ready(n_win, 0);
    std::mutex mu;
    std::condition_variable cv_work, cv_done;
    int next_job = 0;
    bool stop = false;
    const int64_t acc_len = std::max<int64_t>(L, starts.back() + window);
    std::vector<float> acc((size_t)nsrc * ch * acc_len), counter((size_t)acc_len);

    std::vector<Model*> models(sessions);
    for (auto& m : models) m = new Model(wdir);

    auto worker = [&](int wid) {
        Stft stft(nfft, hop);
        Model& model = *models[wid];
        std::vector<float> seg(ch * seg_len), wave(seg_len), env(seg_len);
        std::vector<float> spec((size_t)ch * 2 * Fr * T);
        for (;;) {
            int idx;
            {
                std::unique_lock<std::mutex> lk(mu);
                cv_work.wait(lk, [&] { return stop || next_job < n_win; });
                if (stop && next_job >= n_win) return;
                idx = next_job++;
            }
            const int64_t ws = starts[idx];
            const bool pad = ws + window > L;
            for (int c = 0; c < ch; c++) {
                float* dst = seg.data() + (size_t)c * seg_len;
                memset(dst, 0, (size_t)seg_len * 4);
                int64_t n = std::min<int64_t>(window, L - ws);
                if (n > 0) memcpy(dst, mix.data() + (size_t)c * L + ws, (size_t)n * 4);
            }
            double sum = 0;
            for (int i = 0; i < window; i++) sum += 0.5 * (seg[i] + seg[(size_t)seg_len + i]);
            const double mean = sum / window;
            double var = 0;
            for (int i = 0; i < window; i++) {
                double d = 0.5 * (seg[i] + seg[(size_t)seg_len + i]) - mean;
                var += d * d;
            }
            const double sd = sqrt(var / window);
            const bool do_norm = sd > 1e-4;
            if (do_norm) {
                const float m = (float)mean, s0 = (float)sd;
                for (auto& v : seg) v = (v - m) / s0;
            }
            const float* xp[2] = {seg.data(), seg.data() + seg_len};
            for (int c = 0; c < ch; c++)
                stft.forward_ch(xp[c], seg_len, spec.data() + (size_t)(2 * c) * Fr * T);
            Arr sa;
            sa.shape = {ch * 2, Fr, T};
            sa.v = spec;  // copy in, forward_spec may shuffle
            Arr est;
            model.forward_spec(sa, est);
            stft.compute_env(T, seg_len, env.data());
            WinOut& r = results[idx];
            r.stems.resize((size_t)nsrc * ch * window);
            r.start = ws;
            r.first = (idx == 0);
            r.last_pad = pad;
            for (int s1 = 0; s1 < nsrc * ch; s1++) {
                stft.inverse_ch(est.v.data() + (size_t)s1 * 2 * Fr * T, T, seg_len, wave.data(), env.data());
                memcpy(r.stems.data() + (size_t)s1 * window, wave.data(), (size_t)window * 4);
            }
            if (do_norm) {
                const float m = (float)mean, s0 = (float)sd;
                for (auto& v : r.stems) v = v * s0 + m;
            }
            {
                std::lock_guard<std::mutex> lk(mu);
                ready[idx] = 1;
                cv_done.notify_one();
            }
        }
    };
    std::vector<std::thread> pool_w;
    for (int i = 0; i < sessions; i++) pool_w.emplace_back(worker, i);

    auto wall0 = std::chrono::steady_clock::now();
    {
        std::unique_lock<std::mutex> lk(mu);
        cv_work.notify_all();
        for (int next_acc = 0; next_acc < n_win; next_acc++) {
            cv_done.wait(lk, [&] { return ready[next_acc]; });
            const WinOut& r = results[next_acc];
            std::vector<float> warr = win_arr;
            if (r.first) for (int i = 0; i < fade; i++) warr[i] = 1.0f;
            if (r.last_pad) for (int i = 0; i < fade; i++) warr[window - fade + i] = 1.0f;
            for (int k = 0; k < nsrc * ch; k++) {
                const float* src = r.stems.data() + (size_t)k * window;
                float* dst = acc.data() + (size_t)k * acc_len + r.start;
                for (int i = 0; i < window; i++) dst[i] += src[i] * warr[i];
            }
            float* cnt = counter.data() + r.start;
            for (int i = 0; i < window; i++) cnt[i] += warr[i];
            results[next_acc].stems.clear();
            results[next_acc].stems.shrink_to_fit();
        }
        stop = true;
        cv_work.notify_all();
    }
    for (auto& t : pool_w) t.join();
    for (int k = 0; k < nsrc * ch; k++)
        for (size_t i = 0; i < counter.size(); i++)
            if (counter[i] > 1e-8f) acc[(size_t)k * acc_len + i] /= counter[i];

    double secs = std::chrono::duration<double>(std::chrono::steady_clock::now() - wall0).count();
    fprintf(stderr, "processed %.1fs audio in %.1fs -> %.2fx realtime (%d windows)\n",
            L / 44100.0, secs, secs / (L / 44100.0), n_win);

    fs::create_directories(out_dir);
    const char* names[4] = {"drums", "bass", "other", "vocals"};
    std::string base = fs::path(in_path).stem().string();
    std::vector<float> inter((size_t)L * 2);
    for (int s2 = 0; s2 < nsrc; s2++) {
        for (int64_t i = 0; i < L; i++) {
            inter[2 * i] = acc[((size_t)(s2 * ch)) * acc_len + i];
            inter[2 * i + 1] = acc[((size_t)(s2 * ch + 1)) * acc_len + i];
        }
        std::string p0 = out_dir + "/" + base + "_" + names[s2] + ".wav";
        write_wav_f32(p0, inter.data(), 2, inter.size(), 44100);
        fprintf(stderr, "saved %s\n", p0.c_str());
    }
    return 0;
}
