// scnet_common.h — WAV I/O and the rect-window STFT/iSTFT shared by the
// native SCNet inference programs. Extracted from scnet_infer.cpp (validated
// against the torch pipeline to 139 dB round-trip / 2e-7 bins).

#pragma once
#include <Accelerate/Accelerate.h>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <cstdlib>
#include <vector>

// ---------------------------------------------------------------- WAV I/O --

struct Wav {
    int channels = 0, sr = 0;
    std::vector<float> inter;  // interleaved
};

static Wav read_wav(const std::string& path) {
    FILE* f = fopen(path.c_str(), "rb");
    if (!f) { fprintf(stderr, "cannot open %s\n", path.c_str()); exit(1); }
    auto rd32 = [&]() { unsigned v; if (fread(&v, 4, 1, f) != 1) exit(1); return v; };
    auto rd16 = [&]() { unsigned short v; if (fread(&v, 2, 1, f) != 1) exit(1); return v; };
    char id[5] = {0};
    if (fread(id, 4, 1, f) != 1 || strcmp(id, "RIFF")) { fprintf(stderr, "not RIFF\n"); exit(1); }
    rd32();
    if (fread(id, 4, 1, f) != 1 || strcmp(id, "WAVE")) { fprintf(stderr, "not WAVE\n"); exit(1); }
    Wav w;
    unsigned bits = 0, fmt = 0;
    while (fread(id, 4, 1, f) == 1) {
        unsigned sz = rd32();
        if (!strcmp(id, "fmt ")) {
            fmt = rd16();
            w.channels = (int)rd16();
            w.sr = (int)rd32();
            rd32();    // byte rate
            rd16();    // block align
            bits = rd16();
            long consumed = 16;
            if (fmt == 0xFFFE && sz >= 40) {  // extensible: real format in the sub GUID
                rd16();                        // cbSize
                fmt = rd16();
                consumed = 20;
            }
            long rem = (long)sz - consumed;
            fseek(f, rem + (rem & 1), SEEK_CUR);
        } else if (!strcmp(id, "data")) {
            size_t n = sz / (bits / 8);
            w.inter.resize(n);
            if (fmt == 3 && bits == 32) {
                if (fread(w.inter.data(), 4, n, f) != n) exit(1);
            } else if (fmt == 1 && bits == 16) {
                std::vector<short> s(n);
                if (fread(s.data(), 2, n, f) != n) exit(1);
                for (size_t i = 0; i < n; i++) w.inter[i] = s[i] / 32768.0f;
            } else { fprintf(stderr, "unsupported wav (fmt %u bits %u)\n", fmt, bits); exit(1); }
        } else {
            fseek(f, (sz + 1) & ~1u, SEEK_CUR);
        }
        if (w.channels && !w.inter.empty()) break;
    }
    fclose(f);
    return w;
}

static void write_wav_f32(const std::string& path, const float* x, int ch, size_t n, int sr) {
    FILE* f = fopen(path.c_str(), "wb");
    if (!f) { fprintf(stderr, "cannot write %s\n", path.c_str()); exit(1); }
    unsigned data_bytes = (unsigned)(n * 4);
    unsigned fmt_size = 16;
    unsigned short fmt_body[] = {3, (unsigned short)ch};
    unsigned fmt_tail32[] = {(unsigned)sr, (unsigned)(sr * ch * 4)};
    unsigned short fmt_tail16[] = {(unsigned short)(ch * 4), 32};
    fwrite("RIFF", 1, 4, f); fwrite("\0\0\0\0", 1, 4, f); fwrite("WAVE", 1, 4, f);
    fwrite("fmt ", 1, 4, f); fwrite(&fmt_size, 4, 1, f);
    fwrite(fmt_body, 2, 2, f); fwrite(fmt_tail32, 4, 2, f); fwrite(fmt_tail16, 2, 2, f);
    fwrite("data", 1, 4, f); fwrite(&data_bytes, 4, 1, f);
    fwrite(x, 4, n, f);
    unsigned riff = (unsigned)(ftell(f) - 8);
    fseek(f, 4, SEEK_SET); fwrite(&riff, 4, 1, f);
    fclose(f);
}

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

    explicit Stft(int nfft_, int hop_) : nfft(nfft_), hop(hop_) {
        M = nfft / 2;
        log2m = 0;
        while ((1 << log2m) < M) log2m++;
        if ((1 << log2m) != M || nfft < 4) { fprintf(stderr, "nfft must be a power of two >= 4\n"); exit(1); }
        // SCNet's stft_config has no window key: torch.stft/window=None = rectangular
        hann.assign(nfft, 1.0f);
        tw_c.resize(M); tw_s.resize(M);
        for (int k = 0; k < M; k++) {
            tw_c[k] = (float)cos(2 * M_PI * k / nfft);
            tw_s[k] = (float)-sin(2 * M_PI * k / nfft);
        }
        setup = vDSP_create_fftsetup(0, (vDSP_Length)log2m);
        zr.resize(M); zi.resize(M); wr.resize(M); wi.resize(M); tbuf.resize(nfft); frame.resize(nfft);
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
};

