// dsp.hpp — interface contract between the DSP port (dsp.cpp) and the rest of the native streaming SubRoFormer runtime.
// The semantics mirror the validated Python modules frontend.py / backend.py exactly; the reference tensors in ref/ were
// produced by them (see SPEC.md).  CPU only; no ggml dependency in this file.
#pragma once
#include <complex>
#include <cstdint>
#include <string>
#include <vector>

namespace srf {

constexpr int kSampleRate = 48000;
constexpr int kFactor = 60;            // decimation / upsampling factor: subband sample i <-> input time 60 i
constexpr int kBands = 128;
constexpr int kFramesPerToken = 4;     // fine frames per token; fine frame k <-> subband samples [8k - 16, 8k + 16)
constexpr int kSamplesPerToken = 1920;
constexpr int kStemCount = 4;          // model order: vocals, bass, drums, other
constexpr int kChannels = 2;
constexpr int kFeatureChannels = 128;  // 2 audio channels x 32 bins x (re, im)

struct Bank {
    int n_bands = kBands;
    int ntaps = 0;
    int future = 0;                    // subband sample i needs input up to 60 i + future
    int past = 0;
    // g[b * ntaps + j] (j = 0 is the newest input tap):
    //   out[b, i] = exp(-j 2 pi fc_b 60 i / sr) * sum_j g[b, j] * x[c, 60 i + future - j]
    std::vector<double> g_re, g_im;
    std::vector<double> fc;            // [b] centre frequency in Hz
};

// Causal analysis bank from the released real band-pass bank.  sb_w: [tap * n_bands + band] (GGUF layout of sb_filter.w,
// 48000 taps), half_ms: symmetric half-length as in sb_causal_dsp.build_bank: analytic part of the FULL filter first (positive
// frequencies doubled via an FFT Hilbert transform), THEN truncated to taps [c - half, c + half], c = (n_taps_src - 1) / 2.
Bank build_bank_symmetric(const float* sb_w, int n_taps_src, double half_ms);

class StreamingAnalysis {
public:
    explicit StreamingAnalysis(const Bank& bank);
    void reset();

    // x: [channel][n] with n = 1920 * m samples (m tokens of new audio, consecutive).  Returns the fine-frame features of
    // every token that became complete: (rows = 4 * k, feature channel, band), row-major, channel = c * 64 + f * 2 + ri.
    // With the 93 ms bank: after n pushed tokens, tokens [0, n - 2) are complete (the first push of 3 tokens returns 1 token).
    std::vector<float> push(const float* x, int n);
    // End of stream: zero padding internally, returns the remaining complete tokens; the stream is then closed until reset().
    std::vector<float> flush();

    int tokens_in = 0;      // tokens pushed (real audio, plus the zero tokens of flush())
    int tokens_out = 0;     // tokens whose features were returned
    int latency_tokens = 0; // complete tokens after n pushed = n - latency_tokens
    int future = 0;
};

class StreamingSynthesis {
public:
    // up_full: the released 12000-tap low-pass (GGUF sb_filter.up); f_center: [128] centre frequencies in Hz.
    // Only the central +-half_ms taps around index 6000 are kept (16 ms -> 769 taps), as the Python backend does.
    StreamingSynthesis(const float* up_full, const float* f_center, int half_ms = 16);
    void reset();

    // est: [stem][channel][band][frame][bin] complex<float>: n_frames consecutive fine frames whose first frame has global
    // index `frames_in` at entry.  Masked spectra, exactly what the network produced (mask x features).
    void push_frames(const std::complex<float>* est, int n_frames);

    // Output samples that became final: [(stem * 2 + channel) * n + t].  The first sample has the absolute index that
    // `samples_out` had before the call.  Output sample t corresponds to input sample t.
    std::vector<float> read();
    // Closes the stream and returns the rest (same layout).  After frames up to global index K were pushed, samples
    // t < 480 K - 804 are final; flush() returns everything up to 480 K_last + 576.
    std::vector<float> flush();

    int frames_in = 0;
    long long samples_out = 0;    // absolute index of the next sample read() will hand out
    long long final_sample() const;  // first absolute index that is not final yet
};

}  // namespace srf
