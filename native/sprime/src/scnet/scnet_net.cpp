// scnet_net.cpp — plain SCNet (starrytong) Sechet pass engine.
//
// Vendored from ~/scnet_port/scnet_scratch.cpp (scnet_port git 801f7e9):
// dependency-free SCNet inference (C++17) on Apple Accelerate (cblas_sgemm +
// vDSP + vecLib vector math), spectral core from scratch.  Carved for the
// Separatit engine: manifest weights -> GGUF (scnet_net.h), the five-thread
// --pipeline driver -> a serial stage0..4 pass, file/WAV/main removed.
// Validation: scnet_abi_check vs SCRATCH_PREFILL references built with
// scnet_scratch --pipeline (see engine/tools + README of the branch).
//
// Build: see engine/CMakeLists.txt (Apple only, -framework Accelerate).

#include "scnet_net.h"
#include "scnet_common.h"
#include "gguf_min.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <exception>
#include <filesystem>
#include <functional>
#if defined(__x86_64__) || defined(_M_X64)
#define SCNET_X86 1
#include <immintrin.h>
#else
#include <arm_neon.h>
#endif
#include <map>
#include <stdexcept>
#include <mutex>
#include <string>
#include <thread>

namespace fs = std::filesystem;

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
        Prof::get().bump(k);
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
        int* remain;
        std::exception_ptr* error;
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
            return (int)std::clamp(std::thread::hardware_concurrency(), 1u, 8u);
        }();
        return n;
    }

    void execute(const Chunk& c) {
        std::exception_ptr error;
        ++tpool_depth;
        try { (*c.fn)(c.b, c.e); }
        catch (...) { error = std::current_exception(); }
        --tpool_depth;
        std::lock_guard<std::mutex> lock(mu);
        if (error && !*c.error) *c.error = error;
        --*c.remain;
        cv.notify_all();
    }

    void worker_loop() {
        for (;;) {
            Chunk c;
            {
                std::unique_lock<std::mutex> lock(mu);
                cv.wait(lock, [&] { return stop || !q.empty(); });
                if (stop && q.empty()) return;
                c = q.front();
                q.pop_front();
            }
            execute(c);
        }
    }

    Pool() {
        try {
            for (int i = 1; i < nworker(); ++i) th.emplace_back(&Pool::worker_loop, this);
        } catch (...) { shutdown(); throw; }
    }
    void shutdown() {
        { std::lock_guard<std::mutex> lock(mu); stop = true; }
        cv.notify_all();
        for (auto& worker : th) worker.join();
    }
    ~Pool() { shutdown(); }

};

// Each instance owns its worker pool. A pass can run on the loader thread
// during warmup or on the stream worker during playback.
static thread_local Pool* current_pool = nullptr;
struct UsePool {
    Pool* previous = current_pool;
    explicit UsePool(Pool& p) { current_pool = &p; }
    ~UsePool() { current_pool = previous; }
};

// run fn(begin, end) over [0, n) on the pool; falls back to serial when
// called from inside a pool chunk (nested), n is trivial, or the pool is
// single-worker (avoids queue round-trips on the SCRATCH_WORKERS=1 path)
static void parfor(int n, const std::function<void(int, int)>& fn) {
    if (n <= 1 || tpool_depth || !current_pool || Pool::nworker() <= 1) { fn(0, n); return; }
    Pool& p = *current_pool;
    int nch = std::min(Pool::nworker(), n);
    int chunk = (n + nch - 1) / nch;
    int remain = 0;
    std::exception_ptr error;
    {
        std::lock_guard<std::mutex> lk(p.mu);
        for (int b = 0; b < n; b += chunk) {
            int e = std::min(n, b + chunk);
            p.q.push_back({&fn, b, e, &remain, &error});
            ++remain;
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
        p.execute(c);
    }
    std::unique_lock<std::mutex> lk(p.mu);
    p.cv.wait(lk, [&] { return remain == 0; });
    if (error) std::rethrow_exception(error);
}

// size-only resize: vector::resize zero-fills the new tail; every pooled
// buffer below is fully overwritten by its producer, so skip the memset
static void resize_once(std::vector<float>& v, size_t n) {
    if (v.size() != n) v.resize(n);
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

[[noreturn]] static void die(const char* m) { throw std::runtime_error(m); }

// GGUF-backed weight store (scripts/export_scnet_gguf.py): raw manifest
// tensor names, all F32.  m[] carries C-order shapes for the packers — ggml
// stores the reverse order; tensor data pointers live in the moved File's
// buffer (vector move keeps the heap block).
struct Weights {
    gguf_min::File f;
    std::map<std::string, Arr> m;
    std::map<std::string, const float*> p;

    explicit Weights(gguf_min::File&& file) : f(std::move(file)) {
        for (auto& t : f.tensors_) {
            Arr a;
            a.shape.assign(t.shape.rbegin(), t.shape.rend());  // ggml -> C order
            m[t.name] = a;
            p[t.name] = t.data;
        }
    }
    const float* operator[](const std::string& name) const {
        auto it = p.find(name);
        if (it == p.end()) throw std::runtime_error("missing SCNet weight: " + name);
        return it->second;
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
// On arm64 (Apple Silicon) the AVX2 microkernel is unavailable and Apple's
// AMX-backed cblas wins: pack_b keeps a private copy of the row-major
// matrix in `raw` and both kernels dispatch to cblas (+ a deinterleave for
// the gate planes). t is empty there and the "tiles" argument of
// gemm_nt_packed_gates is the raw (N, K) pointer.
struct PackedB {
    std::vector<float> t;  // [ceil(N/16)][K][16]  (x86-64 only)
    std::vector<float> raw_store;  // arm64: private row-major copy
    const float* raw = nullptr;
    // arm64 NN path: (K, N) transposed copy — cblas NN beats NT by up to
    // 1.44x on the LSTM shapes (M6-measured); ldbT is its row stride
    // Windows uses this view for the batched input projection.
    std::vector<float> rawT_store;
    const float* rawT = nullptr;
    int ldbT = 0;
    int N = 0, K = 0;
};

static PackedB pack_b(const float* B, int N, int K, bool lstm_weights = false) {
    // B row-major (N, K) — e.g. a torch weight (Out, In); the packed tile for
    // 16 output columns holds each K-run of those columns contiguously.
    PackedB p;
    p.N = N;
    p.K = K;
#ifdef SCNET_X86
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
#else
    // B may point at a temporary (the LSTM's concatenated wcat), so own a copy
    p.raw_store.assign(B, B + (int64_t)N * K);
    p.raw = p.raw_store.data();
#endif
#ifdef SCNET_X86
#ifndef SCNET_OPENBLAS
    return p;
#else
    if (!lstm_weights) return p;
#endif
#endif
    p.rawT_store.assign((int64_t)N * K, 0.f);
    for (int n = 0; n < N; n++)
        for (int k = 0; k < K; k++) p.rawT_store[(int64_t)k * N + n] = B[(int64_t)n * K + k];
    p.rawT = p.rawT_store.data();
    p.ldbT = N;
    return p;
}

// C (M,N) = A (M,K) @ Bp^T (+C when zero==false). A row stride lda.
static void gemm_nt_packed_t(const float* A, int lda, const float* tiles, float* C, int ldc,
                              int M, int N, int K, bool zero) {
#ifndef SCNET_X86
    // arm64: `tiles` is the raw row-major (N, K) matrix (see pack_b);
    // Apple's AMX-backed cblas replaces the AVX2 microkernel
    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, M, N, K, 1.f,
                A, lda, tiles, K, zero ? 0.f : 1.f, C, ldc);
}
#else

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
                        // k+4 > kn: advance past this pair before breaking, or
                        // the tail loop below would add k and k+1 a second time
                        // (any K % 4 == 3 — e.g. feature_conv inverse K = 239)
                        if (k + 4 > kn) { k += 2; break; }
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
#endif

#if defined(SCNET_X86) && defined(SCNET_OPENBLAS)
// A small hidden-state batch multiplies the same weight matrix at every time step.
// Six rows by sixteen gates keep twelve partial sums in AVX2 registers.
static void lstm_recurrent_gemm(const float* previous, const PackedB& weights, float* gates,
                                int rows, int hidden) {
    const int width = weights.N;
    const int stride = 2 * hidden;  // forward/backward hidden states are interleaved
    if (width % 16 != 0) {
        gemm_nt_packed_t(previous, stride, weights.t.data(), gates, width, rows, width, hidden, true);
        return;
    }
    const int full_rows = rows - rows % 6;
    for (int col = 0; col < width; col += 16) {
        const float* tile = weights.t.data() + size_t(col) * hidden;
        for (int row = 0; row < full_rows; row += 6) {
            const float* src = previous + row * stride;
            __m256 low[6]{}, high[6]{};
            for (int k = 0; k < hidden; ++k) {
                const __m256 w0 = _mm256_loadu_ps(tile + k * 16);
                const __m256 w1 = _mm256_loadu_ps(tile + k * 16 + 8);
                for (int r = 0; r < 6; ++r) {
                    const __m256 x = _mm256_broadcast_ss(src + r * stride + k);
                    low[r] = _mm256_fmadd_ps(x, w0, low[r]);
                    high[r] = _mm256_fmadd_ps(x, w1, high[r]);
                }
            }
            for (int r = 0; r < 6; ++r) {
                float* dst = gates + (row + r) * width + col;
                _mm256_storeu_ps(dst, low[r]);
                _mm256_storeu_ps(dst + 8, high[r]);
            }
        }
    }
    if (full_rows < rows)
        gemm_nt_packed_t(previous + full_rows * stride, stride, weights.t.data(), gates + full_rows * width,
                         width, rows - full_rows, width, hidden, true);
}
#endif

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
                                 const float* bih = nullptr, const float* bhh = nullptr,
                                 int ldbNN = 0) {
#ifndef SCNET_X86
    // arm64: `tiles` is the raw row-major (N=4H, K) matrix (see pack_b).
    // One AMX cblas NT GEMM into an interleaved (M, 4H) scratch, then a
    // deinterleave pass writes the gate planes, folding the bias sum on the
    // zero=true store (same semantics as the x86-64 tile kernel).
    static thread_local std::vector<float> zint;
    if ((int64_t)zint.size() < (int64_t)M * N) zint.resize((int64_t)M * N);
    if (ldbNN > 0)  // pre-transposed B (K, N): cblas NN (up to 1.44x NT)
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, M, N, K, 1.f,
                    A, lda, tiles, ldbNN, 0.f, zint.data(), N);
    else
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans, M, N, K, 1.f,
                    A, lda, tiles, K, 0.f, zint.data(), N);
    for (int m = 0; m < M; m++) {
        const float* zr = zint.data() + (int64_t)m * N;
        for (int g = 0; g < 4; g++) {
            float* d = zg[g] + (int64_t)m * H;
            const float* zg_ = zr + (size_t)g * H;
            if (zero) {
                if (bih) {
                    const float* b1 = bih + (size_t)g * H;
                    const float* b2 = bhh + (size_t)g * H;
                    for (int j = 0; j < H; j++) d[j] = zg_[j] + b1[j] + b2[j];
                } else {
                    for (int j = 0; j < H; j++) d[j] = zg_[j];
                }
            } else {
                for (int j = 0; j < H; j++) d[j] += zg_[j];
            }
        }
    }
}
#else  // x86-64 tile microkernel
    const int n16all = (N + 15) / 16;
    if (!tiles) {
        throw std::runtime_error("missing SCNet LSTM gate weights");
    }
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
#endif  // __x86_64__

// platform-neutral pointer into a PackedB (tiles on x86-64, raw on arm64);
// slicing by whole rows works for both layouts (see the wcat note in pack_b)
static inline const float* pb_data(const PackedB& p) {
#ifdef SCNET_X86
    return p.t.data();
#else
    return p.raw;
#endif
}

static void gemm_nt_packed(const float* A, int lda, const PackedB& Bp, float* C, int ldc, int M,
                           int N, int K, bool zero) {
    gemm_nt_packed_t(A, lda, pb_data(Bp), C, ldc, M, N, K, zero);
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

#ifndef SCNET_X86
inline float32x4_t vexp2w(float32x4_t w) {
    // e^u for u = w/loge2: caller pre-folds u*log2e (and sign / 2x factors) into w.
    // k = round(w); r = (w-k)*ln2 in [-ln2/2, ln2/2]; e^u = 2^k * e^r.
    // (w-domain reduction is safe: sigmoid/tanh sensitivity decays like e^-|u|
    //  while ulp(w) only grows linearly, so the extra rounding stays ~1e-8.)
    const float32x4_t ln2 = vdupq_n_f32(0.6931471805599453f);
    int32x4_t   ki = vcvtnq_s32_f32(w);
    float32x4_t kf = vcvtq_f32_s32(ki);
    float32x4_t r  = vmulq_f32(vsubq_f32(w, kf), ln2);
    // Estrin, degree 5 Taylor (1/n!); truncation ~2.5e-6 rel on |r| <= ln2/2
    // — 6x tighter than the single-Newton reciprocal already in use, and two
    // FMAs cheaper than the old degree-7 form
    float32x4_t r2 = vmulq_f32(r, r);
    float32x4_t t0 = vfmaq_f32(vdupq_n_f32(1.0f), r, vdupq_n_f32(1.0f));  // 1 + r
    float32x4_t t1 = vfmaq_f32(vdupq_n_f32(5.0e-1f), r,
                               vdupq_n_f32(1.6666666666666667e-1f));  // c2 + c3 r
    float32x4_t t2 =
        vfmaq_f32(vdupq_n_f32(4.1666666666666667e-2f), r,
                  vdupq_n_f32(8.3333333333333333e-3f));  // c4 + c5 r
    float32x4_t p = vfmaq_f32(t1, r2, t2);
    p = vfmaq_f32(t0, r2, p);
    float32x4_t scale =
        vreinterpretq_f32_s32(vshlq_n_s32(vaddq_s32(ki, vdupq_n_s32(127)), 23));
    return vmulq_f32(p, scale);
}

// one Newton step (~16 bits) instead of two (~1 ulp): sigmoid/tanh outputs
// stay within ~1.5e-5, end-to-end stems within ~79 dB of the two-step build
// and the one-window rms is unchanged; ~3 ms/window faster. SCRATCH_RECIP2
// restores the second step.
inline float32x4_t vrecip4(float32x4_t d) {
    static const bool recip2 = getenv("SCRATCH_RECIP2") != nullptr;
    float32x4_t y = vrecpeq_f32(d);
    y = vmulq_f32(y, vrecpsq_f32(d, y));  // ~16 bits
    if (recip2)
        y = vmulq_f32(y, vrecpsq_f32(d, y));  // ~1 ulp
    return y;
}

#endif

#ifndef SCNET_X86
inline float32x4_t vsigmoid4(float32x4_t x) {
    const float32x4_t lim = vdupq_n_f32(20.0f);
    const float32x4_t one = vdupq_n_f32(1.0f);
    x = vminq_f32(vmaxq_f32(x, vnegq_f32(lim)), lim);
    // w = -x * log2e (folds the negation and the log2e multiply into one op)
    float32x4_t w = vmulq_n_f32(x, -1.4426950408889634f);
    return vrecip4(vaddq_f32(vexp2w(w), one));  // 1/(1 + e^-x)
}

// fused a*sigmoid(b) elementwise (GLU halves): one pass, one read of each
// half — the sigmoid_ + vDSP_vmul pair streamed both halves twice
static void glu_neon(const float* a, const float* b, float* d, int64_t n) {
    int64_t i = 0;
    for (; i + 16 <= n; i += 16) {
        for (int k = 0; k < 16; k += 4)
            vst1q_f32(d + i + k, vmulq_f32(vld1q_f32(a + i + k), vsigmoid4(vld1q_f32(b + i + k))));
    }
    for (; i + 4 <= n; i += 4)
        vst1q_f32(d + i, vmulq_f32(vld1q_f32(a + i), vsigmoid4(vld1q_f32(b + i))));
    for (; i < n; i++) d[i] = a[i] * (0.5f * tanhf(0.5f * b[i]) + 0.5f);
}
#endif  // !__x86_64__

// gelu(x) = 0.5 x (1 + erf(x/sqrt(2))); erf via Abramowitz-Stegun 7.1.26
// (|eps| <= 1.5e-7). arm64: fully vectorized on the fused-act 2^w exp and
// reciprocal kernel (the vvexpf + per-element scalar divide form ran 5x
// slower on the 17M-element mask head).
static void gelu_(float* y, int64_t n) {
#ifndef SCNET_X86
    const float32x4_t c1 = vdupq_n_f32(0.254829592f), c2 = vdupq_n_f32(-0.284496736f);
    const float32x4_t c3 = vdupq_n_f32(1.421413741f), c4 = vdupq_n_f32(-1.453152027f);
    const float32x4_t c5 = vdupq_n_f32(1.061405429f), cp = vdupq_n_f32(0.3275911f);
    const float32x4_t one = vdupq_n_f32(1.f), half = vdupq_n_f32(0.5f);
    const float32x4_t nl2e = vdupq_n_f32(-1.4426950408889634f);
    const int32x4_t sgnmask = vdupq_n_s32((int32_t)0x80000000);
    // degree-5 exp: the A-S erf poly only needs ~1e-6 on e^{-a^2} (|a| <=
    // ~3.5 matters; beyond, erf saturates), two fewer FMAs than the act path
    auto gexp2w = [&](float32x4_t w) -> float32x4_t {
        const float32x4_t ln2 = vdupq_n_f32(0.6931471805599453f);
        int32x4_t ki = vcvtnq_s32_f32(w);
        float32x4_t r = vmulq_f32(vsubq_f32(w, vcvtq_f32_s32(ki)), ln2);
        float32x4_t r2 = vmulq_f32(r, r);
        float32x4_t t0 = vfmaq_f32(vdupq_n_f32(1.0f), r, vdupq_n_f32(1.0f));
        float32x4_t t1 = vfmaq_f32(vdupq_n_f32(0.5f), r, vdupq_n_f32(1.6666666666666667e-1f));
        float32x4_t t2 = vfmaq_f32(vdupq_n_f32(4.1666666666666667e-2f), r,
                                   vdupq_n_f32(8.3333333333333333e-3f));
        float32x4_t p = vfmaq_f32(t1, r2, t2);
        p = vfmaq_f32(t0, r2, p);
        float32x4_t scale =
            vreinterpretq_f32_s32(vshlq_n_s32(vaddq_s32(ki, vdupq_n_s32(127)), 23));
        return vmulq_f32(p, scale);
    };
    int64_t i = 0;
    for (; i + 4 <= n; i += 4) {
        float32x4_t x = vld1q_f32(y + i);
        float32x4_t a = vmulq_n_f32(vabsq_f32(x), 0.70710678f);
        float32x4_t w = vmulq_f32(vmulq_f32(a, a), nl2e);       // -a^2 log2 e
        // erf input is unbounded (unlike the LSTM gates): clamp the exponent
        // so 2^w stays normal — e underflows to 0 and erf saturates to 1
        w = vmaxq_f32(w, vdupq_n_f32(-125.f));
        float32x4_t e = gexp2w(w);
        float32x4_t t = vrecip4(vfmaq_f32(one, cp, a));         // 1/(1 + p a)
        float32x4_t poly = vfmaq_f32(c4, t, c5);
        poly = vfmaq_f32(c3, t, poly);
        poly = vfmaq_f32(c2, t, poly);
        poly = vfmaq_f32(c1, t, poly);
        poly = vmulq_f32(t, poly);
        float32x4_t erf = vfmsq_f32(one, e, poly);              // 1 - e poly
        int32x4_t sgn = vandq_s32(vreinterpretq_s32_f32(x), sgnmask);
        erf = vreinterpretq_f32_s32(veorq_s32(vreinterpretq_s32_f32(erf), sgn));
        vst1q_f32(y + i, vmulq_f32(vmulq_f32(half, x), vaddq_f32(one, erf)));
    }
    for (; i < n; i++) {
        float x = y[i], a = fabsf(x) * 0.70710678f, e = -a * a;
        float t = 1.f / (1.f + 0.3275911f * a);
        float pv = t * (0.254829592f + t * (-0.284496736f + t * (1.421413741f + t * (-1.453152027f + t * 1.061405429f))));
        float erf = 1.f - pv * expf(e);
        y[i] = 0.5f * x * (1.f + (x < 0 ? -erf : erf));
    }
#else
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
#endif
}

#ifndef SCNET_X86
// swish(x) = x * sigmoid(x), single NEON pass on the act-kernel sigmoid
static void swish_neon(float* y, int64_t n) {
    int64_t i = 0;
    for (; i + 8 <= n; i += 8) {
        float32x4_t a = vld1q_f32(y + i), b = vld1q_f32(y + i + 4);
        vst1q_f32(y + i, vmulq_f32(a, vsigmoid4(a)));
        vst1q_f32(y + i + 4, vmulq_f32(b, vsigmoid4(b)));
    }
    for (; i + 4 <= n; i += 4) {
        float32x4_t a = vld1q_f32(y + i);
        vst1q_f32(y + i, vmulq_f32(a, vsigmoid4(a)));
    }
    for (; i < n; i++) y[i] = y[i] / (1.f + expf(-y[i]));
}
#endif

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
#ifndef SCNET_X86
        // NEON single pass over shifted data: a prefix mean (4k floats,
        // pairwise-reduced) removes the E[x^2]-mean^2 cancellation, then 8
        // float32 lanes accumulate sum and sum-of-squares of (x - m0).
        float m0 = 0.f;
        {
            const int64_t np = std::min<int64_t>(per, 4096);
            float32x4_t a0 = vdupq_n_f32(0), a1 = vdupq_n_f32(0);
            int64_t i = 0;
            for (; i + 8 <= np; i += 8) {
                a0 = vaddq_f32(a0, vld1q_f32(p + i));
                a1 = vaddq_f32(a1, vld1q_f32(p + i + 4));
            }
            float t = vaddvq_f32(vaddq_f32(a0, a1));
            for (; i < np; i++) t += p[i];
            m0 = t / (float)np;
        }
        float32x4_t s0 = vdupq_n_f32(0), s1 = vdupq_n_f32(0), s2 = vdupq_n_f32(0), s3 = vdupq_n_f32(0);
        float32x4_t q0 = vdupq_n_f32(0), q1 = vdupq_n_f32(0), q2 = vdupq_n_f32(0), q3 = vdupq_n_f32(0);
        float32x4_t vm0 = vdupq_n_f32(m0);
        int64_t i = 0;
        for (; i + 16 <= per; i += 16) {
            float32x4_t a = vsubq_f32(vld1q_f32(p + i), vm0);
            float32x4_t b = vsubq_f32(vld1q_f32(p + i + 4), vm0);
            float32x4_t c = vsubq_f32(vld1q_f32(p + i + 8), vm0);
            float32x4_t d = vsubq_f32(vld1q_f32(p + i + 12), vm0);
            s0 = vaddq_f32(s0, a); q0 = vfmaq_f32(q0, a, a);
            s1 = vaddq_f32(s1, b); q1 = vfmaq_f32(q1, b, b);
            s2 = vaddq_f32(s2, c); q2 = vfmaq_f32(q2, c, c);
            s3 = vaddq_f32(s3, d); q3 = vfmaq_f32(q3, d, d);
        }
        float fs = vaddvq_f32(vaddq_f32(vaddq_f32(s0, s1), vaddq_f32(s2, s3)));
        float fq = vaddvq_f32(vaddq_f32(vaddq_f32(q0, q1), vaddq_f32(q2, q3)));
        double ds = 0, dq = 0;
        for (; i < per; i++) { double a = (double)p[i] - m0; ds += a; dq += a * a; }
        double sum = (double)fs + ds, sq = (double)fq + dq;
        double mean = m0 + sum / per;
        *mean_o = mean;
        *var_o = sq / per - (sum / per) * (sum / per);
#else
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
#endif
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
    Arr y;
    y.shape = {M, Co, Lo};
    y.v.assign((int64_t)M * Co * Lo, 0.f);
    // m-blocked: each (Ci*k, MB*Lo) im2col panel is consumed while L2-resident
    // (the full panel was up to 18 MB and the thin-M GEMM re-streamed it)
    int MB = (int)std::max<int64_t>(1, ((int64_t)1 << 20) / (Ci * k) / Lo);
    if (MB > M) MB = M;
    const int64_t nbmax = (int64_t)MB * Lo;
    float* col = tls_scratch((int64_t)Ci * k * nbmax, 0);
    float* cbuf = tls_scratch((int64_t)Co * nbmax, 3);
    for (int m0 = 0; m0 < M; m0 += MB) {
        const int m1 = std::min(M, m0 + MB);
        const int64_t nb = (int64_t)(m1 - m0) * Lo;
        parfor(Ci * k, [&](int pb, int pe) {
            for (int pid = pb; pid < pe; pid++) {
                int ci = pid / k, kk = pid % k;
                float* dst = col + (int64_t)pid * nb;
                for (int m = m0; m < m1; m++) {
                    float* dm = dst + (int64_t)(m - m0) * Lo;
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
        sgemm_nn(cbuf, w, col, Co, (int)nb, Ci * k);
        parfor(m1 - m0, [&](int mb, int me) {
            for (int mi = mb; mi < me; mi++)
                for (int co = 0; co < Co; co++) {
                    const float* sp = cbuf + (int64_t)co * nb + (int64_t)mi * Lo;
                    float* dp2 = y.v.data() + (int64_t)((m0 + mi) * Co + co) * Lo;
                    if (b) {
                        const float bb = b[co];
                        for (int t = 0; t < Lo; t++) dp2[t] = sp[t] + bb;
                    } else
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
// compute output F-rows [f0, f1) of a pad-1 3x3 conv over (Ci, F, T) into
// y (Co, ycols) at column f0*T — the mask head drives this per F-block so its
// 64-channel intermediate never leaves L2. im2col panels are budget-sized
// (~1M floats) and consumed while L2-resident: the old full im2col buffer was
// 30-155 MB per call (9x the input) and the thin-M GEMM spent most of its
// time streaming it back out of DRAM.
static void conv3x3_range(const Arr& x, int f0, int f1, const float* c3w, int Co, int Ci,
                          float* y, int64_t ycols) {
    const int F = x.shape[1], T = x.shape[2];
    const int64_t K = (int64_t)Ci * 9 + 1;
    const int npl = Ci * 9;
    static const int64_t c3bud = [] {
        const char* e = getenv("SCRATCH_C3BUD");
        return e ? (int64_t)atoll(e) : (int64_t)2 << 20;
    }();
    int FB = (int)std::max<int64_t>(4, c3bud / K / T);
    FB = std::min(FB, f1 - f0);
    const int64_t nbmax = (int64_t)FB * T;
    float* col = tls_scratch(K * nbmax, 0);
    for (int b0 = f0; b0 < f1; b0 += FB) {
        const int b1 = std::min(f1, b0 + FB);
        const int fb = b1 - b0;
        const int64_t nb = (int64_t)fb * T;
        parfor(npl, [&](int pb, int pe) {
            for (int pid = pb; pid < pe; pid++) {
                int ci = pid / 9, df = (pid % 9) / 3, dt = pid % 3;
                const float* xc = x.v.data() + (int64_t)ci * F * T;
                float* dst = col + (int64_t)pid * nb;
                for (int f = b0; f < b1; f++) {
                    int ff = f + df - 1;
                    float* d = dst + (int64_t)(f - b0) * T;
                    if (ff < 0 || ff >= F) { memset(d, 0, (size_t)T * 4); continue; }
                    const float* sc = xc + (int64_t)ff * T;
                    if (dt == 1) memcpy(d, sc, (size_t)T * 4);
                    else if (dt == 0) { d[0] = 0.f; memcpy(d + 1, sc, (size_t)(T - 1) * 4); }
                    else { memcpy(d, sc + 1, (size_t)(T - 1) * 4); d[T - 1] = 0.f; }
                }
            }
        });
        {
            float* ones_pl = col + (int64_t)npl * nb;
            for (int64_t i = 0; i < nb; i++) ones_pl[i] = 1.f;
        }
        // C rows land straight in y's (Co, F, T) layout, ldc = full row
        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, Co, (int)nb, (int)K,
                    1.f, c3w, (int)K, col, (int)nb, 0.f, y + (int64_t)(b0 - f0) * T,
                    (int)ycols);
    }
}

// into-buffer variant: the GEMM panels write every element of y, so the
// caller's pooled buffer only needs sizing (no zero-fill, no realloc churn)
static void conv3x3_into(const Arr& x, const float* c3w, int Co, int Ci, Arr& y) {
    PROF_SCOPE("conv3x3");
    const int F = x.shape[1], T = x.shape[2];
    const int64_t cols = (int64_t)F * T;
    y.shape = {Co, F, T};
    resize_once(y.v, (size_t)Co * cols);
#ifdef SCRATCH_PROF
    double _t0 = prof_now();
#endif
    // A portable GEMM is single-threaded. Give each worker disjoint output
    // rows and its own im2col scratch; Accelerate takes the full range.
    parfor(F, [&](int lo, int hi) {
        conv3x3_range(x, lo, hi, c3w, Co, Ci, y.v.data() + int64_t(lo) * T, cols);
    });
#ifdef SCRATCH_PROF
    Prof::get().add("conv3x3.gather+gemm", prof_now() - _t0);
    Prof::get().bump("conv3x3.gather+gemm");
#endif
}

#ifndef SCNET_X86
// dst(r, s) += src(s, r) with arbitrary row strides — the time-path scatter
static void trans_add_neon4(const float* src, int64_t lds, float* dst, int64_t ldd, int R,
                            int S) {
    for (int r0 = 0; r0 < R; r0 += 4) {
        const int r1 = std::min(4, R - r0);
        for (int s0 = 0; s0 < S; s0 += 4) {
            const int s1 = std::min(4, S - s0);
            if (r1 == 4 && s1 == 4) {
                float32x4_t a = vld1q_f32(src + (int64_t)r0 * lds + s0);
                float32x4_t b = vld1q_f32(src + (int64_t)(r0 + 1) * lds + s0);
                float32x4_t c = vld1q_f32(src + (int64_t)(r0 + 2) * lds + s0);
                float32x4_t d = vld1q_f32(src + (int64_t)(r0 + 3) * lds + s0);
                float32x4x2_t t1 = vzipq_f32(a, c), t2 = vzipq_f32(b, d);
                float32x4x2_t u1 = vzipq_f32(t1.val[0], t2.val[0]);
                float32x4x2_t u2 = vzipq_f32(t1.val[1], t2.val[1]);
                float* d0 = dst + (int64_t)s0 * ldd + r0;
                vst1q_f32(d0, vaddq_f32(vld1q_f32(d0), u1.val[0]));
                float* d1 = dst + (int64_t)(s0 + 1) * ldd + r0;
                vst1q_f32(d1, vaddq_f32(vld1q_f32(d1), u1.val[1]));
                float* d2 = dst + (int64_t)(s0 + 2) * ldd + r0;
                vst1q_f32(d2, vaddq_f32(vld1q_f32(d2), u2.val[0]));
                float* d3 = dst + (int64_t)(s0 + 3) * ldd + r0;
                vst1q_f32(d3, vaddq_f32(vld1q_f32(d3), u2.val[1]));
            } else {
                for (int s = 0; s < s1; s++)
                    for (int r = 0; r < r1; r++)
                        dst[(int64_t)(s0 + s) * ldd + r0 + r] +=
                            src[(int64_t)(r0 + r) * lds + s0 + s];
            }
        }
    }
}
#endif

#ifndef SCNET_X86
// (R, S) slab -> (S, R) with arbitrary row strides (vDSP_mtrans segfaults on
// strides this large). 4x4 NEON blocks; scalar tails.
static void trans_neon4(const float* src, int64_t lds, float* dst, int64_t ldd, int R, int S) {
    for (int r0 = 0; r0 < R; r0 += 4) {
        const int r1 = std::min(4, R - r0);
        for (int s0 = 0; s0 < S; s0 += 4) {
            const int s1 = std::min(4, S - s0);
            if (r1 == 4 && s1 == 4) {
                float32x4_t a = vld1q_f32(src + (int64_t)r0 * lds + s0);
                float32x4_t b = vld1q_f32(src + (int64_t)(r0 + 1) * lds + s0);
                float32x4_t c = vld1q_f32(src + (int64_t)(r0 + 2) * lds + s0);
                float32x4_t d = vld1q_f32(src + (int64_t)(r0 + 3) * lds + s0);
                float32x4x2_t t1 = vzipq_f32(a, c), t2 = vzipq_f32(b, d);
                float32x4x2_t u1 = vzipq_f32(t1.val[0], t2.val[0]);
                float32x4x2_t u2 = vzipq_f32(t1.val[1], t2.val[1]);
                vst1q_f32(dst + (int64_t)s0 * ldd + r0, u1.val[0]);
                vst1q_f32(dst + (int64_t)(s0 + 1) * ldd + r0, u1.val[1]);
                vst1q_f32(dst + (int64_t)(s0 + 2) * ldd + r0, u2.val[0]);
                vst1q_f32(dst + (int64_t)(s0 + 3) * ldd + r0, u2.val[1]);
            } else {
                for (int s = 0; s < s1; s++)
                    for (int r = 0; r < r1; r++)
                        dst[(int64_t)(s0 + s) * ldd + r0 + r] =
                            src[(int64_t)(r0 + r) * lds + s0 + s];
            }
        }
    }
}
#endif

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
// (currently unused; kept for reference)
#ifdef SCNET_X86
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
#endif

// ---- fused NEON LSTM activation (arm64) -------------------------------
// One pass over the 4 gate planes + cell state: i/f/o sigmoid, g tanh via
// w-domain-reduced exp (Estrin degree-7) + 2-step Newton reciprocal;
// validated vs the vDSP reference to 1.9e-6 max abs and ~1.55x faster
// (M6-measured; Apple's vvtanhf is already very fast, hence "only" 1.6x).
#ifndef SCNET_X86
#include <arm_neon.h>
// 1. Fused NEON kernel
// =====================================================================
namespace {

inline float32x4_t vtanh4(float32x4_t x) {
    const float32x4_t lim = vdupq_n_f32(20.0f);
    const float32x4_t one = vdupq_n_f32(1.0f);
    const float32x4_t two = vdupq_n_f32(2.0f);
    x = vminq_f32(vmaxq_f32(x, vnegq_f32(lim)), lim);
    // w = 2|x| * log2e (folds the 2x and the log2e multiply into one op)
    float32x4_t w = vmulq_n_f32(vabsq_f32(x), 2.8853900817779268f);
    float32x4_t d = vaddq_f32(vexp2w(w), one);  // 1 + e^{2|x|}
    float32x4_t t = vfmsq_f32(one, vrecip4(d), two);  // 1 - 2/d
    int32x4_t sgn = vandq_s32(vreinterpretq_s32_f32(x),
                              vdupq_n_s32(static_cast<int32_t>(0x80000000)));
    return vreinterpretq_f32_s32(vorrq_s32(vreinterpretq_s32_f32(t), sgn));
}

template <bool DBG>
void act_step_impl(const float* __restrict zg0, const float* __restrict zg1,
                   const float* __restrict zg2, const float* __restrict zg3,
                   const float* __restrict c_in, float* __restrict c_out,
                   float* __restrict h_out, float* __restrict gi_out,
                   float* __restrict gf_out, float* __restrict gg_out,
                   float* __restrict go_out, int n) {
    int i = 0;
    // 8 groups (32 floats) per iteration: enough independent transcendentals in
    // flight (8x5 chains) to hide fma/reciprocal latency and saturate the SIMD pipes.
    for (; i + 32 <= n; i += 32) {
        float32x4_t z0a = vld1q_f32(zg0 + i),      z0b = vld1q_f32(zg0 + i + 4);
        float32x4_t z0c = vld1q_f32(zg0 + i + 8),  z0d = vld1q_f32(zg0 + i + 12);
        float32x4_t z0e = vld1q_f32(zg0 + i + 16), z0f = vld1q_f32(zg0 + i + 20);
        float32x4_t z0g = vld1q_f32(zg0 + i + 24), z0h = vld1q_f32(zg0 + i + 28);
        float32x4_t z1a = vld1q_f32(zg1 + i),      z1b = vld1q_f32(zg1 + i + 4);
        float32x4_t z1c = vld1q_f32(zg1 + i + 8),  z1d = vld1q_f32(zg1 + i + 12);
        float32x4_t z1e = vld1q_f32(zg1 + i + 16), z1f = vld1q_f32(zg1 + i + 20);
        float32x4_t z1g = vld1q_f32(zg1 + i + 24), z1h = vld1q_f32(zg1 + i + 28);
        float32x4_t z2a = vld1q_f32(zg2 + i),      z2b = vld1q_f32(zg2 + i + 4);
        float32x4_t z2c = vld1q_f32(zg2 + i + 8),  z2d = vld1q_f32(zg2 + i + 12);
        float32x4_t z2e = vld1q_f32(zg2 + i + 16), z2f = vld1q_f32(zg2 + i + 20);
        float32x4_t z2g = vld1q_f32(zg2 + i + 24), z2h = vld1q_f32(zg2 + i + 28);
        float32x4_t z3a = vld1q_f32(zg3 + i),      z3b = vld1q_f32(zg3 + i + 4);
        float32x4_t z3c = vld1q_f32(zg3 + i + 8),  z3d = vld1q_f32(zg3 + i + 12);
        float32x4_t z3e = vld1q_f32(zg3 + i + 16), z3f = vld1q_f32(zg3 + i + 20);
        float32x4_t z3g = vld1q_f32(zg3 + i + 24), z3h = vld1q_f32(zg3 + i + 28);
        float32x4_t ca = vld1q_f32(c_in + i),      cb = vld1q_f32(c_in + i + 4);
        float32x4_t cc = vld1q_f32(c_in + i + 8),  cd = vld1q_f32(c_in + i + 12);
        float32x4_t ce = vld1q_f32(c_in + i + 16), cf = vld1q_f32(c_in + i + 20);
        float32x4_t cg = vld1q_f32(c_in + i + 24), ch = vld1q_f32(c_in + i + 28);
        float32x4_t ia = vsigmoid4(z0a), ib = vsigmoid4(z0b), ic = vsigmoid4(z0c),
                    id = vsigmoid4(z0d), ie = vsigmoid4(z0e), iff = vsigmoid4(z0f),
                    ig = vsigmoid4(z0g), ih = vsigmoid4(z0h);
        float32x4_t fa = vsigmoid4(z1a), fb = vsigmoid4(z1b), fc = vsigmoid4(z1c),
                    fd = vsigmoid4(z1d), fe = vsigmoid4(z1e), ff = vsigmoid4(z1f),
                    fg = vsigmoid4(z1g), fh = vsigmoid4(z1h);
        float32x4_t ga = vtanh4(z2a), gb = vtanh4(z2b), gc = vtanh4(z2c), gd = vtanh4(z2d),
                    ge = vtanh4(z2e), gf = vtanh4(z2f), gg = vtanh4(z2g), gh = vtanh4(z2h);
        float32x4_t oa = vsigmoid4(z3a), ob = vsigmoid4(z3b), oc = vsigmoid4(z3c),
                    od = vsigmoid4(z3d), oe = vsigmoid4(z3e), of = vsigmoid4(z3f),
                    og = vsigmoid4(z3g), oh = vsigmoid4(z3h);
        float32x4_t ta = vmulq_f32(ia, ga), tb = vmulq_f32(ib, gb), tc = vmulq_f32(ic, gc),
                    td = vmulq_f32(id, gd), te = vmulq_f32(ie, ge), tf = vmulq_f32(iff, gf),
                    tg = vmulq_f32(ig, gg), th = vmulq_f32(ih, gh);  // i*g  (vDSP_vmul)
        float32x4_t cpa = vaddq_f32(vmulq_f32(fa, ca), ta),   // f*c + i*g (vDSP_vma)
                    cpb = vaddq_f32(vmulq_f32(fb, cb), tb), cpc = vaddq_f32(vmulq_f32(fc, cc), tc),
                    cpd = vaddq_f32(vmulq_f32(fd, cd), td), cpe = vaddq_f32(vmulq_f32(fe, ce), te),
                    cpf = vaddq_f32(vmulq_f32(ff, cf), tf), cpg = vaddq_f32(vmulq_f32(fg, cg), tg),
                    cph = vaddq_f32(vmulq_f32(fh, ch), th);
        vst1q_f32(c_out + i, cpa);       vst1q_f32(c_out + i + 4, cpb);
        vst1q_f32(c_out + i + 8, cpc);   vst1q_f32(c_out + i + 12, cpd);
        vst1q_f32(c_out + i + 16, cpe);  vst1q_f32(c_out + i + 20, cpf);
        vst1q_f32(c_out + i + 24, cpg);  vst1q_f32(c_out + i + 28, cph);
        vst1q_f32(h_out + i, vmulq_f32(oa, vtanh4(cpa)));
        vst1q_f32(h_out + i + 4, vmulq_f32(ob, vtanh4(cpb)));
        vst1q_f32(h_out + i + 8, vmulq_f32(oc, vtanh4(cpc)));
        vst1q_f32(h_out + i + 12, vmulq_f32(od, vtanh4(cpd)));
        vst1q_f32(h_out + i + 16, vmulq_f32(oe, vtanh4(cpe)));
        vst1q_f32(h_out + i + 20, vmulq_f32(of, vtanh4(cpf)));
        vst1q_f32(h_out + i + 24, vmulq_f32(og, vtanh4(cpg)));
        vst1q_f32(h_out + i + 28, vmulq_f32(oh, vtanh4(cph)));
        if (DBG) {
            vst1q_f32(gi_out + i, ia); vst1q_f32(gi_out + i + 4, ib);
            vst1q_f32(gi_out + i + 8, ic); vst1q_f32(gi_out + i + 12, id);
            vst1q_f32(gi_out + i + 16, ie); vst1q_f32(gi_out + i + 20, iff);
            vst1q_f32(gi_out + i + 24, ig); vst1q_f32(gi_out + i + 28, ih);
            vst1q_f32(gf_out + i, fa); vst1q_f32(gf_out + i + 4, fb);
            vst1q_f32(gf_out + i + 8, fc); vst1q_f32(gf_out + i + 12, fd);
            vst1q_f32(gf_out + i + 16, fe); vst1q_f32(gf_out + i + 20, ff);
            vst1q_f32(gf_out + i + 24, fg); vst1q_f32(gf_out + i + 28, fh);
            vst1q_f32(gg_out + i, ga); vst1q_f32(gg_out + i + 4, gb);
            vst1q_f32(gg_out + i + 8, gc); vst1q_f32(gg_out + i + 12, gd);
            vst1q_f32(gg_out + i + 16, ge); vst1q_f32(gg_out + i + 20, gf);
            vst1q_f32(gg_out + i + 24, gg); vst1q_f32(gg_out + i + 28, gh);
            vst1q_f32(go_out + i, oa); vst1q_f32(go_out + i + 4, ob);
            vst1q_f32(go_out + i + 8, oc); vst1q_f32(go_out + i + 12, od);
            vst1q_f32(go_out + i + 16, oe); vst1q_f32(go_out + i + 20, of);
            vst1q_f32(go_out + i + 24, og); vst1q_f32(go_out + i + 28, oh);
        }
    }
    for (; i + 4 <= n; i += 4) {
        float32x4_t z0 = vld1q_f32(zg0 + i), z1 = vld1q_f32(zg1 + i);
        float32x4_t z2 = vld1q_f32(zg2 + i), z3 = vld1q_f32(zg3 + i);
        float32x4_t c = vld1q_f32(c_in + i);
        float32x4_t ig = vsigmoid4(z0), fg = vsigmoid4(z1);
        float32x4_t gv = vtanh4(z2), og = vsigmoid4(z3);
        float32x4_t t = vmulq_f32(ig, gv);
        float32x4_t cp = vaddq_f32(vmulq_f32(fg, c), t);
        vst1q_f32(c_out + i, cp);
        vst1q_f32(h_out + i, vmulq_f32(og, vtanh4(cp)));
        if (DBG) {
            vst1q_f32(gi_out + i, ig); vst1q_f32(gf_out + i, fg);
            vst1q_f32(gg_out + i, gv); vst1q_f32(go_out + i, og);
        }
    }
    for (; i < n; ++i) {  // scalar tail (identical formulas to the reference)
        float iv = 0.5f * tanhf(0.5f * zg0[i]) + 0.5f;
        float fv = 0.5f * tanhf(0.5f * zg1[i]) + 0.5f;
        float gv = tanhf(zg2[i]);
        float ov = 0.5f * tanhf(0.5f * zg3[i]) + 0.5f;
        float cp = fv * c_in[i] + iv * gv;
        c_out[i] = cp;
        h_out[i] = ov * tanhf(cp);
    }
}

}  // namespace

void lstm_act_step(const float* zg0, const float* zg1, const float* zg2, const float* zg3,
                   const float* c_in, float* c_out, float* h_out, int n) {
    act_step_impl<false>(zg0, zg1, zg2, zg3, c_in, c_out, h_out, nullptr, nullptr, nullptr,
                         nullptr, n);
}

// interleaved variant for the bproj path: gates live as (Mb, 4H) rows in
// torch order [i f g o] straight out of the projection/recurrence GEMMs, so
// no deinterleave pass ever materializes the 4 gate planes. The ih+hh bias
// sum is folded here (it is the only consumer of the raw GEMM output).
// zr2 == nullptr: the recurrence already accumulated into z (beta=1 GEMM)
void lstm_act_rows(const float* __restrict z, int ldz, const float* __restrict zr2,
                   const float* __restrict bsum,
                   const float* __restrict c_in, float* __restrict c_out,
                   float* __restrict h_out, int ldh, int Mb, int H) {
    for (int m = 0; m < Mb; m++) {
        const float* zr = z + (int64_t)m * ldz;
        const int64_t m4H = (int64_t)m * 4 * H;
        const float* cr = c_in + (int64_t)m * H;
        float* co = c_out + (int64_t)m * H;
        float* ho = h_out + (int64_t)m * ldh;
        int j = 0;
        for (; j + 32 <= H; j += 32) {
            const float* z0 = zr + j, *z1 = zr + H + j, *z2 = zr + 2 * H + j, *z3 = zr + 3 * H + j;
            float32x4_t z0a = vld1q_f32(z0),      z0b = vld1q_f32(z0 + 4);
            float32x4_t z0c = vld1q_f32(z0 + 8),  z0d = vld1q_f32(z0 + 12);
            float32x4_t z0e = vld1q_f32(z0 + 16), z0f = vld1q_f32(z0 + 20);
            float32x4_t z0g = vld1q_f32(z0 + 24), z0h = vld1q_f32(z0 + 28);
            float32x4_t z1a = vld1q_f32(z1),      z1b = vld1q_f32(z1 + 4);
            float32x4_t z1c = vld1q_f32(z1 + 8),  z1d = vld1q_f32(z1 + 12);
            float32x4_t z1e = vld1q_f32(z1 + 16), z1f = vld1q_f32(z1 + 20);
            float32x4_t z1g = vld1q_f32(z1 + 24), z1h = vld1q_f32(z1 + 28);
            float32x4_t z2a = vld1q_f32(z2),      z2b = vld1q_f32(z2 + 4);
            float32x4_t z2c = vld1q_f32(z2 + 8),  z2d = vld1q_f32(z2 + 12);
            float32x4_t z2e = vld1q_f32(z2 + 16), z2f = vld1q_f32(z2 + 20);
            float32x4_t z2g = vld1q_f32(z2 + 24), z2h = vld1q_f32(z2 + 28);
            float32x4_t z3a = vld1q_f32(z3),      z3b = vld1q_f32(z3 + 4);
            float32x4_t z3c = vld1q_f32(z3 + 8),  z3d = vld1q_f32(z3 + 12);
            float32x4_t z3e = vld1q_f32(z3 + 16), z3f = vld1q_f32(z3 + 20);
            float32x4_t z3g = vld1q_f32(z3 + 24), z3h = vld1q_f32(z3 + 28);
            // gate = projection (z) + recurrence (zr2, optional) + bias
            const float* b0 = bsum + j, *b1 = bsum + H + j, *b2 = bsum + 2 * H + j,
                        *b3 = bsum + 3 * H + j;
            static const float zbuf[64] = {0};
            const float* r0 = zr2 ? zr2 + m4H + j : zbuf;
            const float* r1 = zr2 ? zr2 + m4H + H + j : zbuf;
            const float* r2 = zr2 ? zr2 + m4H + 2 * H + j : zbuf;
            const float* r3 = zr2 ? zr2 + m4H + 3 * H + j : zbuf;
            z0a = vaddq_f32(vaddq_f32(z0a, vld1q_f32(b0)), vld1q_f32(r0));
            z0b = vaddq_f32(vaddq_f32(z0b, vld1q_f32(b0 + 4)), vld1q_f32(r0 + 4));
            z0c = vaddq_f32(vaddq_f32(z0c, vld1q_f32(b0 + 8)), vld1q_f32(r0 + 8));
            z0d = vaddq_f32(vaddq_f32(z0d, vld1q_f32(b0 + 12)), vld1q_f32(r0 + 12));
            z0e = vaddq_f32(vaddq_f32(z0e, vld1q_f32(b0 + 16)), vld1q_f32(r0 + 16));
            z0f = vaddq_f32(vaddq_f32(z0f, vld1q_f32(b0 + 20)), vld1q_f32(r0 + 20));
            z0g = vaddq_f32(vaddq_f32(z0g, vld1q_f32(b0 + 24)), vld1q_f32(r0 + 24));
            z0h = vaddq_f32(vaddq_f32(z0h, vld1q_f32(b0 + 28)), vld1q_f32(r0 + 28));
            z1a = vaddq_f32(vaddq_f32(z1a, vld1q_f32(b1)), vld1q_f32(r1));
            z1b = vaddq_f32(vaddq_f32(z1b, vld1q_f32(b1 + 4)), vld1q_f32(r1 + 4));
            z1c = vaddq_f32(vaddq_f32(z1c, vld1q_f32(b1 + 8)), vld1q_f32(r1 + 8));
            z1d = vaddq_f32(vaddq_f32(z1d, vld1q_f32(b1 + 12)), vld1q_f32(r1 + 12));
            z1e = vaddq_f32(vaddq_f32(z1e, vld1q_f32(b1 + 16)), vld1q_f32(r1 + 16));
            z1f = vaddq_f32(vaddq_f32(z1f, vld1q_f32(b1 + 20)), vld1q_f32(r1 + 20));
            z1g = vaddq_f32(vaddq_f32(z1g, vld1q_f32(b1 + 24)), vld1q_f32(r1 + 24));
            z1h = vaddq_f32(vaddq_f32(z1h, vld1q_f32(b1 + 28)), vld1q_f32(r1 + 28));
            z2a = vaddq_f32(vaddq_f32(z2a, vld1q_f32(b2)), vld1q_f32(r2));
            z2b = vaddq_f32(vaddq_f32(z2b, vld1q_f32(b2 + 4)), vld1q_f32(r2 + 4));
            z2c = vaddq_f32(vaddq_f32(z2c, vld1q_f32(b2 + 8)), vld1q_f32(r2 + 8));
            z2d = vaddq_f32(vaddq_f32(z2d, vld1q_f32(b2 + 12)), vld1q_f32(r2 + 12));
            z2e = vaddq_f32(vaddq_f32(z2e, vld1q_f32(b2 + 16)), vld1q_f32(r2 + 16));
            z2f = vaddq_f32(vaddq_f32(z2f, vld1q_f32(b2 + 20)), vld1q_f32(r2 + 20));
            z2g = vaddq_f32(vaddq_f32(z2g, vld1q_f32(b2 + 24)), vld1q_f32(r2 + 24));
            z2h = vaddq_f32(vaddq_f32(z2h, vld1q_f32(b2 + 28)), vld1q_f32(r2 + 28));
            z3a = vaddq_f32(vaddq_f32(z3a, vld1q_f32(b3)), vld1q_f32(r3));
            z3b = vaddq_f32(vaddq_f32(z3b, vld1q_f32(b3 + 4)), vld1q_f32(r3 + 4));
            z3c = vaddq_f32(vaddq_f32(z3c, vld1q_f32(b3 + 8)), vld1q_f32(r3 + 8));
            z3d = vaddq_f32(vaddq_f32(z3d, vld1q_f32(b3 + 12)), vld1q_f32(r3 + 12));
            z3e = vaddq_f32(vaddq_f32(z3e, vld1q_f32(b3 + 16)), vld1q_f32(r3 + 16));
            z3f = vaddq_f32(vaddq_f32(z3f, vld1q_f32(b3 + 20)), vld1q_f32(r3 + 20));
            z3g = vaddq_f32(vaddq_f32(z3g, vld1q_f32(b3 + 24)), vld1q_f32(r3 + 24));
            z3h = vaddq_f32(vaddq_f32(z3h, vld1q_f32(b3 + 28)), vld1q_f32(r3 + 28));
            float32x4_t ca = vld1q_f32(cr + j),      cb = vld1q_f32(cr + j + 4);
            float32x4_t cc = vld1q_f32(cr + j + 8),  cd = vld1q_f32(cr + j + 12);
            float32x4_t ce = vld1q_f32(cr + j + 16), cf = vld1q_f32(cr + j + 20);
            float32x4_t cg = vld1q_f32(cr + j + 24), ch = vld1q_f32(cr + j + 28);
            float32x4_t ia = vsigmoid4(z0a), ib = vsigmoid4(z0b), ic = vsigmoid4(z0c),
                        id = vsigmoid4(z0d), ie = vsigmoid4(z0e), iff = vsigmoid4(z0f),
                        ig = vsigmoid4(z0g), ih = vsigmoid4(z0h);
            float32x4_t fa = vsigmoid4(z1a), fb = vsigmoid4(z1b), fc = vsigmoid4(z1c),
                        fd = vsigmoid4(z1d), fe = vsigmoid4(z1e), ff = vsigmoid4(z1f),
                        fg = vsigmoid4(z1g), fh = vsigmoid4(z1h);
            float32x4_t ga = vtanh4(z2a), gb = vtanh4(z2b), gc = vtanh4(z2c), gd = vtanh4(z2d),
                        ge = vtanh4(z2e), gf = vtanh4(z2f), gg = vtanh4(z2g), gh = vtanh4(z2h);
            float32x4_t oa = vsigmoid4(z3a), ob = vsigmoid4(z3b), oc = vsigmoid4(z3c),
                        od = vsigmoid4(z3d), oe = vsigmoid4(z3e), of = vsigmoid4(z3f),
                        og = vsigmoid4(z3g), oh = vsigmoid4(z3h);
            float32x4_t ta = vmulq_f32(ia, ga), tb = vmulq_f32(ib, gb), tc = vmulq_f32(ic, gc),
                        td = vmulq_f32(id, gd), te = vmulq_f32(ie, ge), tf = vmulq_f32(iff, gf),
                        tg = vmulq_f32(ig, gg), th = vmulq_f32(ih, gh);
            float32x4_t cpa = vaddq_f32(vmulq_f32(fa, ca), ta), cpb = vaddq_f32(vmulq_f32(fb, cb), tb),
                        cpc = vaddq_f32(vmulq_f32(fc, cc), tc), cpd = vaddq_f32(vmulq_f32(fd, cd), td),
                        cpe = vaddq_f32(vmulq_f32(fe, ce), te), cpf = vaddq_f32(vmulq_f32(ff, cf), tf),
                        cpg = vaddq_f32(vmulq_f32(fg, cg), tg), cph = vaddq_f32(vmulq_f32(fh, ch), th);
            vst1q_f32(co + j, cpa);       vst1q_f32(co + j + 4, cpb);
            vst1q_f32(co + j + 8, cpc);   vst1q_f32(co + j + 12, cpd);
            vst1q_f32(co + j + 16, cpe);  vst1q_f32(co + j + 20, cpf);
            vst1q_f32(co + j + 24, cpg);  vst1q_f32(co + j + 28, cph);
            vst1q_f32(ho + j, vmulq_f32(oa, vtanh4(cpa)));
            vst1q_f32(ho + j + 4, vmulq_f32(ob, vtanh4(cpb)));
            vst1q_f32(ho + j + 8, vmulq_f32(oc, vtanh4(cpc)));
            vst1q_f32(ho + j + 12, vmulq_f32(od, vtanh4(cpd)));
            vst1q_f32(ho + j + 16, vmulq_f32(oe, vtanh4(cpe)));
            vst1q_f32(ho + j + 20, vmulq_f32(of, vtanh4(cpf)));
            vst1q_f32(ho + j + 24, vmulq_f32(og, vtanh4(cpg)));
            vst1q_f32(ho + j + 28, vmulq_f32(oh, vtanh4(cph)));
        }
        for (; j + 4 <= H; j += 4) {
            float32x4_t z0 = vld1q_f32(zr + j), z1 = vld1q_f32(zr + H + j);
            float32x4_t z2 = vld1q_f32(zr + 2 * H + j), z3 = vld1q_f32(zr + 3 * H + j);
            static const float zt4[4] = {0, 0, 0, 0};
            z0 = vaddq_f32(vaddq_f32(z0, vld1q_f32(bsum + j)),
                           vld1q_f32(zr2 ? zr2 + m4H + j : zt4));
            z1 = vaddq_f32(vaddq_f32(z1, vld1q_f32(bsum + H + j)),
                           vld1q_f32(zr2 ? zr2 + m4H + H + j : zt4));
            z2 = vaddq_f32(vaddq_f32(z2, vld1q_f32(bsum + 2 * H + j)),
                           vld1q_f32(zr2 ? zr2 + m4H + 2 * H + j : zt4));
            z3 = vaddq_f32(vaddq_f32(z3, vld1q_f32(bsum + 3 * H + j)),
                           vld1q_f32(zr2 ? zr2 + m4H + 3 * H + j : zt4));
            float32x4_t c = vld1q_f32(cr + j);
            float32x4_t ig2 = vsigmoid4(z0), fg2 = vsigmoid4(z1);
            float32x4_t gv = vtanh4(z2), og2 = vsigmoid4(z3);
            float32x4_t t = vmulq_f32(ig2, gv);
            float32x4_t cp = vaddq_f32(vmulq_f32(fg2, c), t);
            vst1q_f32(co + j, cp);
            vst1q_f32(ho + j, vmulq_f32(og2, vtanh4(cp)));
        }
        for (; j < H; ++j) {
            float iv = 0.5f * tanhf(0.5f * (zr[j] + bsum[j] + (zr2 ? zr2[m4H + j] : 0))) + 0.5f;
            float fv = 0.5f * tanhf(0.5f * (zr[H + j] + bsum[H + j] + (zr2 ? zr2[m4H + H + j] : 0))) + 0.5f;
            float gv = tanhf(zr[2 * H + j] + bsum[2 * H + j] + (zr2 ? zr2[m4H + 2 * H + j] : 0));
            float ov = 0.5f * tanhf(0.5f * (zr[3 * H + j] + bsum[3 * H + j] + (zr2 ? zr2[m4H + 3 * H + j] : 0))) + 0.5f;
            float cp = fv * cr[j] + iv * gv;
            co[j] = cp;
            ho[j] = ov * tanhf(cp);
        }
    }
}

// identical math, additionally exposes the four gates (validation only, never timed)
#endif  // __arm64 fused act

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
// atrans=true: xp is the (In, S*M) column-major-ish view of the input (the
// (C, F*T) groupnorm output, rows stride lda=S*M) — the bproj GEMM consumes
// it directly with TransA, so the freq path never materializes the transpose.
static void bilstm2(const float* xp, int64_t lda, const PackedB& wcat, const PackedB& whh_f,
                    const PackedB& whh_b, const float* bih_f, const float* bhh_f,
                    const float* bih_b, const float* bhh_b, int S, int M, int In, int H,
                    float* out, const float* wih_f_r = nullptr, const float* wih_b_r = nullptr,
                    const float* whh_f_r = nullptr, const float* whh_b_r = nullptr,
                    bool atrans = false) {
    const int H4 = 4 * H;
#ifdef SCNET_X86
    const float* wih_t[2] = {pb_data(wcat), pb_data(wcat) + (int64_t)H4 * In};
#else
    // arm64 NN path: transposed (In, 8H) wcat, direction d = column offset
    // 4H*d, row stride 8H (= wcat.ldbT)
    const float* wih_t[2] = {wcat.rawT, wcat.rawT + (int64_t)H4};  // column offset 4H
#endif
    // cblas hybrid: on the big-M paths (freq, M=T=476) the packed kernel is
    // cache-churn bound inside the step loop while cblas NT runs ~2x faster
    // on (M, 4H, In>=128); small-M paths keep the packed gate-scatter kernel
    const bool cb = (int64_t)M * In >= 24576 && wih_f_r &&
                    getenv("SCRATCH_LSTM_CBLAS");  // off: loses in situ (B repack/deinterleave)
    const float* wih_r[2] = {wih_f_r, wih_b_r};
    const float* whh_r[2] = {whh_f_r, whh_b_r};
    // Two directions run independently. At T=80, 48-row slices otherwise
    // leave half of a four-core CPU idle for the entire recurrent layer.
    const int SL = current_pool ? std::max(1, std::min(M / 16, Pool::nworker() / 2))
                                : std::max(1, std::min(M / 48, Pool::nworker()));
    struct DirP {
        bool back;
        const PackedB* whh;
        const float* bih;
        const float* bhh;
        const float* wit;
    };
    const DirP dp[2] = {{false, &whh_f, bih_f, bhh_f, wih_t[0]},
                        {true, &whh_b, bih_b, bhh_b, wih_t[1]}};
    // Batched input projection: ALL steps and BOTH directions in one
    // (S*M, 8H) NN GEMM into zall (xp is already (S*M, In) row-major; the
    // pre-transposed wcat covers both directions). Pays off whenever zall
    // fits comfortably in memory — at short contexts (S*M*8H*4 <= 64 MB)
    // it replaces S*2 per-step GEMMs; the step loop keeps recurrence+act.
    const bool bproj = wcat.rawT && !getenv("SCRATCH_NO_BPROJ") &&
                    (int64_t)S * M * 8 * H * 4 <= (int64_t)64 << 20;
    static thread_local std::vector<float> zall_tl;
    // NOTE: a static thread_local is NOT captured by lambdas — parfor workers
    // would resolve the name to their own (empty) instance. Hand the task a
    // plain pointer captured by reference instead.
    float* zall = nullptr;
    // row-major (S*M, In) view of the input for the per-step paths: with
    // atrans the caller handed us the transposed tensor, so materialize it
    // here ONLY when bproj is off (huge contexts / x86 tile kernel path)
    const float* xp_r = xp;
    int64_t lda_r = lda;
    if (atrans && !bproj) {
        float* xt = tls_scratch((int64_t)S * M * In, 4);
        vDSP_mtrans(xp, 1, xt, 1, (vDSP_Length)(S * M), (vDSP_Length)In);
        xp_r = xt;
        lda_r = In;
    } else if (!atrans) {
        xp_r = xp;
        lda_r = lda;
    } else {
        xp_r = nullptr;  // bproj consumes the transposed view directly
    }
    if (bproj) {
        if ((int64_t)zall_tl.size() < (int64_t)S * M * 8 * H) zall_tl.resize((int64_t)S * M * 8 * H);
        zall = zall_tl.data();
        PROF_SCOPE("dp.bproj");
        parfor(S * M, [&](int b, int e) {
            const float* x = xp + (atrans ? b : int64_t(b) * lda);
            cblas_sgemm(CblasRowMajor, atrans ? CblasTrans : CblasNoTrans, CblasNoTrans,
                        e - b, 8 * H, In, 1.f, x, int(lda), wcat.rawT, 8 * H, 0.f,
                        zall + int64_t(b) * 8 * H, 8 * H);
        });
    }
    const int ntask = 2 * SL;
    // per-direction ih+hh bias sums for the interleaved act kernel (bproj):
    // the projection GEMM carries no bias, so this is the only place it lands
    std::vector<float> bsum[2];
    if (bproj) {
        for (int d = 0; d < 2; d++) {
            bsum[d].resize(H4);
            for (int g = 0; g < 4; g++)
                for (int j = 0; j < H; j++)
                    bsum[d][g * H + j] = dp[d].bih[g * H + j] + dp[d].bhh[g * H + j];
        }
    }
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
            std::vector<float> zint, zrec;
            if (cb) {
                zint.assign((int64_t)Mb * H4, 0.f);
                zrec.assign((int64_t)Mb * H4, 0.f);
            }
            if (bproj) zrec.assign((int64_t)Mb * H4, 0.f);
#ifdef SCRATCH_PROF
            double _acc_proj = 0, _acc_rec = 0, _acc_act = 0;
#endif
            for (int step = 0; step < S; step++) {
                int t = D.back ? (S - 1 - step) : step;
                float* zgs[4] = {zg0, zg1, zg2, zg3};
                bool acted = false;
#ifdef SCRATCH_PROF
                double _ta = prof_now(), _tb = 0, _tc = 0;
#endif
                if (bproj) {
#if !defined(SCNET_X86) || defined(SCNET_OPENBLAS)
                    // gates stay INTERLEAVED in the zall slice; the recurrence
                    // GEMM writes a contiguous (Mb,4H) zrec (beta=0 — strided
                    // beta=1 C costs more than it saves) and lstm_act_rows
                    // folds projection + recurrence + bias in one pass. No
                    // gate planes, no deinterleave passes.
                    const float* zr = zall + (int64_t)(t * M + m0) * (8 * H) + (int64_t)d * H4;
                    // h lives directly in the output rows (fwd|bwd interleave,
                    // stride 2H); the recurrence GEMM reads it from there and
                    // the act kernel writes it in place — no h buffer, no
                    // per-step out memcpy
                    float* hout = out + ((int64_t)t * M + m0) * 2 * H + (D.back ? H : 0);
                    if (step > 0) {  // recurrence still runs per step
                        const int tp = D.back ? (t + 1) : (t - 1);  // previous step's rows
                        const float* previous = out + ((int64_t)tp * M + m0) * 2 * H + (D.back ? H : 0);
#if defined(SCNET_X86) && defined(SCNET_OPENBLAS)
                        // Reuse the gate weights packed at model load across every recurrent step.
                        lstm_recurrent_gemm(previous, *D.whh, zrec.data(), Mb, H);
#else
                        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, Mb, H4, H, 1.f,
                                    previous, 2 * H, D.whh->rawT, D.whh->ldbT, 0.f, zrec.data(), H4);
#endif
                    } else
                        memset(zrec.data(), 0, (size_t)Mb * H4 * 4);
# ifdef SCRATCH_PROF
                    _tb = prof_now();
                    _acc_rec += _tb - _ta;  // projection itself ran up front
# endif
#ifdef SCNET_OPENBLAS
                    scnet_lstm_rows(zr, 8 * H, zrec.data(), bsum[d].data(), c.data(), ct.data(),
                                    hout, 2 * H, Mb, H);
#else
                    lstm_act_rows(zr, 8 * H, zrec.data(), bsum[d].data(), c.data(), ct.data(),
                                  hout, 2 * H, Mb, H);
#endif
                    c.swap(ct);
                    acted = true;
# ifdef SCRATCH_PROF
                    _tc = prof_now();
                    _acc_act += _tc - _tb;
# endif
#else
                    // x86-64: bproj is arm64-only (rawT never set); kept for
                    // compilation — the original plane-based step
                    const float* zr = zall + (int64_t)(t * M + m0) * (8 * H) +
                                      (int64_t)d * H4;
                    for (int m = 0; m < Mb; m++) {
                        const float* zrow = zr + (int64_t)m * (8 * H);
                        for (int g = 0; g < 4; g++) {
                            const float* bi = D.bih + (size_t)g * H;
                            const float* bh = D.bhh + (size_t)g * H;
                            float* dg = zgs[g] + (int64_t)m * H;
                            const float* zs = zrow + (size_t)g * H;
                            for (int j = 0; j < H; j++) dg[j] = zs[j] + bi[j] + bh[j];
                        }
                    }
                    if (step > 0)
                        gemm_nt_packed_gates(h.data(), H, pb_data(*D.whh), zgs, H, Mb, H4, H, false);
#endif
                } else if (cb) {
                    // interleaved (Mb, H4) GEMMs + deinterleave into gate planes
                    cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                                Mb, H4, In, 1.f, xp_r + (int64_t)(t * M + m0) * lda_r, lda_r,
                                wih_r[d], In, 0.f, zint.data(), H4);
                    if (step > 0)
                        cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasTrans,
                                    Mb, H4, H, 1.f, h.data(), H,
                                    whh_r[d], H, 0.f, zrec.data(), H4);
#ifdef SCRATCH_PROF
                    _tb = prof_now();
                    _acc_proj += _tb - _ta;
#endif
                    for (int m = 0; m < Mb; m++) {
                        const float* zi = zint.data() + (int64_t)m * H4;
                        const float* zr = zrec.data() + (int64_t)m * H4;
                        for (int g = 0; g < 4; g++) {
                            const float* bi = D.bih + g * H;
                            const float* bh = D.bhh + g * H;
                            float* dgr = zgs[g] + (int64_t)m * H;
                            if (step > 0)
                                for (int j = 0; j < H; j++)
                                    dgr[j] = zi[g * H + j] + zr[g * H + j] + bi[j] + bh[j];
                            else
                                for (int j = 0; j < H; j++)
                                    dgr[j] = zi[g * H + j] + bi[j] + bh[j];
                        }
                    }
#ifdef SCRATCH_PROF
                    _tc = prof_now();
                    _acc_rec += _tc - _tb;
#endif
                } else {
                    // projected input + bias (bias folded into the gate-scatter store)
                    gemm_nt_packed_gates(xp_r + (int64_t)(t * M + m0) * lda_r, lda_r, D.wit, zgs,
                                         H, Mb, H4, In, true, D.bih, D.bhh, wcat.ldbT);
#ifdef SCRATCH_PROF
                    _tb = prof_now();
                    _acc_proj += _tb - _ta;
#endif
                    if (step > 0)  // h == 0 at step 0: z already holds x@W + bias
#ifdef SCNET_X86
                        gemm_nt_packed_gates(h.data(), H, pb_data(*D.whh), zgs, H, Mb, H4, H, false);
#else
                        gemm_nt_packed_gates(h.data(), H, D.whh->rawT, zgs, H, Mb, H4, H, false,
                                             nullptr, nullptr, D.whh->ldbT);
#endif
#ifdef SCRATCH_PROF
                    _tc = prof_now();
                    _acc_rec += _tc - _tb;
#endif
                }
#if !defined(SCNET_X86) && !defined(NO_NEON_ACT)
                if (!acted) {
                    lstm_act_step(zg0, zg1, zg2, zg3, c.data(), ct.data(), h.data(), MHb);
                    c.swap(ct);
                }
#else
                if (!acted) {
                    sigmoid_(zg0, MHb);
                    sigmoid_(zg1, MHb);
                    tanh_(zg2, MHb);
                    sigmoid_(zg3, MHb);
                    vDSP_vmul(zg0, 1, zg2, 1, tc.data(), 1, MHb);
                    vDSP_vma(zg1, 1, c.data(), 1, tc.data(), 1, ct.data(), 1, MHb);
                    c.swap(ct);
                    tanh_(tc.data(), c.data(), MHb);
                    vDSP_vmul(zg3, 1, tc.data(), 1, h.data(), 1, MHb);
                }
#endif
                if (!acted)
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
        // raw (4H, In)/(4H, H) row-major weights for the cblas hybrid path
        // (cblas is ~2x the packed kernel on the big-M freq GEMMs, which are
        // cache-churn bound inside the per-step loop)
        const float* wih_f_r = nullptr;
        const float* wih_b_r = nullptr;
        const float* whh_f_r = nullptr;
        const float* whh_b_r = nullptr;
    };
    LstmPack lstm_p[6][2];  // [dp module][0=freq, 1=time]
    PackedB fc_p[6][2];     // DFT matrices [module][re|im]
    PackedB lin0_p[6];      // freq-path linear weights
    PackedB lin1_p[6];      // time-path linear weights
    PackedB c3_gc_p[3], c3_fc_p[3];  // packed versions of the conv3x3 kernels
    // scnet_masked head: conv3x3(16->64)+GELU, conv1x1(64->16)+Tanh, then
    // est = mixture_spec * mask (complex per stem/channel); plain scnet skips
    bool masked = false;
    std::vector<float> mask_c3;           // folded (64, 16*9+1)
    const float* mask_w2 = nullptr;       // (16, 64)
    const float* mask_b2 = nullptr;
    std::vector<float> mask_w2e;          // (16, 65) = [W2 | b2]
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

    explicit Model(Weights weights) : W(std::move(weights)) {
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
        if (W.m.count("mask_layer.0.weight")) {
            masked = true;
            mask_c3 = pack_c3("mask_layer.0", 64, 16);
            mask_w2 = W["mask_layer.2.weight"];
            mask_b2 = W["mask_layer.2.bias"];
            // [W2 | b2] (16, 65): with a trailing ones row in the hidden
            // buffer the 1x1 GEMM absorbs the bias
            mask_w2e.assign((int64_t)16 * 65, 0.f);
            for (int r = 0; r < 16; r++) {
                memcpy(mask_w2e.data() + (int64_t)r * 65, mask_w2 + (int64_t)r * 64, 64 * 4);
                mask_w2e[(int64_t)r * 65 + 64] = mask_b2[r];
            }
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
                Q.wcat = pack_b(wcat.data(), 8 * Hh, Hh, true);
                Q.whh_f = pack_b(W[s + ".weight_hh_l0"], 4 * Hh, Hh);
                Q.whh_b = pack_b(W[s + ".weight_hh_l0_reverse"], 4 * Hh, Hh);
                Q.wih_f_r = wih_f;
                Q.wih_b_r = wih_b;
                Q.whh_f_r = W[s + ".weight_hh_l0"];
                Q.whh_b_r = W[s + ".weight_hh_l0_reverse"];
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
                    for (int m = mb; m < me; m++)
                        for (int c = 0; c < h; c++) {
                            const float* a = rr.v.data() + ((int64_t)m * 2 * h + c) * L;
                            const float* b = rr.v.data() + ((int64_t)m * 2 * h + h + c) * L;
                            float* d = cp.v.data() + ((int64_t)m * h + c) * L;
#ifndef SCNET_X86
                            glu_neon(a, b, d, L);
#else
                            sigmoid_(const_cast<float*>(b), L);
                            for (int t = 0; t < L; t++) d[t] = a[t] * b[t];
#endif
                        }
                });
                rr = std::move(cp);
            }
            rr = conv1d_dw(rr, W[std::string(q) + ".3.weight"], W[std::string(q) + ".3.bias"], h, 3, 1);
            groupnorm_(rr, W[std::string(q) + ".4.weight"], W[std::string(q) + ".4.bias"], h, 1);
            {
                PROF_SCOPE("cm.swish");
#ifndef SCNET_X86
                swish_neon(rr.v.data(), rr.v.size());
#else
                swish_(rr.v.data(), rr.v.size());
#endif
            }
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

    // SDblock: writes out/skip into caller-owned pooled buffers (every
    // element of both is produced — no zero-fill needed); returns lens/origs
    struct EncOut { Arr *out, *skip; std::vector<int> lens, origs; };
    EncOut sd_block(const Arr& x, int idx, Arr& out_b, Arr& skip_b) const {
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
        Arr& full = skip_b;  // the concat over F doubles as the skip connection
        full.shape = {Co, Ftot, T};
        resize_once(full.v, (size_t)Co * Ftot * T);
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
        eo.skip = &skip_b;
        eo.out = &out_b;
        conv3x3_into(full, c3_gc[idx].data(), Co, Co, out_b);
        return eo;
    }

    // DualPathRNN + Linear on (C, F, T); writes into caller-owned `out`
    void dual_path(const Arr& x, const std::string& p, int idx, Arr& out) const {
        PROF_SCOPE("dual_path");
        const int C = x.shape[0], F = x.shape[1], T = x.shape[2];
        const int64_t FT = (int64_t)F * T;
        static thread_local Arr y_tl, gn_tl;
        Arr& y = y_tl;
        y.shape = x.shape;
        resize_once(y.v, x.v.size());
        y.v = x.v;
        Arr& gn = gn_tl;
        gn.shape = x.shape;
        resize_once(gn.v, x.v.size());
        gn.v = x.v;
        groupnorm_(gn, W[p + ".norm_layers.0.weight"], W[p + ".norm_layers.0.bias"], C, 0);
        // freq path: rows (f*T + t). The (C, F*T) groupnorm tensor feeds the
        // projection GEMM directly via TransA — no (F*T, C) transpose at all.
        {
            // freq LSTM output in a reused thread-local buffer (a fresh 7.7 MB
            // vector per call was pure mmap/page-fault churn; bilstm2 writes
            // every row, so no zero-fill is needed)
            static thread_local Arr out_tl;
            Arr& out = out_tl;
            out.shape = {(int)FT, 2 * C};
            if (out.v.size() != (size_t)FT * 2 * C) out.v.resize((size_t)FT * 2 * C);
            bilstm2(gn.v.data(), FT, lstm_p[idx][0].wcat, lstm_p[idx][0].whh_f, lstm_p[idx][0].whh_b,
                    W[p + ".lstm_layers.0.bias_ih_l0"], W[p + ".lstm_layers.0.bias_hh_l0"],
                    W[p + ".lstm_layers.0.bias_ih_l0_reverse"],
                    W[p + ".lstm_layers.0.bias_hh_l0_reverse"], F, T, C, C, out.v.data(),
                    lstm_p[idx][0].wih_f_r, lstm_p[idx][0].wih_b_r,
                    lstm_p[idx][0].whh_f_r, lstm_p[idx][0].whh_b_r, true);
            // linear in one shot into y's own (C, F*T) layout: C = W @ out^T
            // via TransB, so the residual add is a sequential axpy and there
            // is no (F*T,C) transpose at all. W (C, 2C) is small and static;
            // out (F*T, 2C) is streamed once.
            float* yt = tls_scratch(FT * C, 3);
            sgemm_nn_t(yt, W[p + ".linear_layers.0.weight"], out.v.data(), C, (int)FT, 2 * C);
            const float* lb = W[p + ".linear_layers.0.bias"];
            PROF_SCOPE("dp.resid");
            parfor(C, [&](int cb, int ce) {
                for (int c = cb; c < ce; c++) {
                    float* yr2 = y.v.data() + (int64_t)c * FT;
                    const float* ys = yt + (int64_t)c * FT;
                    const float bias = lb[c];
                    for (int64_t m = 0; m < FT; m++) yr2[m] += ys[m] + bias;
                }
            });
        }
        Arr& base = out;  // residual base: the freq-path sum BEFORE norm 1
        base.shape = y.shape;
        resize_once(base.v, y.v.size());
        base.v = y.v;
        groupnorm_(y, W[p + ".norm_layers.1.weight"], W[p + ".norm_layers.1.bias"], C, 0);
        // time path: (C,F,T) -> (T, F, C), tiled transpose
        {
            float* seq = tls_scratch((int64_t)T * F * C, 4);
            // (C,F,T) -> (T,F,C): per-f (C, T) -> (T, C) slab transposes.
            // (vDSP_mtrans would do this, but vecLib segfaults on row strides
            // this large — verified on both arm64 and x86_64 vecLib builds.)
#ifndef SCNET_X86
            {
                PROF_SCOPE("dp.ttrans");
                parfor(F, [&](int fb, int fe) {
                    for (int f = fb; f < fe; f++)
                        trans_neon4(y.v.data() + (int64_t)f * T, (int64_t)F * T,
                                    seq + (int64_t)f * C, (int64_t)F * C, C, T);
                });
            }
#else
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
#endif
            static thread_local Arr out2_tl;
            Arr& out = out2_tl;
            out.shape = {T * F, 2 * C};
            if (out.v.size() != (size_t)T * F * 2 * C) out.v.resize((size_t)T * F * 2 * C);
            bilstm2(seq, C, lstm_p[idx][1].wcat, lstm_p[idx][1].whh_f, lstm_p[idx][1].whh_b,
                    W[p + ".lstm_layers.1.bias_ih_l0"], W[p + ".lstm_layers.1.bias_hh_l0"],
                    W[p + ".lstm_layers.1.bias_ih_l0_reverse"],
                    W[p + ".lstm_layers.1.bias_hh_l0_reverse"], T, F, C, C, out.v.data(),
                    lstm_p[idx][1].wih_f_r, lstm_p[idx][1].wih_b_r,
                    lstm_p[idx][1].whh_f_r, lstm_p[idx][1].whh_b_r);
            {
                PROF_SCOPE("linear");
                int64_t rows = (int64_t)T * F;
                static thread_local std::vector<float> y2_tl;
                if (y2_tl.size() != (size_t)rows * C) y2_tl.resize((size_t)rows * C);
                float* y2 = y2_tl.data();
                gemm_nt_packed(out.v.data(), 2 * C, lin1_p[idx], y2, C, (int)rows, C, 2 * C, true);
                const float* lb = W[p + ".linear_layers.1.bias"];
                parfor((int)rows, [&](int rb, int re) {
                    for (int64_t r = rb; r < re; r++)
                        for (int o = 0; o < C; o++) y2[r * C + o] += lb[o];
                });
                // scatter consumes y2 directly (rows (t*F+f), C)
                PROF_SCOPE("dp.tscatter");
#ifndef SCNET_X86
                parfor(F, [&](int fb, int fe) {
                    for (int f = fb; f < fe; f++)
                        trans_add_neon4(y2 + (int64_t)f * C, (int64_t)F * C,
                                        base.v.data() + (int64_t)f * T, (int64_t)F * T, T, C);
                });
#else
                parfor(F, [&](int fb, int fe) {
                    for (int f = fb; f < fe; f++)
                        for (int t = 0; t < T; t++)
                            for (int c = 0; c < C; c++)
                                base.v[((int64_t)c * F + f) * T + t] +=
                                    y2[((int64_t)t * F + f) * C + c];
                });
#endif
            }
        }
    }

    // DFT-matmul FeatureConversion (weights already matrices): (C,F,T) <-> (2C,F,K)
    void feature_conv(const Arr& x, int i, Arr& y) const {
        PROF_SCOPE("feature_conv");
        char p[64];
        snprintf(p, sizeof p, "separation_net.feature_conversion.%d", i);
        const bool inverse = (i % 2 == 1);
        const int C = x.shape[0], F = x.shape[1];
        if (!inverse) {
            const int T = x.shape[2];
            const int K = T / 2 + 1;
            y.shape = {2 * C, F, K};
            resize_once(y.v, (size_t)2 * C * F * K);
            // rows (C*F, T) @ re^T (T,K) -> re part; @ im^T -> im part
            gemm_nt_packed(x.v.data(), T, fc_p[i][0], y.v.data(), K, (int)((int64_t)C * F), K, T, true);
            gemm_nt_packed(x.v.data(), T, fc_p[i][1], y.v.data() + (int64_t)C * F * K, K,
                           (int)((int64_t)C * F), K, T, true);
            return;
        } else {
            const int K = x.shape[2];
            const int T = 2 * (K - 1);
            const int c2 = C / 2;
            y.shape = {c2, F, T};
            resize_once(y.v, (size_t)c2 * F * T);
            // out = a @ re^T - b @ im^T, matrices stored (T, K)
            gemm_nt_packed(x.v.data(), K, fc_p[i][0], y.v.data(), T, (int)((int64_t)c2 * F), T, K, true);
            {
                std::vector<float> tmp((int64_t)c2 * F * T);
                gemm_nt_packed(x.v.data() + (int64_t)c2 * F * K, K, fc_p[i][1], tmp.data(), T,
                               (int)((int64_t)c2 * F), T, K, true);
                for (int64_t i2 = 0; i2 < (int64_t)c2 * F * T; i2++) y.v[i2] -= tmp[i2];
            }
        }
    }

    // FusionLayer: x += skip; cat channels; conv3x3; GLU. The channel-cat of
    // [v|v] is folded into the packed kernel, so conv3x3 runs on C channels.
    void fusion(const Arr& x, const Arr& skip, int idx, Arr& out) const {
        PROF_SCOPE("fusion");
        const int C = x.shape[0];
        const int64_t n = (int64_t)x.shape[1] * x.shape[2];
        static thread_local Arr v_tl, y_tl;
        Arr& v = v_tl;
        v.shape = x.shape;
        resize_once(v.v, (size_t)n * C);
        parfor(C, [&](int cb, int ce) {
            for (int c = cb; c < ce; c++) {
                const float* s = x.v.data() + (int64_t)c * n;
                const float* k = skip.v.data() + (int64_t)c * n;
                float* d = v.v.data() + (int64_t)c * n;
                for (int64_t i = 0; i < n; i++) d[i] = s[i] + k[i];
            }
        });
        Arr& y = y_tl;
        conv3x3_into(v, c3_fc[idx].data(), 2 * C, C, y);
        out.shape = {C, y.shape[1], y.shape[2]};
        resize_once(out.v, (size_t)C * n);
        parfor(C, [&](int cb, int ce) {
            for (int c = cb; c < ce; c++) {
#ifndef SCNET_X86
                glu_neon(y.v.data() + (int64_t)c * n, y.v.data() + (int64_t)(C + c) * n,
                         out.v.data() + (int64_t)c * n, n);
#else
                sigmoid_(y.v.data() + (int64_t)(C + c) * n, n);
                const float* a = y.v.data() + (int64_t)c * n;
                const float* b = y.v.data() + (int64_t)(C + c) * n;
                float* d = out.v.data() + (int64_t)c * n;
                for (int64_t i = 0; i < n; i++) d[i] = a[i] * b[i];
#endif
            }
        });
    }

    // SUlayer: per-band transposed conv over F. Bands with k == s take the
    // sub-pixel shortcut: output row v = f*s + i touches exactly one tap, so
    // the whole band is one (k*Co, fb*T) GEMM over the un-stuffed input.
    // Band 0 (k=3, s=1) is a dense flipped-kernel conv over F.
    void su_layer(const Arr& x, const std::vector<int>& lens, const std::vector<int>& origs,
                  int idx, int Co, Arr& out) const {
        PROF_SCOPE("su_layer");
        static const int strides[3] = {1, 4, 16}, kernels[3] = {3, 4, 16};
        const int Ci = x.shape[0], T = x.shape[2];
        std::vector<int> sp = {0, lens[0], lens[0] + lens[1], lens[0] + lens[1] + lens[2]};
        int Ftot = origs[0] + origs[1] + origs[2];
        out.shape = {Co, Ftot, T};
        resize_once(out.v, (size_t)Co * Ftot * T);  // every row is written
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
    }

    // full spectral core: spec (4, Fr, T) -> est (16, Fr, T).
    // estT (masked only): when given, the output is written time-major
    // (16, T, Fr) instead — the iSTFT then reads contiguous frames and the
    // final 34 MB transpose disappears.
    void forward_spec(Arr x_in, const float* spec_raw, Arr& est, Arr* estT = nullptr) {
        Arr& x = x_in;
        // x BY VALUE: the worker hands over its scratch copy so the pos-embed
        // add runs in place; spec_raw keeps pointing at the caller's mixture
        // planes (the mask head multiplies them back in at the end).
        // Through the module chain x aliases the pooled ping-pong buffers.
        // The masked model adds pos_embed_f (1, C, Fr, 1) to the input BEFORE
        // the encoder — broadcast along batch and time. Without it the network
        // processes a meaningfully different input (pos rms ~ input rms for
        // real audio) and every downstream result degrades. Plain SCNet has
        // no such parameter: gate the lookup on `masked` so plain bundles
        // load and run too.
        if (masked) {
            const float* pe = W["pos_embed_f"];
            const int C = x_in.shape[0], Fr = x_in.shape[1], T = x_in.shape[2];
            for (int c = 0; c < C; c++)
                for (int f = 0; f < Fr; f++) {
                    const float pv = pe[(size_t)c * Fr + f];
                    float* p = x.v.data() + ((size_t)c * Fr + f) * T;
                    for (int t = 0; t < T; t++) p[t] += pv;
                }
        }
        std::vector<std::vector<int>> lens, origs;
        // pooled, fully-overwritten buffers for the whole module chain: no
        // per-window zero-fills or multi-MB alloc/free churn
        static thread_local Arr skip_tl[3], xb_tl[2];
        Arr* xb[2] = {&xb_tl[0], &xb_tl[1]};
        int xi = 0;
        const Arr* xp = &x_in;
        for (int i = 0; i < 3; i++) {
            EncOut eo = sd_block(*xp, i, *xb[xi ^ 1], skip_tl[i]);
            lens.push_back(eo.lens);
            origs.push_back(eo.origs);
            xp = eo.out;
            xi ^= 1;
            if (getenv("SCRATCH_DUMP")) {
                char nm[64]; snprintf(nm, sizeof nm, "/tmp/cpp_after_enc%d.bin", i);
                FILE* f = fopen(nm, "wb");
                fwrite(x.v.data(), 4, x.v.size(), f); fclose(f);
            }
        }
        for (int i = 0; i < 6; i++) {
            char p[64];
            snprintf(p, sizeof p, "separation_net.dp_modules.%d", i);
            dual_path(*xp, p, i, *xb[xi ^ 1]);
            xp = xb[xi ^ 1];
            xi ^= 1;
            feature_conv(*xp, i, *xb[xi ^ 1]);
            xp = xb[xi ^ 1];
            xi ^= 1;
            if (getenv("SCRATCH_DUMP") && i == 5) {
                FILE* f = fopen("/tmp/cpp_after_sep.bin", "wb");
                fwrite(x.v.data(), 4, x.v.size(), f); fclose(f);
            }
        }
        for (int i = 0; i < 3; i++) {  // decoder.0 (bottleneck side) runs first
            int Co = (i == 2) ? dims[0] * 4 : dims[2 - i];
            fusion(*xp, skip_tl[2 - i], i, *xb[xi ^ 1]);
            xp = xb[xi ^ 1];
            xi ^= 1;
            su_layer(*xp, lens[2 - i], origs[2 - i], i, Co, *xb[xi ^ 1]);
            xp = xb[xi ^ 1];
            xi ^= 1;
        }
        if (masked) {
            // mask head on the decoder output, then est = mixture_spec * mask.
            // Everything runs per F-block so the 64-channel hidden (69 MB at
            // full size) never leaves L2: conv3x3 -> GELU -> 1x1+bias -> tanh
            // -> complex multiply all consume the block while it is hot.
            PROF_SCOPE("mask.head");
            const Arr& x = *xp;  // decoder output (pooled ping-pong buffer)
            const int Fq = x.shape[1], Tq = x.shape[2];
            const int64_t FT = (int64_t)Fq * Tq;
            Arr est2;
            est2.shape = x.shape;
            est2.v.assign(x.v.size(), 0.f);
            static const int64_t mblk = [] {
                const char* e = getenv("SCRATCH_MASKBLK");
                return e ? (int64_t)atoll(e) : (int64_t)16384;
            }();
            const int MFB = (int)std::max<int64_t>(1, mblk / Tq);
            float* m1 = tls_scratch((int64_t)65 * MFB * Tq, 4);  // +ones row
            float* m2 = tls_scratch((int64_t)16 * MFB * Tq, 3);
            // time-major mixture planes: cmul rows become contiguous writes.
            // (slot 1: slot 0 is the conv im2col panel — reused per block, it
            // would trample this buffer)
            float* specT = tls_scratch((int64_t)4 * FT, 1);
            {
                PROF_SCOPE("mask.spect");
                for (int c = 0; c < 4; c++)
                    vDSP_mtrans(spec_raw + (int64_t)c * FT, 1, specT + (int64_t)c * FT, 1,
                                (vDSP_Length)Tq, (vDSP_Length)Fq);
            }
            Arr est2T;
            if (estT) {
                // cmul writes every element — only size the buffer, no zeroing
                // (a 69 MB assign faults the whole buffer in every window)
                estT->shape = {16, Tq, Fq};
                if (estT->v.size() != (size_t)16 * FT) estT->v.resize((size_t)16 * FT);
            } else {
                est2.shape = x.shape;
                est2.v.resize(x.v.size());
            }
            for (int f0 = 0; f0 < Fq; f0 += MFB) {
                const int f1 = std::min(Fq, f0 + MFB);
                const int fb = f1 - f0;
                const int64_t nb = (int64_t)fb * Tq;
                {
                    PROF_SCOPE("mask.c3");
                    conv3x3_range(x, f0, f1, mask_c3.data(), 64, 16, m1, nb);
                }
                {
                    PROF_SCOPE("mask.gelu");
                    gelu_(m1, (int64_t)64 * nb);
                }
                {
                    // trailing ones row (the last K row) then 1x1+bias GEMM
                    float* ones = m1 + (int64_t)64 * nb;
                    for (int64_t i = 0; i < nb; i++) ones[i] = 1.f;
                    PROF_SCOPE("mask.1x1");
                    sgemm_nn(m2, mask_w2e.data(), m1, 16, (int)nb, 65);
                }
                if (!estT) {
                    PROF_SCOPE("mask.tanh");
                    tanh_(m2, (int64_t)16 * nb);
                }
                PROF_SCOPE("mask.cmul");
                for (int s16 = 0; s16 < 16; s16 += 4)  // stems; channels [s*4+ch*2+reim]
                    for (int ch = 0; ch < 2; ch++) {
                        const int cr = s16 + 2 * ch, ci = cr + 1;
                        const float* kr = m2 + (int64_t)cr * nb;
                        const float* ki = m2 + (int64_t)ci * nb;
                        if (estT) {
                            // 2D-tiled (16 t x 64 fi): every stream stays
                            // line-aligned — a naive t-major walk strided the
                            // mask block reads by 512 B and wasted 16x L2
                            float* erT = estT->v.data() + (int64_t)cr * FT;
                            float* eiT = estT->v.data() + (int64_t)ci * FT;
                            const float* mrT = specT + (int64_t)(2 * ch) * FT;
                            const float* miT = specT + (int64_t)(2 * ch + 1) * FT;
                            for (int tb = 0; tb < Tq; tb += 16)
                                for (int fb2 = 0; fb2 < fb; fb2 += 64) {
                                    const int te = std::min(Tq, tb + 16);
                                    const int fe = std::min(fb, fb2 + 64);
                                    for (int t = tb; t < te; t++)
                                        for (int fi = fb2; fi < fe; fi++) {
                                            const float a = mrT[(int64_t)t * Fq + f0 + fi];
                                            const float b = miT[(int64_t)t * Fq + f0 + fi];
                                            const float r = tanhf(kr[(int64_t)fi * Tq + t]);
                                            const float i2 = tanhf(ki[(int64_t)fi * Tq + t]);
                                            erT[(int64_t)t * Fq + f0 + fi] = a * r - b * i2;
                                            eiT[(int64_t)t * Fq + f0 + fi] = a * i2 + b * r;
                                        }
                                }
                        } else {
                            const float* mr = spec_raw + (int64_t)(2 * ch) * FT + (int64_t)f0 * Tq;
                            const float* mi = spec_raw + (int64_t)(2 * ch + 1) * FT + (int64_t)f0 * Tq;
                            float* er = est2.v.data() + (int64_t)cr * FT + (int64_t)f0 * Tq;
                            float* ei = est2.v.data() + (int64_t)ci * FT + (int64_t)f0 * Tq;
                            for (int64_t i = 0; i < nb; i++) {
                                er[i] = mr[i] * kr[i] - mi[i] * ki[i];
                                ei[i] = mr[i] * ki[i] + mi[i] * kr[i];
                            }
                        }
                    }
            }
            if (getenv("SCRATCH_DUMP") && !estT) {
                FILE* f = fopen("/tmp/cpp_est2.bin", "wb");
                fwrite(est2.v.data(), 4, est2.v.size(), f); fclose(f);
            }
            if (estT) return;  // estT (16, T, Fr) is the output
            est = est2;
            return;
        }
        est = *xp;  // unmasked: decoder output (16, Fr, T)
    }
};


// ------------------------------------------------------- streaming pass ----
// Sechet hop-readout: every pass recomputes a C-frame context independently.
// scnet_scratch ran the five module stages on five threads with bounded
// FIFOs; here stage_body() runs them back to back on the calling thread
// (tpool_depth=1 keeps parfor serial — the pipeline's per-stage behaviour),
// so one pass is the same job, numerically unchanged.

struct Job {
    int idx = 0;          // pass index
    int64_t s0 = 0;       // absolute sample offset of the context
    Arr spec;             // (4, Fr, T) normalized input
    float mean = 0, sd = 1;
    bool do_norm = false;
    // intermediates (owned by whichever stage currently holds the job)
    Arr x;                // encoder out
    std::vector<Arr> skips;
    std::vector<std::vector<int>> lens, origs;
    Arr est;              // (16, Fr, T)
    std::vector<float> stems;  // (nsrc*ch) x C samples, denormalized
};

static void stage_body(int sid, const Model& model, Stft& stft, Job& j) {
#if defined(SCNET_PORTABLE_MATH) && defined(SCNET_X86)
    tpool_depth = 0;  // Split independent gates, bands and convolutions across CPU cores.
#else
    tpool_depth = 1;  // Accelerate schedules the matrix kernels itself.
#endif
    if (sid == 0) {  // encoder: 3 sd_blocks
        Arr x = j.spec;
        Arr skip_l[3];
        std::vector<std::vector<int>> lens, origs;
        for (int i = 0; i < 3; i++) {
            Arr o;
            Model::EncOut eo = model.sd_block(x, i, o, skip_l[i]);
            lens.push_back(std::move(eo.lens));
            origs.push_back(std::move(eo.origs));
            x = std::move(o);
        }
            j.x = std::move(x);
            j.skips.assign(skip_l, skip_l + 3);
            j.lens = std::move(lens);
            j.origs = std::move(origs);
        } else if (sid <= 3) {  // dp module pairs: 1->(0,1) 2->(2,3) 3->(4,5)
            for (int i = (sid - 1) * 2; i < sid * 2; i++) {
                char p[64];
                snprintf(p, sizeof p, "separation_net.dp_modules.%d", i);
                Arr o;
                model.dual_path(j.x, p, i, o);
                j.x = std::move(o);
                model.feature_conv(j.x, i, o);
                j.x = std::move(o);
            }
        } else {  // sid == 4: decoder + iSTFT + denormalize
            for (int i = 0; i < 3; i++) {
                int Co = (i == 2) ? model.dims[0] * 4 : model.dims[2 - i];
                Arr o;
                model.fusion(j.x, j.skips[2 - i], i, o);
                j.x = std::move(o);
                model.su_layer(j.x, j.lens[2 - i], j.origs[2 - i], i, Co, o);
                j.x = std::move(o);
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
}

// plain SCNet (starrytong) passes NO window to torch.stft -> rectangular;
// masked passes hann_window(periodic=True). Rectify a Stft in place.
static void stft_make_rect(Stft& st) {
    std::fill(st.hann.begin(), st.hann.end(), 1.0f);
    const float sc = sqrtf((float)st.nfft) / st.M;
    for (int i = 0; i < st.nfft; i++) st.hann_sc[i] = sc;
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


// ------------------------------------------------------------- ScnetNet --
namespace srf {
namespace scnet {

struct ScnetNet::Impl {
#if defined(SCNET_PORTABLE_MATH) && defined(SCNET_X86)
    Pool workers;
#endif
    int T = 0, emit = 0, look = 0;
    int64_t C = 0, step = 0, prefill = 0;
    Model model;
    Stft stft;
    Job j;
    std::vector<float> seg;             // 2*C window copy, normalized in place
    double ema_mean = 0, ema_sd = 0;
    bool anchored = false;

    Impl(Weights&& w, int T_, int emit_, int look_, int64_t prefill_)
        : T(T_), emit(emit_), look(look_),
          model(std::move(w)), stft(ScnetNet::kNfft, ScnetNet::kHop) {
        C = (int64_t)(T - 1) * ScnetNet::kHop;
        step = (int64_t)emit * ScnetNet::kHop;
        prefill = prefill_ > 0 ? prefill_ : C;
        if (!model.masked) stft_make_rect(stft);   // plain: rect window (torch.stft default)
    }
};

ScnetNet::ScnetNet() = default;
ScnetNet::~ScnetNet() = default;

std::unique_ptr<ScnetNet> ScnetNet::open(const char* gguf_path, std::string& err) {
#ifdef SCNET_OPENBLAS
    // Independent directions and frequency ranges already run on our pool.
    // Nested BLAS teams compete with the audio host, especially on laptops.
    static std::once_flag blas_init;
    std::call_once(blas_init, [] { openblas_set_num_threads(1); });
#endif
    gguf_min::File meta;
    if (!meta.load(gguf_path)) { err = meta.error(); return nullptr; }
    const int emit = (int)meta.u32_or("scnet.emit", 32);
    const int look = (int)meta.u32_or("scnet.look", 4);
    const int64_t prefill = (int64_t)meta.u32_or("scnet.prefill", 0);
    const gguf_min::TensorInfo* fc = meta.tensor("separation_net.feature_conversion.0.re");
    if (!fc || fc->shape.size() != 2 || fc->shape[1] != fc->shape[0] / 2 + 1) {
        err = "scnet gguf: missing/bad feature_conversion DFT tensor";
        return nullptr;
    }
    const int T = (int)fc->shape[0];              // ggml order: (T, T/2+1)
    if (T < 8 || T > 4096) { err = "scnet gguf: implausible T"; return nullptr; }
    std::unique_ptr<ScnetNet> net(new ScnetNet());
    net->impl_.reset(new Impl(Weights(std::move(meta)), T, emit, look, prefill));
    const Impl& im = *net->impl_;
    fprintf(stderr, "scnet: %s T=%d emit=%d look=%d prefill=%lld masked=%d\n",
            gguf_path, im.T, im.emit, im.look, (long long)im.prefill, (int)im.model.masked);
    return net;
}

int ScnetNet::T() const { return impl_->T; }
int ScnetNet::emit() const { return impl_->emit; }
int ScnetNet::look() const { return impl_->look; }
bool ScnetNet::masked() const { return impl_->model.masked; }
int64_t ScnetNet::context_samples() const { return impl_->C; }
int64_t ScnetNet::step_samples() const { return impl_->step; }
int64_t ScnetNet::prefill_samples() const { return impl_->prefill; }
int64_t ScnetNet::algorithmic_latency_samples() const {
    return kNfft + (int64_t)(impl_->emit - 1 + impl_->look) * kHop;
}

const std::vector<float>& ScnetNet::run_pass(int64_t s0, const float* win2) {
    Impl& im = *impl_;
    Job& j = im.j;
    constexpr int ch = 2, nsrc = 4;
    const size_t window_samples = (size_t)ch * im.C;
    j.s0 = s0;
    j.stems.assign((size_t)nsrc * window_samples, 0.f);

    // Plain models normalize the mixture (official normalize=true).  Stats
    // span the window's real part [rs, C) only — with the adapter's prefill
    // the leading frames are virtual silence — and the EMA anchors on the
    // first window whose real part carries signal (sd > 1e-4), then follows
    // with alpha=0.05 (scnet_scratch SCRATCH_PREFILL semantics; P=0 matches
    // the historical whole-window path byte for byte).
    j.do_norm = false;
    j.mean = 0.f;
    j.sd = 1.f;
    if (!im.model.masked) {
        const int64_t rs = std::max<int64_t>(0, im.prefill - s0);
        const int64_t nst = im.C - rs;
        double mean = 0, sd = 0;
        if (nst > 0) {
            const float* right = win2 + im.C;
            double sum = 0;
            for (int64_t i = rs; i < im.C; i++) sum += 0.5 * (win2[i] + right[i]);
            mean = sum / nst;
            double var = 0;
            for (int64_t i = rs; i < im.C; i++) {
                double d = 0.5 * (win2[i] + right[i]) - mean;
                var += d * d;
            }
            sd = sqrt(var / nst);
        }
        if (!im.anchored) {
            if (nst > 0 && sd > 1e-4) {
                im.ema_mean = mean;
                im.ema_sd = sd;
                im.anchored = true;
            }
        } else if (nst > 0) {
            const double a = 0.05;
            im.ema_mean += a * (mean - im.ema_mean);
            im.ema_sd += a * (sd - im.ema_sd);
        }
        if (im.anchored) {
            j.mean = (float)im.ema_mean;
            j.sd = (float)(im.ema_sd > 1e-4 ? im.ema_sd : 1e-4);
            j.do_norm = true;
        }
    }

    // Keep the first pass for warmup and Windows' playback-delay calibration.
    // Inspect both channels so out-of-phase stereo still takes the inference path.
    // The normalization EMA above still advances through silence before playback resumes.
    const auto is_silent_sample = [](float sample) { return std::fabs(sample) < 1e-9f; };
    if (s0 != 0 && std::all_of(win2, win2 + window_samples, is_silent_sample)) return j.stems;

#if defined(SCNET_PORTABLE_MATH) && defined(SCNET_X86)
    UsePool use(im.workers);
#endif
    const int Fr = kNfft / 2 + 1;
    j.spec.shape = {ch * 2, Fr, im.T};
    j.spec.v.assign((size_t)ch * 2 * Fr * im.T, 0.f);
    im.seg.assign(win2, win2 + window_samples);
    if (j.do_norm) {
        const float m = j.mean, sv = j.sd;
        for (auto& v : im.seg) v = (v - m) / sv;
    }

    if (std::getenv("SCNET_DEBUG_NORM")) {
        double s0v = 0, s1v = 0;
        for (size_t i = 0; i < im.seg.size(); i++) { s0v += im.seg[i]; s1v += (double)im.seg[i] * im.seg[i]; }
        fprintf(stderr, "pass s0=%lld rs=%lld nst=%lld mean=%.9g sd=%.9g anch=%d donorm=%d segsum=%.9g segsumsq=%.9g\n",
                (long long)s0, (long long)std::max<int64_t>(0, im.prefill - s0),
                (long long)(im.C - std::max<int64_t>(0, im.prefill - s0)),
                (double)j.mean, (double)j.sd, (int)im.anchored, (int)j.do_norm, s0v, s1v);
    }
    const float* xp[2] = {im.seg.data(), im.seg.data() + im.C};
    for (int c = 0; c < ch; c++)
        im.stft.forward_ch(xp[c], (int)im.C, j.spec.v.data() + (size_t)(2 * c) * Fr * im.T);
    for (int sid = 0; sid < 5; sid++) stage_body(sid, im.model, im.stft, j);
    return j.stems;
}

void ScnetNet::reset() {
    impl_->ema_mean = 0;
    impl_->ema_sd = 0;
    impl_->anchored = false;
}

}  // namespace scnet
}  // namespace srf
