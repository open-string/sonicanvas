// dsp.cpp -- streaming DSP front end / back end of the native SubRoFormer runtime (CPU only, no ggml, single thread).
//
// Semantics are those of the validated Python modules (SPEC.md section 5):
//   frontend.py      StreamingAnalysis : causal polyphase-FFT analysis bank + demodulation + 32-point local STFT
//   backend.py       StreamingSynthesis: inverse STFT (torch.istft edge rules) + polyphase synthesis low-pass
//                                         + exact 32-bit fixed-point modulation
//   sb_causal_dsp.py build_bank        : analytic part of the released real band-pass bank, truncated to +-half_ms
//   stream_common.py set_synth_half    : keeps the central +-half_ms taps of sb_filter.up
// Every formula below cites the Python it mirrors; the arithmetic is the same up to rounding.  The reference tensors in ref/
// were produced by that Python in float32.  Precision here:
//   * float64 for everything computed once (bank, tap spectra, windows, every modulation phasor: the 32-bit phase words are
//     exact integers, only their sin / cos is floating point) and for the analysis demodulation + local STFT;
//   * float32 for the two large data flows, exactly like the reference: the frequency-domain analysis convolution and the whole
//     synthesis signal path.
//
// Storage: dsp.hpp declares no data members for the two classes, so their state lives in file-static side tables keyed by the
// object address (SideTable below).  StreamingAnalysis / StreamingSynthesis objects therefore must not be copied.
//
// Cost of one push (3 tokens = 5760 samples), measured single-threaded on an M6 (Release build): analysis 1.27 ms (~16 M
// multiply-adds: 129 bins x 2 ch x 256 outputs x 60 phases); synthesis 2.7 ms, 2.3 ms of them in the synthesis sum, which is
// ~153 M multiply-adds (128 bands x 13 taps x 2 per output sample x 8 (stem, channel) x 5760 samples) and runs at the core's
// vector FMA rate.  The synthesis sum is the
// reference's "one matmul", y[t] = 60 Re sum_k sum_j bb[k, j] up[t - 60 j] exp(j phi_k t), evaluated as
// y[60 m + lat0 + p] = sum_k sum_d' K[k, d', p] w[k, m - d_max + d'] with the tap, its offset phasor and the factor 60 folded
// into K (backend.py: wt). The synthesis sum uses Accelerate on macOS 15+, NEON on other ARM builds,
// and independent phase lanes on other targets.
#include "dsp.hpp"
#include "fft.hpp"

#if defined(__APPLE__)
#include <Accelerate/Accelerate.h>
#if __MAC_OS_X_VERSION_MAX_ALLOWED >= 150000
#define SRF_DSP_ACCELERATE_SYNTH 1
#endif
#endif

#include <algorithm>
#include <cmath>
#include <complex>
#include <cstdint>
#include <cstring>
#include <limits>
#include <memory>
#include <stdexcept>
#include <unordered_map>
#include <utility>
#include <vector>

#if defined(__ARM_NEON) && !defined(SRF_DSP_NO_NEON)
#define SRF_DSP_NEON 1
#include <arm_neon.h>
#else
#define SRF_DSP_NEON 0
#endif
#if defined(__GNUC__) || defined(__clang__)
#define SRF_NOINLINE __attribute__((noinline))
#else
#define SRF_NOINLINE
#endif

namespace srf {
namespace {

constexpr int K_HOP = 8;                                    // fine-frame hop in subband samples (sc.HOP)
constexpr int K_NSTFT = 32;                                 // local STFT size (sc.N_FFT)
constexpr int K_STFT_HALF = K_NSTFT / 2;
constexpr int K_SUB_PER_TOKEN = K_HOP * kFramesPerToken;    // 32 subband samples per token
constexpr int K_SUB_SR = kSampleRate / kFactor;             // 800 Hz subband rate
constexpr int K_BATCH = kStemCount * kChannels;             // 8 = (stem, channel)
constexpr int K_SYNTH_PHASE = 64;                           // synthesis kernel: 60 phases padded to a multiple of 16
constexpr double K_PI = 3.14159265358979323846;
constexpr double K_TINY = 1e-12;                            // frontend.TINY: |subband| < 1e-12 is flushed to exactly 0
constexpr int K_BANK_FFT_LEN = 1 << 18;                     // sb_causal_dsp.build_bank(fft_len = 1 << 18): part of the definition
constexpr int K_SYNTH_UP_LEN = 12000;                       // released sb_filter.up (dsp.hpp: "the released 12000-tap low-pass")
constexpr int K_SYNTH_MAX_FRAMES = 64;                      // backend.StreamingSynthesis.MAX_FRAMES
constexpr int64_t K_PHASE_HALF = int64_t(1) << 31;
constexpr int64_t K_PHASE_MASK = 0xFFFFFFFFLL;

// Python floor division (rounds toward -inf).
inline int floor_div(int a, int b) {
    int q = a / b;
    if ((a % b) != 0 && ((a < 0) != (b < 0))) --q;
    return q;
}
inline long long floor_div_ll(long long a, long long b) {
    long long q = a / b;
    if ((a % b) != 0 && ((a < 0) != (b < 0))) --q;
    return q;
}
// Python modulo (result has the sign of the divisor; b > 0).
inline int py_mod(int a, int b) {
    int r = a % b;
    if (r < 0) r += b;
    return r;
}
inline int next_pow2(int n) {
    int p = 1;
    while (p < n) p <<= 1;
    return p;
}

// exp(-2 pi i mod1(turns)): the phase is taken modulo one turn in float64 before sin / cos (frontend.py tables).
inline void exp_minus_2pi_i_turns(double turns, double& c, double& s) {
    double t = std::fmod(turns, 1.0);
    if (t < 0.0) t += 1.0;
    const double a = -2.0 * K_PI * t;
    c = std::cos(a);
    s = std::sin(a);
}

// backend._phase_steps: 32-bit fixed-point frequency of the released dsp3 modulator, in units of sr / 2^32 Hz.
inline int64_t phase_steps(float f, int sr) {
    const float scaled_f = std::fabs(f) * 4294967296.0f;         // float32 product, as numpy
    const int64_t scaled = (int64_t)std::rint(scaled_f);          // round half to even
    const int64_t magnitude = (scaled + sr / 2) / sr;             // integer division, operands >= 0
    return f < 0.0f ? -magnitude : magnitude;
}

// backend._expj: 32-bit phase word -> exp(+j 2 pi signed(word) / 2^32), the phase evaluated in float64.
inline void expj_word(int64_t words, double& c, double& s) {
    int64_t w = (words & K_PHASE_MASK) ^ K_PHASE_HALF;
    w -= K_PHASE_HALF;
    const double a = (double)w * (2.0 * K_PI / 4294967296.0);
    c = std::cos(a);
    s = std::sin(a);
}

// ---------------------------------------------------------------------------------------------------------------
// Fixed 32-point complex transforms (local STFT, inverse STFT) by compile-time recursion: natural-order output, the input is
// read bit-reversed.  V is the element type (a scalar, or a SIMD vector holding one lane per (stem, channel)), T the scalar
// type of the twiddles cos / sin(2 pi j / 32), j = 0..15.  SIGN = -1: forward kernel e^{-2 pi i}; +1: inverse kernel
// e^{+2 pi i}.  No normalisation here.
template <class V, class T>
struct VecOps {                                                   // scalar
    static inline V mul(V a, T s) { return a * s; }
    static inline V mad(V a, V b, T s) { return a + b * s; }      // a + b * s
};
#if SRF_DSP_NEON
template <>
struct VecOps<float32x4_t, float> {
    static inline float32x4_t mul(float32x4_t a, float s) { return vmulq_n_f32(a, s); }
    static inline float32x4_t mad(float32x4_t a, float32x4_t b, float s) { return vfmaq_n_f32(a, b, s); }
};
#endif

template <int N, int S, int SIGN, class V, class T>
inline void fft32_rec(V* outr, V* outi, const V* inr, const V* ini, const T* twr, const T* twi) {
    if constexpr (N == 1) {
        outr[0] = inr[0];
        outi[0] = ini[0];
    } else {
        V lr[N], li[N];
        fft32_rec<N / 2, 2 * S, SIGN, V, T>(lr, li, inr, ini, twr, twi);
        fft32_rec<N / 2, 2 * S, SIGN, V, T>(lr + N / 2, li + N / 2, inr + S, ini + S, twr, twi);
        // butterfly k multiplies the odd half by e^{j SIGN 2 pi k / N}.  k, N and the recursion are compile-time constants, so
        // the twiddles that need no general complex multiplication are written out (exactly: 1, +-j, +-45 deg, +-135 deg);
        // only the remaining ones come from the tables.
        constexpr int TW = K_NSTFT / N;
        constexpr T C45 = T(0.70710678118654752440084436210485);     // cos(pi / 4)
        for (int k = 0; k < N / 2; ++k) {
            const V xr = lr[k], xi = li[k];
            const V vr = lr[k + N / 2], vi = li[k + N / 2];
            V tr, ti;
            if (k == 0) {                                             // e^0
                tr = vr;
                ti = vi;
            } else if (k == N / 4) {                                  // e^{j SIGN pi / 2}
                tr = VecOps<V, T>::mul(vi, T(-SIGN));
                ti = VecOps<V, T>::mul(vr, T(SIGN));
            } else if (k == N / 8) {                                   // c (1 + j SIGN)
                tr = VecOps<V, T>::mul(vr - VecOps<V, T>::mul(vi, T(SIGN)), C45);
                ti = VecOps<V, T>::mul(vi + VecOps<V, T>::mul(vr, T(SIGN)), C45);
            } else if (k == 3 * N / 8) {                               // c (-1 + j SIGN)
                tr = VecOps<V, T>::mul(-vr - VecOps<V, T>::mul(vi, T(SIGN)), C45);
                ti = VecOps<V, T>::mul(VecOps<V, T>::mul(vr, T(SIGN)) - vi, C45);
            } else {
                const T wr = twr[k * TW];
                const T wi = SIGN < 0 ? T(-twi[k * TW]) : twi[k * TW];
                tr = VecOps<V, T>::mad(VecOps<V, T>::mul(vr, wr), vi, T(-wi));
                ti = VecOps<V, T>::mad(VecOps<V, T>::mul(vr, wi), vi, wr);
            }
            outr[k] = xr + tr;
            outi[k] = xi + ti;
            outr[k + N / 2] = xr - tr;
            outi[k + N / 2] = xi - ti;
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// State storage for the classes of dsp.hpp (which have no data members): file-static side tables keyed by the object address.
// A new object that happens to reuse the address of a destroyed one replaces the stale entry in its constructor.
template <class Owner, class State>
struct SideTable {
    using Map = std::unordered_map<const void*, std::unique_ptr<State>>;
    static Map& map() {
        static Map m;
        return m;
    }
};
template <class Owner, class State>
State& make_state(const Owner* self) {
    std::unique_ptr<State>& slot = SideTable<Owner, State>::map()[self];
    slot.reset(new State());
    return *slot;
}
template <class Owner, class State>
State& get_state(const Owner* self) {
    auto& map = SideTable<Owner, State>::map();
    auto it = map.find(self);
    if (it == map.end() || !it->second->ok)
        throw std::logic_error("srf::dsp: object has no DSP state (its constructor failed, or it was copied)");
    return *it->second;
}

// ---------------------------------------------------------------------------------------------------------------
// Analysis bank: sb_causal_dsp.build_bank.
//
//   half = int(SR * half_ms / 2000);  c = (n_taps - 1) // 2;  lo, hi = c - half, min(c + half, n_taps - 1)
//   sgn = sign(fftfreq(fft_len));  hil = ifft(fft(W, n = fft_len) * (-1j * sgn)).real[:, :n_taps]
//   g = (W + 1j * hil)[:, lo:hi + 1];  future = K_REF - lo;  past = hi - K_REF       (K_REF = 24 000 = n_taps // 2)
// The FFT length (2^18) is part of the definition: the circular Hilbert transform aliases at the 1e-7 level.
Bank build_bank_impl(const float* sb_w, int n_taps_src, double half_ms) {
    const int K = kBands;
    if (!sb_w || n_taps_src < 2 || n_taps_src > K_BANK_FFT_LEN)
        throw std::invalid_argument("srf::dsp: build_bank_symmetric needs sb_w = [tap * 128 + band] with 2 <= taps <= 262144");
    const int half = (int)((double)kSampleRate * half_ms / 2000.0);
    const int c = (n_taps_src - 1) / 2;
    const int lo = c - half;
    const int hi = std::min(c + half, n_taps_src - 1);
    if (half < 0 || lo < 0 || hi < lo) throw std::invalid_argument("srf::dsp: half_ms is out of range for this bank");
    const int k_ref = n_taps_src / 2;
    const int nt = hi - lo + 1;

    const int N = K_BANK_FFT_LEN;
    const FFT<double> fft(N);
    std::vector<double> zr(N), zi(N), hil((size_t)K * n_taps_src);
    for (int b0 = 0; b0 < K; b0 += 2) {
        const bool two = b0 + 1 < K;
        std::fill(zr.begin(), zr.end(), 0.0);
        std::fill(zi.begin(), zi.end(), 0.0);
        for (int n = 0; n < n_taps_src; ++n) {                // z = W_a + i W_b: two real banks through one complex transform
            zr[n] = sb_w[(size_t)n * K + b0];
            zi[n] = two ? sb_w[(size_t)n * K + b0 + 1] : 0.0;
        }
        fft.run(zr.data(), zi.data(), false);
        for (int k = 0; k < N; ++k) {
            const int kk = k == 0 ? 0 : N - k;
            const double zr_k = zr[k], zi_k = zi[k], zr_c = zr[kk], zi_c = -zi[kk];
            const double ar = 0.5 * (zr_k + zr_c), ai = 0.5 * (zi_k + zi_c);     // fft(W_a)[k] = (Z[k] + conj(Z[N-k])) / 2
            const double br = 0.5 * (zi_k - zi_c), bi = -0.5 * (zr_k - zr_c);    // fft(W_b)[k] = (Z[k] - conj(Z[N-k])) / 2i
            double pr, pi, qr, qi;                                             // times -i * sgn[k]
            if (k == 0) {
                pr = pi = qr = qi = 0.0;
            } else if (k < N / 2) {
                pr = ai; pi = -ar; qr = bi; qi = -br;
            } else {
                pr = -ai; pi = ar; qr = -bi; qi = br;
            }
            if (k == N / 2) { pi = 0.0; qi = 0.0; }                             // only the real part of the ifft is kept
            zr[k] = pr - qi;                                                   // hil_a + i * hil_b
            zi[k] = pi + qr;
        }
        fft.run(zr.data(), zi.data(), true);
        for (int n = 0; n < n_taps_src; ++n) {
            hil[(size_t)b0 * n_taps_src + n] = zr[n];
            if (two) hil[(size_t)(b0 + 1) * n_taps_src + n] = zi[n];
        }
    }

    Bank bank;
    bank.n_bands = K;
    bank.ntaps = nt;
    bank.future = k_ref - lo;
    bank.past = hi - k_ref;
    bank.g_re.assign((size_t)K * nt, 0.0);
    bank.g_im.assign((size_t)K * nt, 0.0);
    for (int b = 0; b < K; ++b)
        for (int j = 0; j < nt; ++j) {
            const int n = lo + j;                                              // j = 0 is the newest input tap
            bank.g_re[(size_t)b * nt + j] = sb_w[(size_t)n * K + b];
            bank.g_im[(size_t)b * nt + j] = hil[(size_t)b * n_taps_src + n];
        }
    // Bank::fc (the demodulation frequencies = sb_filter.f_center) cannot be derived from the taps: the caller fills it in.
    return bank;
}

// ---------------------------------------------------------------------------------------------------------------
// StreamingAnalysis
#if defined(__APPLE__)
class AnalysisFFT {
public:
    AnalysisFFT() = default;
    AnalysisFFT(const AnalysisFFT&) = delete;
    AnalysisFFT& operator=(const AnalysisFFT&) = delete;
    ~AnalysisFFT() { if (setup_) vDSP_destroy_fftsetup(setup_); }

    void init(int length) {
        for (int n = length; n > 1; n >>= 1) ++log2_length_;
        setup_ = vDSP_create_fftsetup(log2_length_, kFFTRadix2);
        if (!setup_) throw std::bad_alloc();
        length_ = length;
        inverse_scale_ = 1.0f / float(length);
    }

    void run(float* real, float* imag, bool inverse) const {
        DSPSplitComplex data{real, imag};
        vDSP_fft_zip(setup_, &data, 1, log2_length_, inverse ? kFFTDirection_Inverse : kFFTDirection_Forward);
        if (inverse) {
            vDSP_vsmul(real, 1, &inverse_scale_, real, 1, length_);
            vDSP_vsmul(imag, 1, &inverse_scale_, imag, 1, length_);
        }
    }

private:
    FFTSetup setup_ = nullptr;
    vDSP_Length log2_length_ = 0;
    vDSP_Length length_ = 0;
    float inverse_scale_ = 0.0f;
};
#else
using AnalysisFFT = FFT<float>;
#endif

struct AnalysisState {
    bool ok = false;
    // geometry (frontend.StreamingAnalysis.__init__)
    int nt = 0, future = 0, c = 0, latency = 0, hist_sub = 0, nb = 0, fq = 0, fr = 0;
    int hist_rows = 0, q0 = 0, hist_samples = 0, nfft = 0, max_chunk = 0, nfreq = 0, vlen = 0;
    std::vector<double> fc;                 // [K] demodulation frequencies (Hz)
    std::vector<double> step_re, step_im;   // [K][32] exp(-2 pi i mod1(fc r / 800))
    std::vector<double> win;                // [32] periodic Hann / sqrt(32)
    std::vector<double> tw32r, tw32i;       // [16] cos / sin(2 pi j / 32)
    std::vector<float> hre, him;            // [nfreq][2K][60] polyphase tap spectra, float32 as in the reference
    AnalysisFFT fft;
    // scratch, allocated once
    std::vector<float> buf, zr, zi, xre, xim, wre, wim;
    std::vector<double> v_re, v_im, anc_re, anc_im, fre, fim, spe, sim;
    // stream state
    std::vector<float> xhist;               // [2][hist_samples] input history
    std::vector<double> hist_re, hist_im;   // [2][K][hist_sub] subband history
    int ntok = 0;                           // internal token count, including the zero tokens of flush()
    bool flushed = false;
};

// frontend.StreamingAnalysis.tokens_complete
inline int tokens_complete(const AnalysisState& S, int n) {
    return std::max(0, floor_div(K_SUB_PER_TOKEN * n - S.c - K_HOP, K_SUB_PER_TOKEN));
}

// One frequency bin of the frequency-domain convolution (frontend.py: Y = bmm(Xv, hblk)).
//   xre / xim: [2][60] = X[k][channel][phase] of this bin k;   hre / him: [2K][60] = H[band * 2 + part][phase][k]
// For each channel and band the complex half spectra of the two real output series (real part / imaginary part of the taps)
// are combined into one full-length spectrum, W[k'] = Y_2b[k'] + i Y_2b+1[k'] (Hermitian-extended), so that one complex inverse
// transform of length nfft yields the complex subband samples directly:  wre / wim = [2][K][nfft], rows q0 .. hold the chunk.
static void conv_bin(const float* xre, const float* xim, const float* hre, const float* him, float* wre, float* wim, int nfft, int k) {
    const int K = kBands, F = kFactor;
    const int kk = k == 0 ? 0 : nfft - k;
    const size_t plane = (size_t)K * nfft;
    for (int b = 0; b < K; ++b) {
        const float* h0r = hre + (size_t)(2 * b) * F;
        const float* h0i = him + (size_t)(2 * b) * F;
        const float* h1r = h0r + F;
        const float* h1i = h0i + F;
        float ar, ai, br, bi, cr, ci, dr, di;
#if SRF_DSP_NEON
        float32x4_t a0r = vdupq_n_f32(0.f), a0i = a0r, a1r = a0r, a1i = a0r, b0r = a0r, b0i = a0r, b1r = a0r, b1i = a0r;
        for (int pv = 0; pv < F / 4; ++pv) {
            const float32x4_t h0rv = vld1q_f32(h0r + 4 * pv), h0iv = vld1q_f32(h0i + 4 * pv);
            const float32x4_t h1rv = vld1q_f32(h1r + 4 * pv), h1iv = vld1q_f32(h1i + 4 * pv);
            const float32x4_t x0r = vld1q_f32(xre + 4 * pv), x0i = vld1q_f32(xim + 4 * pv);
            const float32x4_t x1r = vld1q_f32(xre + F + 4 * pv), x1i = vld1q_f32(xim + F + 4 * pv);
            a0r = vmlsq_f32(vmlaq_f32(a0r, x0r, h0rv), x0i, h0iv);
            a0i = vmlaq_f32(vmlaq_f32(a0i, x0r, h0iv), x0i, h0rv);
            a1r = vmlsq_f32(vmlaq_f32(a1r, x0r, h1rv), x0i, h1iv);
            a1i = vmlaq_f32(vmlaq_f32(a1i, x0r, h1iv), x0i, h1rv);
            b0r = vmlsq_f32(vmlaq_f32(b0r, x1r, h0rv), x1i, h0iv);
            b0i = vmlaq_f32(vmlaq_f32(b0i, x1r, h0iv), x1i, h0rv);
            b1r = vmlsq_f32(vmlaq_f32(b1r, x1r, h1rv), x1i, h1iv);
            b1i = vmlaq_f32(vmlaq_f32(b1i, x1r, h1iv), x1i, h1rv);
        }
        ar = vaddvq_f32(a0r); ai = vaddvq_f32(a0i); br = vaddvq_f32(a1r); bi = vaddvq_f32(a1i);
        cr = vaddvq_f32(b0r); ci = vaddvq_f32(b0i); dr = vaddvq_f32(b1r); di = vaddvq_f32(b1i);
#else
        float s0r[F], s0i[F], s1r[F], s1i[F], t0r[F], t0i[F], t1r[F], t1i[F];
        for (int p = 0; p < F; ++p) s0r[p] = s0i[p] = s1r[p] = s1i[p] = t0r[p] = t0i[p] = t1r[p] = t1i[p] = 0.0f;
        for (int p = 0; p < F; ++p) {
            const float h0rv = h0r[p], h0iv = h0i[p], h1rv = h1r[p], h1iv = h1i[p];
            const float x0r = xre[p], x0i = xim[p], x1r = xre[F + p], x1i = xim[F + p];
            s0r[p] += x0r * h0rv - x0i * h0iv;
            s0i[p] += x0r * h0iv + x0i * h0rv;
            s1r[p] += x0r * h1rv - x0i * h1iv;
            s1i[p] += x0r * h1iv + x0i * h1rv;
            t0r[p] += x1r * h0rv - x1i * h0iv;
            t0i[p] += x1r * h0iv + x1i * h0rv;
            t1r[p] += x1r * h1rv - x1i * h1iv;
            t1i[p] += x1r * h1iv + x1i * h1rv;
        }
        ar = ai = br = bi = cr = ci = dr = di = 0.0f;
        for (int p = 0; p < F; ++p) {
            ar += s0r[p]; ai += s0i[p]; br += s1r[p]; bi += s1i[p];
            cr += t0r[p]; ci += t0i[p]; dr += t1r[p]; di += t1i[p];
        }
#endif
        float* w0r = wre + (size_t)b * nfft;
        float* w0i = wim + (size_t)b * nfft;
        float* w1r = w0r + plane;
        float* w1i = w0i + plane;
        w0r[k] = ar - bi;
        w0i[k] = ai + br;
        w1r[k] = cr - di;
        w1i[k] = ci + dr;
        if (kk != k) {
            w0r[kk] = ar + bi;
            w0i[kk] = br - ai;
            w1r[kk] = cr + di;
            w1i[kk] = dr - ci;
        }
    }
}

void analysis_init(AnalysisState& S, const Bank& bank) {
    const int K = kBands, F = kFactor, SUB = K_SUB_PER_TOKEN;
    if (bank.n_bands != K) throw std::invalid_argument("srf::dsp: the analysis bank must have 128 bands");
    const int nt = bank.ntaps;
    if (nt <= 0) throw std::invalid_argument("srf::dsp: the analysis bank has no taps");
    if ((int)bank.g_re.size() != K * nt || (int)bank.g_im.size() != K * nt)
        throw std::invalid_argument("srf::dsp: Bank::g_re / g_im must hold n_bands * ntaps taps");
    if ((int)bank.fc.size() != K)
        throw std::invalid_argument("srf::dsp: Bank::fc must hold the 128 centre frequencies (sb_filter.f_center): "
                                    "build_bank_symmetric() cannot derive them, fill them in before constructing StreamingAnalysis");
    const int future = bank.future;

    // ---- integer time base: subband samples [0, 32 n - c) are computable after n tokens of (zero-extended) audio
    const int c = -floor_div(-1 - future, F) - 1;
    const int latency = -floor_div(-(c + K_HOP), SUB);
    const int hist_sub = SUB * latency + K_STFT_HALF - c;

    // ---- geometry of the FFT convolution
    const int nb = -floor_div(-nt, F);                     // ceil(nt / 60)
    const int fq = floor_div(future, F), fr = py_mod(future, F);
    const int need = std::max(0, F * c - future + nt - 1); // input samples before the chunk needed by its 1st sample
    const int h = std::max(-floor_div(-need, F), nb - (fq - c));
    const int q0 = h + fq - c;                             // FFT output row of the chunk's window 0
    if (q0 < nb) throw std::runtime_error("srf::dsp: internal: FFT output row precedes the linear part of the convolution");
    const int nfft = next_pow2(h + nb - 1 + SUB);
    const int max_chunk = (nfft - (h + nb - 1)) / SUB;     // frontend._next_pow2(h + nb - 1 + SUB_PER_TOKEN), MMAX
    if (max_chunk < 1) throw std::runtime_error("srf::dsp: internal: no room for a token in the FFT convolution");
    const int nfreq = nfft / 2 + 1;

    S.nt = nt; S.future = future; S.c = c; S.latency = latency; S.hist_sub = hist_sub; S.nb = nb; S.fq = fq; S.fr = fr;
    S.hist_rows = h; S.q0 = q0; S.hist_samples = F * h; S.nfft = nfft; S.max_chunk = max_chunk; S.nfreq = nfreq;
    S.vlen = hist_sub + SUB * max_chunk;
    S.fc.assign(bank.fc.begin(), bank.fc.end());

    // ---- demodulation phasors, float64 with the phase mod 2 pi:  exp(-j 2 pi fc (i_token + r) / 800) = anchor * step[r]
    S.step_re.assign((size_t)K * SUB, 0.0);
    S.step_im.assign((size_t)K * SUB, 0.0);
    for (int b = 0; b < K; ++b)
        for (int r = 0; r < SUB; ++r)
            exp_minus_2pi_i_turns(S.fc[b] * (double)r / (double)K_SUB_SR, S.step_re[(size_t)b * SUB + r], S.step_im[(size_t)b * SUB + r]);

    // ---- polyphase filter bank in the frequency domain (frontend.py: taps, hp, H, hblk)
    //   out = sum_p sum_r g[b, 60 r + Fr - p] x_p[i' - r]  (p <= Fr)  +  g[b, 60 r + Fr + 60 - p] x_p[i' - 1 - r]  (p > Fr)
    // H[o][p][k] = rfft_r(taps)[k] * (p > Fr ? exp(-2 pi i k / nfft) : 1),  o = band * 2 + (0: real part of g, 1: imaginary)
    S.hre.assign((size_t)nfreq * 2 * K * F, 0.0f);
    S.him.assign((size_t)nfreq * 2 * K * F, 0.0f);
    {
        const FFT<double> dfft(nfft);
        std::vector<double> tr(nfft), ti(nfft);
        for (int b = 0; b < K; ++b)
            for (int part = 0; part < 2; ++part)
                for (int p = 0; p < F; ++p) {
                    std::fill(tr.begin(), tr.end(), 0.0);
                    std::fill(ti.begin(), ti.end(), 0.0);
                    for (int r = 0; r < nb; ++r) {
                        const int m = F * r + (p <= fr ? fr - p : fr + F - p);
                        if (m < nt) tr[r] = part == 0 ? bank.g_re[(size_t)b * nt + m] : bank.g_im[(size_t)b * nt + m];
                    }
                    dfft.run(tr.data(), ti.data(), false);
                    const int o = 2 * b + part;
                    for (int k = 0; k < nfreq; ++k) {
                        double hr = tr[k], hi = ti[k];
                        if (p > fr) {
                            const double a = -2.0 * K_PI * (double)k / (double)nfft, cw = std::cos(a), sw = std::sin(a);
                            const double nr = hr * cw - hi * sw;
                            hi = hr * sw + hi * cw;
                            hr = nr;
                        }
                        S.hre[((size_t)k * 2 * K + o) * F + p] = (float)hr;
                        S.him[((size_t)k * 2 * K + o) * F + p] = (float)hi;
                    }
                }
    }

    // ---- periodic Hann (torch.hann_window(32)), ortho-normalised FFT folded into the window
    S.win.assign(K_NSTFT, 0.0);
    for (int n = 0; n < K_NSTFT; ++n) S.win[n] = (0.5 - 0.5 * std::cos(2.0 * K_PI * n / K_NSTFT)) / std::sqrt((double)K_NSTFT);
    S.tw32r.assign(K_NSTFT / 2, 0.0);
    S.tw32i.assign(K_NSTFT / 2, 0.0);
    for (int j = 0; j < K_NSTFT / 2; ++j) {
        S.tw32r[j] = std::cos(2.0 * K_PI * j / K_NSTFT);
        S.tw32i[j] = std::sin(2.0 * K_PI * j / K_NSTFT);
    }

    // ---- scratch
    S.fft.init(nfft);
    S.buf.assign((size_t)2 * F * (h + SUB * max_chunk), 0.0f);
    S.zr.assign((size_t)2 * F * nfft, 0.0f);
    S.zi.assign((size_t)2 * F * nfft, 0.0f);
    S.xre.assign((size_t)nfreq * 2 * F, 0.0f);
    S.xim.assign((size_t)nfreq * 2 * F, 0.0f);
    S.wre.assign((size_t)2 * K * nfft, 0.0f);
    S.wim.assign((size_t)2 * K * nfft, 0.0f);
    S.v_re.assign((size_t)2 * K * S.vlen, 0.0);
    S.v_im.assign((size_t)2 * K * S.vlen, 0.0);
    S.anc_re.assign((size_t)K * (max_chunk + 1), 0.0);
    S.anc_im.assign((size_t)K * (max_chunk + 1), 0.0);
    S.fre.assign(K_NSTFT, 0.0);
    S.fim.assign(K_NSTFT, 0.0);
    S.spe.assign((size_t)K * K_NSTFT, 0.0);
    S.sim.assign((size_t)K * K_NSTFT, 0.0);
    S.xhist.assign((size_t)2 * S.hist_samples, 0.0f);
    S.hist_re.assign((size_t)2 * K * hist_sub, 0.0);
    S.hist_im.assign((size_t)2 * K * hist_sub, 0.0);
    S.ok = true;
}

// frontend.StreamingAnalysis._chunk: m consecutive tokens of audio x (2, x_stride), the chunk starting at x[ch]; `real` is
// false for the zero tokens of flush().
void analysis_chunk(AnalysisState& S, StreamingAnalysis& A, const float* x, int x_stride, int m, bool real,
                      std::vector<float>& out) {
    const int K = kBands, F = kFactor, N = K_NSTFT;
    const int h = S.hist_rows, SUB = K_SUB_PER_TOKEN, nfft = S.nfft, nfreq = S.nfreq;
    const int vlen = S.vlen, HIST = S.hist_sub;
    const int Snew = SUB * m;                       // new subband samples of this chunk
    const int N0 = S.ntok;                          // tokens before the chunk

    // ---- 1. input block = history || new audio: row q holds input samples [60 q, 60 q + 60)
    const int nsamp = F * (h + Snew);
    float* buf = S.buf.data();
    for (int ch = 0; ch < 2; ++ch) {
        float* b = buf + (size_t)ch * nsamp;
        std::memcpy(b, S.xhist.data() + (size_t)ch * S.hist_samples, (size_t)S.hist_samples * sizeof(float));
        std::memcpy(b + S.hist_samples, x + (size_t)ch * x_stride, (size_t)(F * Snew) * sizeof(float));
    }

    // ---- 2. polyphase decomposition: x_p[q] = x[60 q + p], one real FFT of nfft per phase and channel
    for (int ch = 0; ch < 2; ++ch) {
        const float* b = buf + (size_t)ch * nsamp;
        for (int p = 0; p < F; ++p) {
            float* zr = S.zr.data() + ((size_t)(ch * F + p) * nfft);
            float* zi = S.zi.data() + ((size_t)(ch * F + p) * nfft);
            for (int q = 0; q < h + Snew; ++q) {
                zr[q] = b[F * q + p];
                zi[q] = 0.0f;
            }
            std::fill(zr + h + Snew, zr + nfft, 0.0f);
            std::fill(zi + h + Snew, zi + nfft, 0.0f);
            S.fft.run(zr, zi, false);
        }
    }
    // new input history = last hist_samples of the block
    for (int ch = 0; ch < 2; ++ch)
        std::memcpy(S.xhist.data() + (size_t)ch * S.hist_samples, buf + (size_t)ch * nsamp + F * Snew, (size_t)S.hist_samples * sizeof(float));

    // ---- 3. half spectra in [k][channel][phase] order
    for (int k = 0; k < nfreq; ++k)
        for (int ch = 0; ch < 2; ++ch)
            for (int p = 0; p < F; ++p) {
                const size_t src = (size_t)(ch * F + p) * nfft + k, dst = ((size_t)k * 2 + ch) * F + p;
                S.xre[dst] = S.zr[src];
                S.xim[dst] = S.zi[src];
            }

    // ---- 4. frequency-domain polyphase convolution, then 5. inverse transforms (two real series per complex FFT)
    for (int k = 0; k < nfreq; ++k)
        conv_bin(S.xre.data() + (size_t)k * 2 * F, S.xim.data() + (size_t)k * 2 * F,
                 S.hre.data() + (size_t)k * 2 * K * F, S.him.data() + (size_t)k * 2 * K * F,
                 S.wre.data(), S.wim.data(), nfft, k);
    for (int ch = 0; ch < 2; ++ch)
        for (int b = 0; b < K; ++b) {
            float* wr = S.wre.data() + ((size_t)(ch * K + b) * nfft);
            float* wi = S.wim.data() + ((size_t)(ch * K + b) * nfft);
            S.fft.run(wr, wi, true);
        }

    // ---- 6. subband history + the chunk's samples: v[c, b, p] is subband sample i_lo - HIST + p
    double* vre = S.v_re.data();
    double* vim = S.v_im.data();
    for (int ch = 0; ch < 2; ++ch)
        for (int b = 0; b < K; ++b) {
            const size_t v0 = (size_t)(ch * K + b) * vlen, h0 = (size_t)(ch * K + b) * HIST;
            for (int q = 0; q < HIST; ++q) {
                vre[v0 + q] = S.hist_re[h0 + q];
                vim[v0 + q] = S.hist_im[h0 + q];
            }
            const float* wr = S.wre.data() + ((size_t)(ch * K + b) * nfft) + S.q0;
            const float* wi = S.wim.data() + ((size_t)(ch * K + b) * nfft) + S.q0;
            for (int s = 0; s < Snew; ++s) {
                vre[v0 + HIST + s] = wr[s];
                vim[v0 + HIST + s] = wi[s];
            }
        }

    // ---- 7. demodulation: per-token anchor x within-token phasor (both float64, phase mod 2 pi)
    const long long i_lo = (long long)SUB * N0 - S.c;              // subband index of sample 0 of the chunk
    for (int q = 0; q < m; ++q) {
        const long long iq = i_lo + (long long)SUB * q;             // first subband sample of token N0 + q
        for (int b = 0; b < K; ++b)
            exp_minus_2pi_i_turns(S.fc[b] * (double)iq / (double)K_SUB_SR,
                                  S.anc_re[(size_t)q * K + b], S.anc_im[(size_t)q * K + b]);
    }
    for (int s = 0; s < Snew; ++s) {
        const int qt = s / SUB, r = s % SUB;
        for (int b = 0; b < K; ++b) {
            const double ar = S.anc_re[(size_t)qt * K + b], ai = S.anc_im[(size_t)qt * K + b];
            const double sr = S.step_re[(size_t)b * SUB + r], si = S.step_im[(size_t)b * SUB + r];
            const double pr = ar * sr - ai * si, pi = ar * si + ai * sr;
            for (int ch = 0; ch < 2; ++ch) {
                double* re = vre + (size_t)(ch * K + b) * vlen + HIST + s;
                double* im = vim + (size_t)(ch * K + b) * vlen + HIST + s;
                const double vr = *re, vi = *im;
                *re = vr * pr - vi * pi;
                *im = vr * pi + vi * pr;
            }
        }
    }
    // ---- 8. stream start: there is no subband history before sample 0
    if (i_lo < 0) {
        const int nz = (int)std::min<long long>(Snew, -i_lo);
        for (int ch = 0; ch < 2; ++ch)
            for (int b = 0; b < K; ++b) {
                const size_t v0 = (size_t)(ch * K + b) * vlen + HIST;
                std::fill(vre + v0, vre + v0 + nz, 0.0);
                std::fill(vim + v0, vim + v0 + nz, 0.0);
            }
    }
    // ---- 9. |x| < 1e-12 -> exactly 0
    for (int ch = 0; ch < 2; ++ch)
        for (int b = 0; b < K; ++b) {
            const size_t v0 = (size_t)(ch * K + b) * vlen + HIST;
            for (int s = 0; s < Snew; ++s)
                if (std::sqrt(vre[v0 + s] * vre[v0 + s] + vim[v0 + s] * vim[v0 + s]) < K_TINY) {
                    vre[v0 + s] = 0.0;
                    vim[v0 + s] = 0.0;
                }
        }

    // ---- 10. bookkeeping
    S.ntok = N0 + m;
    if (real) A.tokens_in += m;
    const int k0 = kFramesPerToken * A.tokens_out;
    const int k1 = kFramesPerToken * std::min(tokens_complete(S, S.ntok), A.tokens_in);
    // ---- 11. subband history of the next chunk = the last hist_sub samples
    for (int ch = 0; ch < 2; ++ch)
        for (int b = 0; b < K; ++b) {
            const size_t v0 = (size_t)(ch * K + b) * vlen + Snew, h0 = (size_t)(ch * K + b) * HIST;
            for (int q = 0; q < HIST; ++q) {
                S.hist_re[h0 + q] = vre[v0 + q];
                S.hist_im[h0 + q] = vim[v0 + q];
            }
        }
    if (k1 <= k0) return;

    // ---- 12. local STFT (32, hop 8, centred, periodic Hann, ortho) of the newly complete frames.
    // Frame k covers subband samples [8k - 16, 8k + 16), i.e. v[8k - 16 - i_lo + HIST ..].
    out.assign((size_t)(k1 - k0) * kFeatureChannels * K, 0.0f);
    for (int kk = k0; kk < k1; ++kk) {
        const int p0 = (int)((long long)K_HOP * kk - K_STFT_HALF - i_lo) + HIST;
        if (p0 < 0 || p0 + N > vlen) throw std::logic_error("srf::dsp: internal: STFT window outside the subband buffer");
        for (int ch = 0; ch < 2; ++ch) {
            for (int b = 0; b < K; ++b) {
                const double* vr = vre + (size_t)(ch * K + b) * vlen + p0;
                const double* vi = vim + (size_t)(ch * K + b) * vlen + p0;
                for (int n = 0; n < N; ++n) {
                    S.fre[n] = vr[n] * S.win[n];
                    S.fim[n] = vi[n] * S.win[n];
                }
                fft32_rec<N, 1, -1, double, double>(S.spe.data() + (size_t)b * N, S.sim.data() + (size_t)b * N,
                                                    S.fre.data(), S.fim.data(), S.tw32r.data(), S.tw32i.data());
            }
            // channel = c * 64 + f * 2 + ri
            float* row = out.data() + ((size_t)(kk - k0) * kFeatureChannels + (size_t)ch * 64) * K;
            for (int b = 0; b < K; ++b)
                for (int f = 0; f < N; ++f) {
                    row[(size_t)(f * 2 + 0) * K + b] = (float)S.spe[(size_t)b * N + f];
                    row[(size_t)(f * 2 + 1) * K + b] = (float)S.sim[(size_t)b * N + f];
                }
        }
    }
    A.tokens_out = k1 / kFramesPerToken;
}

// ---------------------------------------------------------------------------------------------------------------
// StreamingSynthesis
#if defined(SRF_DSP_ACCELERATE_SYNTH)
constexpr int K_SYNTH_TILE_ROWS = 64;
#endif

struct SynthState {
    bool ok = false;
    // constants (backend.StreamingSynthesis.__init__)
    int lo = 0, hi = 0, lat0 = 0, d_min = 0, d_max = 0, n_taps = 0, n_hist = 0;
    int dmin_p[kFactor] = {0};                  // smallest d with a non-zero tap, per phase
    int64_t steps[kBands] = {0};                // 32-bit frequency steps of the modulator (units sr / 2^32 Hz)
    int64_t steps_m[kBands] = {0};              // phase advance per subband sample, mod 2^32
    double w64[K_NSTFT] = {0.0};                // periodic Hann
    double w_steady = 0.0;                      // sum of squared windows of 4 consecutive frames / hop (1.5)
    float scale[K_NSTFT] = {0.0f};              // w64[n] / (w_steady * sqrt(32))
    long long t_first = 0;                      // first output sample that can be non-zero (= initial samples_out)
    std::vector<double> psr_all, psi_all;       // [K][8] exp(j psi_k(delta)) = exp(j phi_k 60 delta), delta = 0..7
    float tw32r[K_NSTFT / 2] = {0.0f};          // cos / sin(2 pi j / 32)
    float tw32i[K_NSTFT / 2] = {0.0f};
    std::vector<float> bank_weights;            // [real, imag][K][n_taps][64], including the tap and its phasor
    // stream state
    std::vector<float> prev_re, prev_im;        // [K][3][32][8] windowed frames k_last - 2 .. k_last
    std::vector<float> tail_re, tail_im;        // [K][n_hist][8] last n_hist modulated baseband samples
    long long t_done = 0;                       // first output index that is not final yet
    long long j_next = 0;                       // first subband sample that is not final yet
    bool closed = false;
    std::vector<std::vector<float>> pending;    // final output blocks not handed out yet: [8][n] each
    // scratch (sizes fixed per push pattern; nothing grows with the stream)
    std::vector<float> s_re, s_im;              // [K][n + 4][32][8] windowed frames k0 - 3 .. k_last, + 1 absent frame
    std::vector<float> wb_re, wb_im;            // [K][n_hist + n_new][8] modulated baseband (re / im planes, 8 batches consecutive),
                                                //   history first; the synthesis kernel reads them in place
    std::vector<float> out;                     // [8][T * 64]: T output groups x 60 phases (padded to 64)
    std::vector<float> corr;                    // [n_new] edge normaliser
#if defined(SRF_DSP_ACCELERATE_SYNTH)
    std::vector<float> matrix_rows;             // One tile of input groups for the Accelerate synthesis bank
#endif
};

void synth_init(SynthState& S, const float* up_full, const float* f_center, int half_ms) {
    const int F = kFactor, K = kBands, sr = kSampleRate;
    if (!up_full || !f_center) throw std::invalid_argument("srf::dsp: StreamingSynthesis needs up_full and f_center");
    const int n_up = K_SYNTH_UP_LEN, centre = n_up / 2;

    // ---- stream_common.set_synth_half: keep only the taps [max(0, c - half), c + half] of sb_filter.up
    const int half = (int)((double)sr * half_ms / 2000.0);
    std::vector<double> up(n_up, 0.0);
    for (int i = std::max(0, centre - half); i <= std::min(n_up - 1, centre + half); ++i) up[i] = up_full[i];
    int lo = 0, hi = -1;
    for (int i = 0; i < n_up; ++i)
        if (up[i] != 0.0) { lo = i - centre; break; }
    for (int i = n_up - 1; i >= 0; --i)
        if (up[i] != 0.0) { hi = i - centre; break; }
    if (hi < lo) throw std::invalid_argument("srf::dsp: the synthesis low-pass is all zeros");

    // ---- polyphase low-pass on the time lattice t = 60 m + lat0 + p
    const int lat0 = py_mod(lo, F);
    const int d_min = -floor_div(-(lo - lat0 - (F - 1)), F);   // backend.py: -(-(lo - lat0 - (factor - 1)) // factor)
    const int d_max = floor_div(hi - lat0, F);
    const int n_taps = d_max - d_min + 1;
    std::vector<double> H((size_t)F * n_taps, 0.0);           // H[p][d']: tap o = 60 (d' + d_min) + lat0 + p
    for (int p = 0; p < F; ++p)
        for (int d = 0; d < n_taps; ++d) {
            const int idx = centre + F * (d + d_min) + lat0 + p;
            if (idx >= 0 && idx < n_up) H[(size_t)p * n_taps + d] = up[idx];
        }
    S.lo = lo; S.hi = hi; S.lat0 = lat0; S.d_min = d_min; S.d_max = d_max; S.n_taps = n_taps;
    S.n_hist = std::max(0, -2 * d_min);
    for (int p = 0; p < F; ++p) {
        int dm = d_max + 1;
        for (int d = 0; d < n_taps; ++d)
            if (H[(size_t)p * n_taps + d] != 0.0) { dm = d + d_min; break; }
        S.dmin_p[p] = dm;
    }

    // ---- modulation.  The released modulator exp(j phi_k t) depends on the output time t only; with t = 60 j + o
    //      exp(j phi_k t) = exp(j psi_k(j)) * exp(j phi_k o)  (exact: the 32-bit phase words add mod 2^32).  The baseband is
    //      modulated per subband sample (see synth_push) and the taps carry the phasor at their own offset:
    //      K[p, k, d'] = (60 H[p, d], phasor) with d = d_max - d', o = 60 d + lat0 + p      (backend.py: wt)
    const size_t coefficients = (size_t)K * n_taps;
    const size_t plane = coefficients * K_SYNTH_PHASE;
    S.bank_weights.assign(2 * plane, 0.0f);
    float* real_weights = S.bank_weights.data();
    float* imag_weights = real_weights + plane;
#if defined(SRF_DSP_ACCELERATE_SYNTH)
    if (__builtin_available(macOS 15.0, *))
        S.matrix_rows.resize(2 * coefficients * K_SYNTH_TILE_ROWS);
#endif
    S.psr_all.assign((size_t)K * 8, 0.0);
    S.psi_all.assign((size_t)K * 8, 0.0);
    for (int k = 0; k < K; ++k) {
        S.steps[k] = phase_steps(f_center[k], sr);
        S.steps_m[k] = (S.steps[k] * F) & K_PHASE_MASK;
        for (int d = 0; d < n_taps; ++d) {
            const int64_t o = (int64_t)F * (d_max - d) + lat0;
            for (int p = 0; p < F; ++p) {
                double c, s;
                expj_word(S.steps[k] * (o + p), c, s);
                const double g = F * H[(size_t)p * n_taps + (n_taps - 1 - d)];   // g = (factor * H)[:, ::-1]: d <-> d_max - d'
                real_weights[((size_t)k * n_taps + d) * K_SYNTH_PHASE + p] = (float)(g * c);
                imag_weights[((size_t)k * n_taps + d) * K_SYNTH_PHASE + p] = (float)(-g * s);
            }
        }
        for (int dl = 0; dl < 8; ++dl)
            expj_word(S.steps_m[k] * dl, S.psr_all[(size_t)k * 8 + dl], S.psi_all[(size_t)k * 8 + dl]);
    }

    // ---- inverse ortho DFT (32) with the analysis-window normalisation folded in (backend.py: w64, w_steady, dft_t)
    double sum = 0.0;
    for (int n = 0; n < K_NSTFT; ++n) {
        S.w64[n] = 0.5 - 0.5 * std::cos(2.0 * K_PI * n / K_NSTFT);
        sum += S.w64[n] * S.w64[n];
    }
    S.w_steady = sum / K_HOP;
    for (int n = 0; n < K_NSTFT; ++n) S.scale[n] = (float)(S.w64[n] / (S.w_steady * std::sqrt((double)K_NSTFT)));
    for (int j = 0; j < K_NSTFT / 2; ++j) {
        S.tw32r[j] = (float)std::cos(2.0 * K_PI * j / K_NSTFT);
        S.tw32i[j] = (float)std::sin(2.0 * K_PI * j / K_NSTFT);
    }
    S.t_first = std::max(0, lo);                 // j_first = max(0, 8 * first_frame - 16) = 0: t_first = max(0, 60 * 0 + lo)
    S.prev_re.assign((size_t)K * 3 * K_NSTFT * K_BATCH, 0.0f);
    S.prev_im.assign((size_t)K * 3 * K_NSTFT * K_BATCH, 0.0f);
    S.tail_re.assign((size_t)K * S.n_hist * K_BATCH, 0.0f);
    S.tail_im.assign((size_t)K * S.n_hist * K_BATCH, 0.0f);
    S.ok = true;
}

// backend.StreamingSynthesis.reset
void synth_reset(SynthState& S) {
    std::fill(S.prev_re.begin(), S.prev_re.end(), 0.0f);
    std::fill(S.prev_im.begin(), S.prev_im.end(), 0.0f);
    std::fill(S.tail_re.begin(), S.tail_re.end(), 0.0f);
    std::fill(S.tail_im.begin(), S.tail_im.end(), 0.0f);
    S.t_done = S.t_first;
    S.j_next = 0;
    S.closed = false;
    S.pending.clear();
}

// self.tail = buf[..., n_new:]: the last n_hist modulated baseband samples of wb (L = n_hist + n_new rows).
void synth_keep_tail(SynthState& S, int L) {
    const size_t hrow = (size_t)S.n_hist * K_BATCH, row = (size_t)L * K_BATCH, last = row - hrow;   // rows [n_new, L)
    for (int k = 0; k < kBands; ++k) {
        std::memcpy(S.tail_re.data() + (size_t)k * hrow, S.wb_re.data() + (size_t)k * row + last, hrow * sizeof(float));
        std::memcpy(S.tail_im.data() + (size_t)k * hrow, S.wb_im.data() + (size_t)k * row + last, hrow * sizeof(float));
    }
}

// backend.StreamingSynthesis._t_end: first output index (exclusive) that is final when the subband samples < j_end are.
long long synth_t_end(const SynthState& S, long long j_end) {
    long long t = std::numeric_limits<long long>::max();
    for (int p = 0; p < kFactor; ++p) t = std::min(t, kFactor * (j_end + S.dmin_p[p]) + S.lat0 + p);
    return t;
}

// backend.StreamingSynthesis._edge_corr: steady-state normaliser / actual normaliser (first_frame = 0).  Fills corr[q] with
// the factor of subband sample j0 + q (1 where the steady state holds); returns true if any edge sample is present.
bool synth_edge_corr(const SynthState& S, long long j0, int count, long long k_end, float* corr) {
    bool any = false;
    for (int q = 0; q < count; ++q) {
        const long long j = j0 + q;
        bool edge = (j + K_STFT_HALF) < K_NSTFT;                               // inside the first frame's segment
        if (k_end >= 0) edge = edge || ((K_HOP * k_end + K_STFT_HALF - 1) - j) < K_NSTFT;   // inside the last real frame's
        corr[q] = 1.0f;
        if (!edge) continue;
        any = true;
        const long long k_lo = -floor_div_ll(-(j - (K_STFT_HALF - 1)), K_HOP);   // ceil((j - 15) / 8)
        double w = 0.0;
        for (int qq = 0; qq < K_NSTFT / K_HOP; ++qq) {
            const long long kk = k_lo + qq, off = j - K_HOP * kk + K_STFT_HALF;
            if (off < 0 || off >= K_NSTFT || kk < 0) continue;
            if (k_end >= 0 && kk > k_end) continue;
            w += S.w64[off] * S.w64[off];
        }
        corr[q] = w > 0.0 ? (float)(S.w_steady / w) : 0.0f;
    }
    return any;
}

// Inverse ortho DFT (32) x window / steady-state normaliser of the n frames i0 .. i0 + n - 1 of est ([stem][channel][band]
// [n_total][32]): rows 3 .. n + 2 of s_re / s_im.
void synth_istft(SynthState& S, const std::complex<float>* est, int n_total, int i0, int n, int rows) {
    const int K = kBands, NB = K_BATCH, N = K_NSTFT;
    float* sre = S.s_re.data();
    float* sim = S.s_im.data();
#if SRF_DSP_NEON
    // four (stem, channel) batches share the twiddles: one lane per batch
    for (int k = 0; k < K; ++k)
        for (int i = 0; i < n; ++i)
            for (int b0 = 0; b0 < NB; b0 += 4) {
                const float* src[4];
                for (int q = 0; q < 4; ++q)
                    src[q] = reinterpret_cast<const float*>(est + (((size_t)(b0 + q) * K + k) * n_total + (i0 + i)) * N);
                float32x4_t xr[N], xi[N], or_[N], oi_[N];
                for (int f = 0; f < N; ++f) {
                    const float32x2x2_t z01 = vzip_f32(vld1_f32(src[0] + 2 * f), vld1_f32(src[1] + 2 * f));
                    const float32x2x2_t z23 = vzip_f32(vld1_f32(src[2] + 2 * f), vld1_f32(src[3] + 2 * f));
                    xr[f] = vcombine_f32(z01.val[0], z23.val[0]);
                    xi[f] = vcombine_f32(z01.val[1], z23.val[1]);
                }
                fft32_rec<N, 1, 1, float32x4_t, float>(or_, oi_, xr, xi, S.tw32r, S.tw32i);
                float* dr = sre + ((size_t)k * rows + 3 + i) * N * NB + b0;
                float* di = sim + ((size_t)k * rows + 3 + i) * N * NB + b0;
                for (int nn = 0; nn < N; ++nn) {
                    vst1q_f32(dr + (size_t)NB * nn, vmulq_n_f32(or_[nn], S.scale[nn]));
                    vst1q_f32(di + (size_t)NB * nn, vmulq_n_f32(oi_[nn], S.scale[nn]));
                }
            }
#else
    float xr[N], xi[N], or_[N], oi_[N];
    for (int b = 0; b < NB; ++b)
        for (int k = 0; k < K; ++k)
            for (int i = 0; i < n; ++i) {
                const float* src = reinterpret_cast<const float*>(est + (((size_t)b * K + k) * n_total + (i0 + i)) * N);
                for (int f = 0; f < N; ++f) {
                    xr[f] = src[2 * f];
                    xi[f] = src[2 * f + 1];
                }
                fft32_rec<N, 1, 1, float, float>(or_, oi_, xr, xi, S.tw32r, S.tw32i);
                float* dr = sre + ((size_t)k * rows + 3 + i) * N * NB + b;
                float* di = sim + ((size_t)k * rows + 3 + i) * N * NB + b;
                for (int nn = 0; nn < N; ++nn) {
                    dr[(size_t)NB * nn] = or_[nn] * S.scale[nn];
                    di[(size_t)NB * nn] = oi_[nn] * S.scale[nn];
                }
            }
#endif
}

#if SRF_DSP_NEON
// One 16-phase block of the synthesis bank for 4 batches and one output group:
// y_b[p] += sum_d' (K_re[k, d', p] * Re w_b[k, m - d_max + d'] + K_im[k, d', p] * Im w_b[k, m - d_max + d']).
// ar / ai point at the first source sample (d' = 0) of the group, y at phase `ph` of the group.  16 accumulators, 8 data
// registers, 2 temporaries: everything stays in registers.
template <int NV>
inline void synth_quad(const float* const (&ar)[4], const float* const (&ai)[4], const float* kr, const float* ki, int n_taps, int ph,
                       float* const (&y)[4]) {
    const int P = K_SYNTH_PHASE;
    float32x4_t a[NV], e[NV], f[NV], g[NV];
    for (int v = 0; v < NV; ++v) a[v] = e[v] = f[v] = g[v] = vdupq_n_f32(0.f);
    for (int d = 0; d < n_taps; ++d) {
        const float32x4_t r0 = vdupq_n_f32(ar[0][d]), i0 = vdupq_n_f32(ai[0][d]);
        const float32x4_t r1 = vdupq_n_f32(ar[1][d]), i1 = vdupq_n_f32(ai[1][d]);
        const float32x4_t r2 = vdupq_n_f32(ar[2][d]), i2 = vdupq_n_f32(ai[2][d]);
        const float32x4_t r3 = vdupq_n_f32(ar[3][d]), i3 = vdupq_n_f32(ai[3][d]);
        const float* krp = kr + (size_t)d * P + ph;
        const float* kip = ki + (size_t)d * P + ph;
        for (int v = 0; v < NV; ++v) {
            const float32x4_t cr = vld1q_f32(krp + 4 * v), ci = vld1q_f32(kip + 4 * v);
            // y += K_re * Re w + K_im * Im w  with (K_re, K_im) = 60 H (cos(phi o), -sin(phi o))  = 60 H Re(e^{j phi o} w)
            a[v] = vmlaq_f32(vmlaq_f32(a[v], r0, cr), i0, ci);
            e[v] = vmlaq_f32(vmlaq_f32(e[v], r1, cr), i1, ci);
            f[v] = vmlaq_f32(vmlaq_f32(f[v], r2, cr), i2, ci);
            g[v] = vmlaq_f32(vmlaq_f32(g[v], r3, cr), i3, ci);
        }
    }
    for (int v = 0; v < NV; ++v) {
        vst1q_f32(y[0] + ph + 4 * v, vaddq_f32(vld1q_f32(y[0] + ph + 4 * v), a[v]));
        vst1q_f32(y[1] + ph + 4 * v, vaddq_f32(vld1q_f32(y[1] + ph + 4 * v), e[v]));
        vst1q_f32(y[2] + ph + 4 * v, vaddq_f32(vld1q_f32(y[2] + ph + 4 * v), f[v]));
        vst1q_f32(y[3] + ph + 4 * v, vaddq_f32(vld1q_f32(y[3] + ph + 4 * v), g[v]));
    }
}
#endif

#if SRF_DSP_NEON
// One block of NV * 4 phases (starting at `ph`) of the synthesis bank for 4 (stem, channel) batches and one output group:
//   y_b[p] += sum_d' (K_re[k, d', p] * Re w_b[d'] + K_im[k, d', p] * Im w_b[d'])
// wr / wi: the band's modulated baseband at the group's first source sample, re / im planes with the 8 batches consecutive
// ([K][L][8]), the 4 batches read at offsets 0..3; kr / ki: the band's kernel [n_taps][64]; y: the group's 64 phases of the
// 4 batches.  Lanes = phases, so every FMA multiplies one data value by 4 kernel values.  The block is the unit of register
// allocation (kept out of line on purpose).  NV = 5 (20 phases x 4 batches) was the fastest of the blockings measured, all of
// which lie within 2.3 .. 2.9 ms per push: the kernel is bound by the core's vector FMA rate (38 M vector FMAs per push at
// about 17 G/s), not by registers or caches.
template <int NV>
SRF_NOINLINE void synth_blk(const float* wr, const float* wi, const float* kr, const float* ki, int n_taps, int ph, float* const (&y)[4]) {
    const int P = K_SYNTH_PHASE, NB = K_BATCH;
    float32x4_t a[NV], e[NV], f[NV], g[NV];
    for (int v = 0; v < NV; ++v) a[v] = e[v] = f[v] = g[v] = vdupq_n_f32(0.f);
    for (int d = 0; d < n_taps; ++d) {
        const float32x4_t r = vld1q_f32(wr + (size_t)d * NB), im = vld1q_f32(wi + (size_t)d * NB);
        const float32x4_t r0 = vdupq_laneq_f32(r, 0), r1 = vdupq_laneq_f32(r, 1), r2 = vdupq_laneq_f32(r, 2), r3 = vdupq_laneq_f32(r, 3);
        const float32x4_t i0 = vdupq_laneq_f32(im, 0), i1 = vdupq_laneq_f32(im, 1), i2 = vdupq_laneq_f32(im, 2), i3 = vdupq_laneq_f32(im, 3);
        for (int v = 0; v < NV; ++v) {
            const float32x4_t cr = vld1q_f32(kr + (size_t)d * P + ph + 4 * v), ci = vld1q_f32(ki + (size_t)d * P + ph + 4 * v);
            // y += K_re * Re w + K_im * Im w   with (K_re, K_im) = 60 H (cos(phi o), -sin(phi o)) = 60 H Re(e^{j phi o} w)
            a[v] = vmlaq_f32(vmlaq_f32(a[v], r0, cr), i0, ci);
            e[v] = vmlaq_f32(vmlaq_f32(e[v], r1, cr), i1, ci);
            f[v] = vmlaq_f32(vmlaq_f32(f[v], r2, cr), i2, ci);
            g[v] = vmlaq_f32(vmlaq_f32(g[v], r3, cr), i3, ci);
        }
    }
    for (int v = 0; v < NV; ++v) {
        vst1q_f32(y[0] + ph + 4 * v, vaddq_f32(vld1q_f32(y[0] + ph + 4 * v), a[v]));
        vst1q_f32(y[1] + ph + 4 * v, vaddq_f32(vld1q_f32(y[1] + ph + 4 * v), e[v]));
        vst1q_f32(y[2] + ph + 4 * v, vaddq_f32(vld1q_f32(y[2] + ph + 4 * v), f[v]));
        vst1q_f32(y[3] + ph + 4 * v, vaddq_f32(vld1q_f32(y[3] + ph + 4 * v), g[v]));
    }
}
#endif

#if defined(SRF_DSP_ACCELERATE_SYNTH)
void synth_matrix(SynthState& S, int length, int start, int groups, float* output) {
    const int taps = kBands * S.n_taps;
    const int columns = 2 * taps;
    // Each row gathers the input taps for one output group. The weight matrix produces
    // all phases for that group, summing the real and imaginary products over the bands.
    for (int batch = 0; batch < K_BATCH; ++batch)
        for (int first = 0; first < groups; first += K_SYNTH_TILE_ROWS) {
            const int rows = std::min(groups - first, K_SYNTH_TILE_ROWS);
            for (int row = 0; row < rows; ++row) {
                float* real = S.matrix_rows.data() + (size_t)row * columns;
                float* imag = real + taps;
                for (int band = 0; band < kBands; ++band) {
                    const size_t offset = ((size_t)band * length + start + first + row) * K_BATCH + batch;
                    for (int tap = 0; tap < S.n_taps; ++tap) {
                        const size_t i = offset + (size_t)tap * K_BATCH;
                        *real++ = S.wb_re[i];
                        *imag++ = S.wb_im[i];
                    }
                }
            }
            cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans, rows, K_SYNTH_PHASE, columns,
                        1.0f, S.matrix_rows.data(), columns, S.bank_weights.data(), K_SYNTH_PHASE,
                        0.0f, output + ((size_t)batch * groups + first) * K_SYNTH_PHASE, K_SYNTH_PHASE);
        }
}
#endif

// The synthesis bank:  out[b][(m - m_a) * 64 + p] = sum over bands k of
//   sum_d' (K_re[k, d', p] * Re w_b[k, m - d_max + d'] + K_im[k, d', p] * Im w_b[k, m - d_max + d'])
// for the T output groups m_a .. m_a + T - 1; w = S.wb_re / S.wb_im ([K][L][8]), subband sample (j0 - n_hist) in row 0;
// s0 = row of subband sample m_a - d_max.  The 128 bands x 13 taps x 2 x 8 batches x 5760 samples = 153 M multiply-adds of one
// push are the bulk of the synthesis cost: about 2.3 ms of the 2.7 ms of a push of 12 frames on this machine.
void synth_kernel(SynthState& S, int L, int s0, int T, float* out) {
    const int K = kBands, NB = K_BATCH, NT = S.n_taps, P = K_SYNTH_PHASE;
#if defined(SRF_DSP_ACCELERATE_SYNTH)
    if (__builtin_available(macOS 15.0, *)) {
        const auto previous = BLASGetThreading();
        // Keep the matrix computation on this worker so it leaves the other cores available.
        if (BLASSetThreading(BLAS_THREADING_SINGLE_THREADED) == 0) {
            synth_matrix(S, L, s0, T, out);
            BLASSetThreading(previous);
            return;
        }
    }
#endif
    const float* kre = S.bank_weights.data();
    const float* kim = kre + (size_t)K * NT * P;
    std::fill(out, out + (size_t)NB * T * P, 0.0f);
#if SRF_DSP_NEON
    // Loop order: phase block, band, output group, batch quad.  The output is accumulated over the 128 bands with a
    // read-modify-write.  While the groups are looped, the band's kernel slice (6.7 KB) and its source rows stay in L1.
    // (Band outermost measured the same.)
    for (int ph = 0; ph < kFactor; ph += 4 * 5)                     // 60 phases = 3 blocks of 20
        for (int k = 0; k < K; ++k) {
            const float* kr = kre + (size_t)k * NT * P;
            const float* ki = kim + (size_t)k * NT * P;
            const size_t off = ((size_t)k * L + s0) * NB;
            for (int g = 0; g < T; ++g)
                for (int b0 = 0; b0 < NB; b0 += 4) {
                    float* y[4];
                    for (int q = 0; q < 4; ++q) y[q] = out + (size_t)(b0 + q) * T * P + (size_t)g * P;
                    synth_blk<5>(S.wb_re.data() + off + (size_t)g * NB + b0, S.wb_im.data() + off + (size_t)g * NB + b0, kr, ki, NT, ph, y);
                }
        }
#else
    // A band's tap rows fit in L1. Accumulate its 60 phases (padded to 64) in
    // parallel, keeping the reference order of the taps and bands in each lane.
    for (int k = 0; k < K; ++k) {
        const float* kr = kre + (size_t)k * NT * P;
        const float* ki = kim + (size_t)k * NT * P;
        for (int g = 0; g < T; ++g) {
            for (int b = 0; b < NB; ++b) {
                const size_t row = ((size_t)k * L + s0 + g) * NB + b;
                alignas(32) float part[P]{};
                for (int d = 0; d < NT; ++d) {
                    const float re = S.wb_re[row + (size_t)d * NB];
                    const float im = S.wb_im[row + (size_t)d * NB];
                    for (int p = 0; p < P; ++p)
                        part[p] = (part[p] + re * kr[d * P + p]) + im * ki[d * P + p];
                }
                float* dst = out + ((size_t)b * T + g) * P;
                for (int p = 0; p < P; ++p) dst[p] += part[p];
            }
        }
    }
#endif
}

// backend.StreamingSynthesis._push: the n consecutive fine frames i0 .. i0 + n - 1 of est (global index frames_in at entry);
// `closing` = the absent zero frames of flush().
void synth_push(SynthState& S, StreamingSynthesis& B, const std::complex<float>* est, int n_total, int i0, int n, bool closing) {
    const int K = kBands, F = kFactor, NB = K_BATCH, N = K_NSTFT;
    const int k0 = B.frames_in;                                           // global index of the first frame (first_frame = 0)
    const long long k_end = closing ? (long long)k0 - 1 : -1;             // last real frame while closing
    const int rows = n + 4;                                               // frames k0 - 3 .. k_last, + 1 absent frame
    const size_t srow = (size_t)N * NB;

    // ---- S: rows 0..2 = the last 3 windowed frames (prev3), rows 3..n + 2 = the new frames, row n + 3 = the absent frame.
    //      Every row is written here or by the inverse DFT, so the buffers are only resized, never filled.
    S.s_re.resize((size_t)K * rows * N * NB);
    S.s_im.resize((size_t)K * rows * N * NB);
    for (int k = 0; k < K; ++k) {
        std::memcpy(S.s_re.data() + (size_t)k * rows * srow, S.prev_re.data() + (size_t)k * 3 * srow, 3 * srow * sizeof(float));
        std::memcpy(S.s_im.data() + (size_t)k * rows * srow, S.prev_im.data() + (size_t)k * 3 * srow, 3 * srow * sizeof(float));
        std::fill(S.s_re.data() + ((size_t)k * rows + n + 3) * srow, S.s_re.data() + ((size_t)k * rows + n + 4) * srow, 0.0f);
        std::fill(S.s_im.data() + ((size_t)k * rows + n + 3) * srow, S.s_im.data() + ((size_t)k * rows + n + 4) * srow, 0.0f);
    }
    synth_istft(S, est, n_total, i0, n, rows);                            // inverse DFT x window / steady-state normaliser
    for (int k = 0; k < K; ++k) {                                         // prev3 = frames k_last - 2 .. k_last
        std::memcpy(S.prev_re.data() + (size_t)k * 3 * srow, S.s_re.data() + ((size_t)k * rows + n) * srow, 3 * srow * sizeof(float));
        std::memcpy(S.prev_im.data() + (size_t)k * 3 * srow, S.s_im.data() + ((size_t)k * rows + n) * srow, 3 * srow * sizeof(float));
    }
    B.frames_in += n;

    // ---- which subband samples are final now?  j needs the frames ceil((j - 15) / 8) .. floor((j + 16) / 8), the last one only
    //      with window offset 0 (the periodic Hann is exactly zero there): j <= 8 k_last - 8 while the stream is open.
    const long long j0 = S.j_next;
    const long long j_end = closing ? (K_HOP * ((long long)k0 - 1) + K_STFT_HALF) : (K_HOP * (long long)(k0 + n - 1) - K_HOP + 1);
    const long long n_new_ll = j_end - j0;
    if (n_new_ll <= 0) return;
    const int n_new = (int)n_new_ll;

    // ---- overlap-add, edge normaliser and modulation in one pass over the newly final subband samples j0 .. j_end - 1:
    //      bb[j] = w[r + 24] a_{k' - 1} + w[r + 16] a_{k'} + w[r + 8] a_{k' + 1} + w[r] a_{k' + 2}   (j = 8 k' + r)
    //      w[j]  = bb[j] * corr[j] * exp(j psi_k(j)),   psi_k(j) = exp(j phi_k 60 j) = anchor(j0 + 8 q8) * exp(j psi_k(q mod 8))
    //      written into the band-major planes wb_re / wb_im [K][L][8] (rows 0 .. n_hist - 1 = the history tail).
    const int L = S.n_hist + n_new;
    S.wb_re.resize((size_t)K * L * NB);
    S.wb_im.resize((size_t)K * L * NB);
    S.corr.resize(n_new);
    synth_edge_corr(S, j0, n_new, k_end, S.corr.data());
    const long long base_j = K_HOP * ((long long)k0 - 2);                // subband sample 8 (k0 - 2) + 0
    for (int k = 0; k < K; ++k) {
        const size_t row = (size_t)L * NB, hrow = (size_t)S.n_hist * NB;
        std::memcpy(S.wb_re.data() + (size_t)k * row, S.tail_re.data() + (size_t)k * hrow, hrow * sizeof(float));
        std::memcpy(S.wb_im.data() + (size_t)k * row, S.tail_im.data() + (size_t)k * hrow, hrow * sizeof(float));
        const float* sre = S.s_re.data() + (size_t)k * rows * srow;
        const float* sim = S.s_im.data() + (size_t)k * rows * srow;
        float* wrp = S.wb_re.data() + (size_t)k * row + hrow;
        float* wip = S.wb_im.data() + (size_t)k * row + hrow;
        const int64_t sm = S.steps_m[k];
        const double* psr = S.psr_all.data() + (size_t)k * 8;
        const double* psi = S.psi_all.data() + (size_t)k * 8;
        double are = 0.0, aim = 0.0;
        for (int q = 0; q < n_new; ++q) {
            if ((q & 7) == 0) expj_word(sm * (j0 + q), are, aim);
            const int dl = q & 7;
            const float cf = (float)((are * psr[dl] - aim * psi[dl]) * S.corr[q]);
            const float sf = (float)((are * psi[dl] + aim * psr[dl]) * S.corr[q]);
            const long long t = j0 + q - base_j;
            const size_t idx = ((size_t)(t / K_HOP) * N + (size_t)(t % K_HOP)) * NB;
#if SRF_DSP_NEON
            for (int b = 0; b < NB; b += 4) {
                const float32x4_t br = vaddq_f32(vaddq_f32(vaddq_f32(vld1q_f32(sre + idx + 24 * NB + b), vld1q_f32(sre + idx + srow + 16 * NB + b)),
                                                          vld1q_f32(sre + idx + 2 * srow + 8 * NB + b)),
                                                vld1q_f32(sre + idx + 3 * srow + b));
                const float32x4_t bi = vaddq_f32(vaddq_f32(vaddq_f32(vld1q_f32(sim + idx + 24 * NB + b), vld1q_f32(sim + idx + srow + 16 * NB + b)),
                                                          vld1q_f32(sim + idx + 2 * srow + 8 * NB + b)),
                                                vld1q_f32(sim + idx + 3 * srow + b));
                vst1q_f32(wrp + (size_t)q * NB + b, vsubq_f32(vmulq_n_f32(br, cf), vmulq_n_f32(bi, sf)));
                vst1q_f32(wip + (size_t)q * NB + b, vaddq_f32(vmulq_n_f32(br, sf), vmulq_n_f32(bi, cf)));
            }
#else
            for (int b = 0; b < NB; ++b) {
                const float br = sre[idx + 24 * NB + b] + sre[idx + srow + 16 * NB + b] + sre[idx + 2 * srow + 8 * NB + b] + sre[idx + 3 * srow + b];
                const float bi = sim[idx + 24 * NB + b] + sim[idx + srow + 16 * NB + b] + sim[idx + 2 * srow + 8 * NB + b] + sim[idx + 3 * srow + b];
                wrp[(size_t)q * NB + b] = br * cf - bi * sf;
                wip[(size_t)q * NB + b] = br * sf + bi * cf;
            }
#endif
        }
    }
    S.j_next = j_end;

    // ---- synthesis bank on the time lattice t = 60 m + lat0 + p
    const long long t_a = S.t_done, t_end = synth_t_end(S, j_end);
    if (t_end <= t_a) {                                                   // nothing final yet: only keep history
        synth_keep_tail(S, L);
        return;
    }
    const long long m_a = floor_div_ll(t_a - S.lat0, F), m_b = floor_div_ll(t_end - 1 - S.lat0, F) + 1;
    const int T = (int)(m_b - m_a);
    const long long s0 = m_a - S.d_max - j0 + S.n_hist;                   // buffer row of subband sample m_a - d_max
    if (s0 < 0 || s0 + S.n_taps - 1 + T > L) throw std::logic_error("srf::dsp: internal: synthesis buffer too short");
    S.out.resize((size_t)NB * T * K_SYNTH_PHASE);
    synth_kernel(S, L, (int)s0, T, S.out.data());
    synth_keep_tail(S, L);

    // out[b][(m - m_a) * 64 + p] is output sample t = 60 m + lat0 + p; hand out [t_a, t_end) as [8][n_out]
    const int a = (int)(t_a - F * m_a - S.lat0);
    const int e = (int)((m_b - 1 - m_a) * F + (t_end - F * (m_b - 1) - S.lat0));
    const int n_out = e - a;                                              // == t_end - t_a
    std::vector<float> block((size_t)NB * n_out);
    for (int b = 0; b < NB; ++b)
        for (int i = a; i < e; ++i) {
            const int g = i / F, p = i % F;
            block[(size_t)b * n_out + (i - a)] = S.out[((size_t)b * T + g) * K_SYNTH_PHASE + p];
        }
    S.pending.push_back(std::move(block));
    S.t_done = t_end;
}

}  // namespace

// ---------------------------------------------------------------------------------------------------------------
// Public interface (dsp.hpp)

Bank build_bank_symmetric(const float* sb_w, int n_taps_src, double half_ms) { return build_bank_impl(sb_w, n_taps_src, half_ms); }

StreamingAnalysis::StreamingAnalysis(const Bank& bank) {
    AnalysisState& S = make_state<StreamingAnalysis, AnalysisState>(this);
    analysis_init(S, bank);
    tokens_in = 0;
    tokens_out = 0;
    latency_tokens = S.latency;
    future = S.future;
    reset();
}

void StreamingAnalysis::reset() {
    AnalysisState& S = get_state<StreamingAnalysis, AnalysisState>(this);
    std::fill(S.xhist.begin(), S.xhist.end(), 0.0f);
    std::fill(S.hist_re.begin(), S.hist_re.end(), 0.0);
    std::fill(S.hist_im.begin(), S.hist_im.end(), 0.0);
    S.ntok = 0;
    S.flushed = false;
    tokens_in = 0;
    tokens_out = 0;
}

std::vector<float> StreamingAnalysis::push(const float* x, int n) {
    AnalysisState& S = get_state<StreamingAnalysis, AnalysisState>(this);
    if (n < 0 || n % kSamplesPerToken != 0) throw std::invalid_argument("srf::dsp: push() needs a multiple of 1920 samples");
    if (n == 0) return {};
    if (!x) throw std::invalid_argument("srf::dsp: push() needs audio");
    if (S.flushed) throw std::logic_error("srf::dsp: flush() ended this stream: call reset() before pushing new audio");
    std::vector<float> out;
    const int m = n / kSamplesPerToken;
    for (int a = 0; a < m; a += S.max_chunk) {                // frontend._chunks: at most max_chunk_tokens per internal step
        const int mm = std::min(S.max_chunk, m - a);
        if (a == 0) {
            analysis_chunk(S, *this, x + (size_t)a * kSamplesPerToken, n, mm, true, out);
        } else {
            std::vector<float> part;
            analysis_chunk(S, *this, x + (size_t)a * kSamplesPerToken, n, mm, true, part);
            if (!part.empty()) out.insert(out.end(), part.begin(), part.end());
        }
    }
    return out;
}

std::vector<float> StreamingAnalysis::flush() {
    AnalysisState& S = get_state<StreamingAnalysis, AnalysisState>(this);
    if (tokens_out >= tokens_in) return {};                    // nothing left (frontend.py: the stream stays usable)
    std::vector<float> out;
    const int nz = std::min(S.max_chunk, S.latency);
    const std::vector<float> zeros((size_t)2 * kSamplesPerToken * nz, 0.0f);   // `latency_tokens` zero tokens
    for (int a = 0; a < S.latency; a += S.max_chunk) {
        const int mm = std::min(S.max_chunk, S.latency - a);
        if (a == 0) {
            analysis_chunk(S, *this, zeros.data(), kSamplesPerToken * nz, mm, false, out);
        } else {
            std::vector<float> part;
            analysis_chunk(S, *this, zeros.data(), kSamplesPerToken * nz, mm, false, part);
            if (!part.empty()) out.insert(out.end(), part.begin(), part.end());
        }
    }
    if (tokens_out != tokens_in) throw std::runtime_error("srf::dsp: internal: flush() did not complete every token");
    S.flushed = true;
    return out;
}

StreamingSynthesis::StreamingSynthesis(const float* up_full, const float* f_center, int half_ms) {
    SynthState& S = make_state<StreamingSynthesis, SynthState>(this);
    synth_init(S, up_full, f_center, half_ms);
    frames_in = 0;
    reset();
}

void StreamingSynthesis::reset() {
    SynthState& S = get_state<StreamingSynthesis, SynthState>(this);
    synth_reset(S);
    frames_in = 0;
    samples_out = S.t_first;
}

void StreamingSynthesis::push_frames(const std::complex<float>* est, int n_frames) {
    SynthState& S = get_state<StreamingSynthesis, SynthState>(this);
    if (S.closed) throw std::logic_error("srf::dsp: flush() was called: the stream is closed, call reset() to start a new one");
    if (!est || n_frames < 1)
        throw std::invalid_argument("srf::dsp: push_frames needs est = [stem][channel][band][n >= 1 frames][32] complex");
    for (int start = 0; start < n_frames; start += K_SYNTH_MAX_FRAMES)   // bounds the intermediate sizes, same result
        synth_push(S, *this, est, n_frames, start, std::min(K_SYNTH_MAX_FRAMES, n_frames - start), false);
}

std::vector<float> StreamingSynthesis::read() {
    SynthState& S = get_state<StreamingSynthesis, SynthState>(this);
    if (S.pending.empty()) return {};
    size_t total = 0;
    for (const std::vector<float>& blk : S.pending) total += blk.size() / K_BATCH;
    std::vector<float> out(total * K_BATCH);                   // torch.cat(self._pending, dim=-1): [(stem * 2 + channel) * n + t]
    size_t off = 0;
    for (std::vector<float>& blk : S.pending) {
        const size_t len = blk.size() / K_BATCH;
        for (int b = 0; b < K_BATCH; ++b)
            std::memcpy(out.data() + (size_t)b * total + off, blk.data() + (size_t)b * len, len * sizeof(float));
        off += len;
    }
    S.pending.clear();
    samples_out = S.t_done;
    return out;
}

std::vector<float> StreamingSynthesis::flush() {
    SynthState& S = get_state<StreamingSynthesis, SynthState>(this);
    if (!S.closed) {
        S.closed = true;
        if (frames_in > 0) {                                   // N_FFT // HOP - 1 absent frames finalise everything pushed
            const int nf = K_NSTFT / K_HOP - 1;
            const std::vector<std::complex<float>> zeros((size_t)K_BATCH * kBands * nf * K_NSTFT, std::complex<float>(0.0f, 0.0f));
            synth_push(S, *this, zeros.data(), nf, 0, nf, true);
        }
    }
    return read();
}

long long StreamingSynthesis::final_sample() const { return get_state<StreamingSynthesis, SynthState>(this).t_done; }

}  // namespace srf
