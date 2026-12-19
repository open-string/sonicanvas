// net.hpp — contract for the network part of the native streaming SubRoFormer runtime (implemented in net.cpp with ggml).
// Semantics: SPEC.md §3-§4 (normative: the Python engine). Do not change signatures.
#pragma once
#include <complex>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace srf {

struct StreamConfig {
    int S = 3;   // tokens pushed per step
    int A = 2;   // lookahead tokens
    int R = 7;   // tokens recomputed per step
    int N = 50;  // K/V context tokens
    int W = 12;  // TimeMix (GRN) window tokens
    bool optimize_balanced = false;
};

struct NetWeights {                  // DSP buffers stored in the same GGUF
    std::vector<float> sb_w;         // (48000, 128): [tap * 128 + band]
    std::vector<float> sb_up;        // (12000)
    std::vector<float> sb_f_center;  // (128)
};

class SubRoFormerNet {
public:
    // gguf_path: the f16 or the q8_0 GGUF.  backend: "metal" | "cpu" | "auto".  f32_weights: expand every weight to f32
    // (fp32 verification runs on the CPU backend); otherwise tensors keep their GGUF type (F16 / Q8_0).
    SubRoFormerNet(const std::string& gguf_path, const StreamConfig& cfg, const std::string& backend = "auto", bool f32_weights = false);
    ~SubRoFormerNet();
    SubRoFormerNet(const SubRoFormerNet&) = delete;
    SubRoFormerNet& operator=(const SubRoFormerNet&) = delete;

    static NetWeights load_dsp_weights(const std::string& gguf_path);

    // model geometry (GGUF srf.* metadata; B defaults 576 / 18 / 1536 / 12, S' = 384 / 12 / 1024 / 6)
    void model_dims(int& dim, int& heads, int& ffn, int& n_layers) const;

    const char* device_description() const;
    bool vulkan_info(char* info, std::size_t size) const;
    bool uses_vulkan() const;
    uint64_t peak_model_bytes() const;
    // Compile and run the periodic Metal cache rotation during warm-up, before reset().
    void warm_rebase();
    void reset();

    // feats: 4*k frames x 128 channels x 128 bands (StreamingAnalysis layout, row-major); k may be 0.
    void add_features(const float* feats, int k);

    // One core step (no-op if no new token is available).  Appends the masked spectra of the emitted frames to `est` as
    // [stem][channel][band][frame][bin] complex<float> (consecutive frames in time order) and returns the number of emitted
    // tokens (0 when nothing was emitted).
    int step(std::vector<std::complex<float>>& est);

    // Async pipeline split of step() for accelerators whose graph_compute can return before the GPU
    // finishes (Vulkan).  step_submit() uploads the inputs and submits the graph; step_flush() waits
    // for it and reads the masks back; step_masks() appends the masked spectra.  flush() must precede
    // the next submit() (the graph arena is reused); between flush() and masks() the caller submits
    // the next step so the host-side product overlaps the GPU.  step_submit() returns the tokens that
    // flush()/masks() will emit, or -1 when there is no new token (nothing was submitted).
    int step_submit();
    int step_flush();
    int step_masks(std::vector<std::complex<float>>& est);
    bool step_pending() const;

    // Verification support: CPU copy, in the reference layout of SPEC.md §6, of a tensor of the CURRENT step.  `name` is the
    // suffix of the reference file name without the step prefix, e.g. "raw", "pre", "tok", "l03_ta", "l00_q1", "l11_kc",
    // "l00_slots", "l00_relq", "l00_mask", "upin", "fused", "pf", "hp", "heads", "est".  Returns false if not available.
    bool get_tensor(const std::string& name, std::vector<float>& out, std::vector<int64_t>& shape) const;

    // Bookkeeping with the engine.py semantics.
    int n_feat = 0;
    int n = 0;
    int e0_next = 0;
    int tokens_emitted = 0;
    int rebase_count = 0;

    // Wall time of the last step() in nanoseconds (0 on the CPU backend for the compute split is acceptable).
    long long last_ns_build = 0;
    long long last_ns_compute = 0;
    long long last_ns_readback = 0;
    long long last_ns_mask = 0;
    long long last_ns_total = 0;

private:
    struct Impl;
    Impl* impl_ = nullptr;
};

}  // namespace srf
