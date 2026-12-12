// scnet_common.h — windowed STFT/iSTFT shared by the
// native SCNet inference programs. Extracted from scnet_infer.cpp (validated
// against the torch pipeline to 139 dB round-trip / 2e-7 bins).

#pragma once
#ifdef SCNET_PORTABLE_MATH
#include "portable_math.h"
#else
#include <Accelerate/Accelerate.h>
#endif
#include <stdexcept>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <vector>

// ------------------------------------------------------------------- STFT --
// Matches torch.stft(center=True, pad_mode="reflect", norm="ortho") with a
// periodic hann window, and the matching istft.

struct Stft {
    // Real FFT via a length-M complex vDSP_fft_zop plus the standard twiddle
    // fixup (N = 2*M). All transforms unnormalized; ortho scaling applied
    // explicitly to match torch.stft(norm="ortho").
    int nfft, hop, M, log2m;
    FFTSetup setup = nullptr;
    std::vector<float> hann, tw_c, tw_s;   // W[k] = e^{-2 pi i k / N}
    std::vector<float> zr, zi, wr, wi, tbuf, frame;
    std::vector<float> hann_sc;            // hann * (sqrt(nfft)/M): OLA scale

    explicit Stft(int nfft_, int hop_) : nfft(nfft_), hop(hop_) {
        M = nfft / 2;
        log2m = 0;
        while ((1 << log2m) < M) log2m++;
        if ((1 << log2m) != M || nfft < 4) throw std::invalid_argument("SCNet FFT size must be a power of two >= 4");
        // the model passes `window` SEPARATELY from stft_config (not as a key):
        // torch.hann_window(win_size, periodic=True). The old "no window key ->
        // rectangular" reading was wrong and silently degraded every
        // file-mode/pipeline result (the spectral core was unaffected — its
        // references were generated with the real torch.stft).
        hann.resize(nfft);
        for (int i = 0; i < nfft; i++)
            hann[i] = 0.5f * (1.0f - cosf((float)(2.0 * M_PI * i / nfft)));
        tw_c.resize(M); tw_s.resize(M);
        for (int k = 0; k < M; k++) {
            tw_c[k] = (float)cos(2 * M_PI * k / nfft);
            tw_s[k] = (float)-sin(2 * M_PI * k / nfft);
        }
        // NOTE: the signature is vDSP_create_fftsetup(Log2n, Radix). The old
        // call passed (0, log2m) — a setup for Log2n == 0 with an invalid
        // radix — so every vDSP_fft_zop on it was UB. Intel vecLib happened
        // to return correct results anyway; Apple Silicon (arm64) does not:
        // the FFT returns a correct imaginary part but garbage real part,
        // corrupting the whole pipeline on M-series Macs.
        setup = vDSP_create_fftsetup((vDSP_Length)log2m, kFFTRadix2);
        zr.resize(M); zi.resize(M); wr.resize(M); wi.resize(M); tbuf.resize(nfft); frame.resize(nfft);
        hann_sc.resize(nfft);
        for (int i = 0; i < nfft; i++) hann_sc[i] = hann[i] * (sqrtf((float)nfft) / M);
    }
    ~Stft() { if (setup) vDSP_destroy_fftsetup(setup); }
    int frames(int len) const { return len / hop + 1; }

    // one real channel x (len) -> spec[2][Fr][T] ([re; im] per bin, ortho)
    void forward_ch(const float* x, int len, float* out) {
        const int pad = nfft / 2, Fr = M + 1, T = frames(len);
        std::vector<float> padded((size_t)len + 2 * pad);
        for (int i = 0; i < pad; i++) padded[i] = x[pad - i];
        memcpy(padded.data() + pad, x, (size_t)len * 4);
        for (int j = 0; j < pad; j++) padded[(size_t)len + pad + j] = x[len - 2 - j];
        DSPSplitComplex in{zr.data(), zi.data()}, o{wr.data(), wi.data()};
        const float sc = 0.5f / sqrtf((float)nfft);   // fixup identity carries 2x
        for (int t = 0; t < T; t++) {
            vDSP_vmul(padded.data() + (size_t)t * hop, 1, hann.data(), 1, frame.data(), 1, nfft);
            vDSP_ctoz((DSPComplex*)frame.data(), 2, &in, 1, (vDSP_Length)M);
            vDSP_fft_zop(setup, &in, 1, &o, 1, (vDSP_Length)log2m, kFFTDirection_Forward);
            // model layout: out is a (2*Fr*T) block, [re plane | im plane],
            // each plane freq-major with time last: plane[k * T + t]
            float* re = out + t;
            float* im = out + (size_t)Fr * T + t;
            for (int k = 1; k < M; k++) {
                const int j = M - k;
                const float ar = wr[k] + wr[j], ai = wi[k] - wi[j];        // Z[k]+conj(Z[M-k])
                const float br = wr[k] - wr[j], bi = wi[k] + wi[j];        // Z[k]-conj(Z[M-k])
                const float e = (ar + tw_c[k] * bi + tw_s[k] * br) * sc;
                const float f = (ai - tw_c[k] * br + tw_s[k] * bi) * sc;
                re[(size_t)k * T] = e;
                im[(size_t)k * T] = f;
            }
            const float sc_full = 1.0f / sqrtf((float)nfft);   // DC/Nyq carry no 1/2
            re[0] = (wr[0] + wi[0]) * sc_full;    im[0] = 0.0f;              // DC
            re[(size_t)M * T] = (wr[0] - wi[0]) * sc_full;    im[(size_t)M * T] = 0.0f;  // Nyquist
        }
    }

    // window-square envelope of the synthesis OLA (once per window)
    void compute_env(int T, int out_len, float* env) {
        memset(env, 0, (size_t)out_len * 4);
        for (int t = 0; t < T; t++) {
            int64_t start = (int64_t)t * hop - nfft / 2;
            for (int n = 0; n < nfft; n++) {
                int64_t s = start + n;
                if (s < 0 || s >= out_len) continue;
                env[s] += hann[n] * hann[n];
            }
        }
    }

    // spec [2][Fr][T] (ortho) -> x (out_len); env from compute_env
    void inverse_ch(const float* sp, int T, int out_len, float* out, const float* env) {
        const int Fr = M + 1;
        memset(out, 0, (size_t)out_len * 4);
        const float sc = sqrtf((float)nfft) / M;
        DSPSplitComplex zo{zr.data(), zi.data()}, o{wr.data(), wi.data()};
        const float* re = sp;
        const float* im = sp + (size_t)Fr * T;
        for (int t = 0; t < T; t++) {
            // standard irfft via the half-length complex FFT:
            // Z[k] = 0.5*[(X[k]+conj(X[M-k])) + i*W+[k]*(X[k]-conj(X[M-k]))]
            // with W+ = e^{+2 pi i k/N}, i.e. i*W+ = complex(-tw_s, tw_c)
            zr[0] = 0.5f * (re[t] + re[(size_t)M * T + t]);
            zi[0] = 0.5f * (re[t] - re[(size_t)M * T + t]);
            for (int k = 1; k < M; k++) {
                const int j = M - k;
                const float ar = re[(size_t)k * T + t] + re[(size_t)j * T + t];
                const float ai = im[(size_t)k * T + t] - im[(size_t)j * T + t];
                const float br = re[(size_t)k * T + t] - re[(size_t)j * T + t];
                const float bi = im[(size_t)k * T + t] + im[(size_t)j * T + t];
                zr[k] = 0.5f * (ar + tw_s[k] * br - tw_c[k] * bi);
                zi[k] = 0.5f * (ai + tw_s[k] * bi + tw_c[k] * br);
            }
            vDSP_fft_zop(setup, &zo, 1, &o, 1, (vDSP_Length)log2m, kFFTDirection_Inverse);
            vDSP_ztoc(&o, 1, (DSPComplex*)tbuf.data(), 2, (vDSP_Length)M);
            int64_t start = (int64_t)t * hop - nfft / 2;
            for (int n = 0; n < nfft; n++) {
                int64_t s = start + n;
                if (s < 0 || s >= out_len) continue;
                out[s] += tbuf[n] * hann[n] * sc;
            }
        }
        for (int s = 0; s < out_len; s++)
            if (env[s] > 1e-11f) out[s] /= env[s];
    }

    // time-major variant: spec planes are [2][T][Fr], so each frame's bins are
    // CONTIGUOUS — the irfft fixup above walks 4 strided streams (stride T),
    // which cannot vectorize; here it is a flat pass. The trailing OLA runs as
    // one vDSP_vma for interior frames (the hann*sc product is pre-folded) and
    // the envelope divide is a multiply by a precomputed reciprocal.
    void inverse_ch_t(const float* sp, int T, int out_len, float* out, const float* envinv) {
        const int Fr = M + 1;
        memset(out, 0, (size_t)out_len * 4);
        const float sc = sqrtf((float)nfft) / M;
        DSPSplitComplex zo{zr.data(), zi.data()}, o{wr.data(), wi.data()};
        const float* re = sp;
        const float* im = sp + (size_t)T * Fr;
        for (int t = 0; t < T; t++) {
            const float* rt = re + (size_t)t * Fr;
            const float* it2 = im + (size_t)t * Fr;
            zr[0] = 0.5f * (rt[0] + rt[M]);
            zi[0] = 0.5f * (rt[0] - rt[M]);
            for (int k = 1; k < M; k++) {
                const int j = M - k;
                const float ar = rt[k] + rt[j];
                const float ai = it2[k] - it2[j];
                const float br = rt[k] - rt[j];
                const float bi = it2[k] + it2[j];
                zr[k] = 0.5f * (ar + tw_s[k] * br - tw_c[k] * bi);
                zi[k] = 0.5f * (ai + tw_s[k] * bi + tw_c[k] * br);
            }
            vDSP_fft_zop(setup, &zo, 1, &o, 1, (vDSP_Length)log2m, kFFTDirection_Inverse);
            vDSP_ztoc(&o, 1, (DSPComplex*)tbuf.data(), 2, (vDSP_Length)M);
            int64_t start = (int64_t)t * hop - nfft / 2;
            if (start >= 0 && start + nfft <= out_len) {
                // out[start+n] += tbuf[n] * hann_sc[n]
                vDSP_vma(tbuf.data(), 1, hann_sc.data(), 1, out + start, 1, out + start, 1,
                         (vDSP_Length)nfft);
            } else {
                for (int n = 0; n < nfft; n++) {
                    int64_t s = start + n;
                    if (s < 0 || s >= out_len) continue;
                    out[s] += tbuf[n] * hann[n] * sc;
                }
            }
        }
        // envinv is 0 outside the covered span; out is 0 there too
        vDSP_vmul(out, 1, envinv, 1, out, 1, (vDSP_Length)out_len);
    }
};

