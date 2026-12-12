// scnet_net.h — plain SCNet (starrytong) Sechet pass engine.
//
// Vendored from ~/scnet_port/scnet_scratch.cpp (scnet_port git 801f7e9): the
// spectral core is unchanged; the manifest loader became GGUF
// (scripts/export_scnet_gguf.py) and the five-thread --pipeline driver
// collapsed into one serial pass (stage bodies verbatim, tpool_depth=1 —
// numerically the same job).  scnet_stream.h wraps it for the 48 kHz host.
#pragma once
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace srf {
namespace scnet {

class ScnetNet {
public:
    static constexpr int kNfft = 4096;
    static constexpr int kHop = 1024;              // 23.22 ms per frame @ 44.1 kHz

    // gguf: models/scnet_plain_t80_f32.gguf; geometry (T) comes from the
    // weights, emit/look/prefill from the scnet.* metadata keys.
    static std::unique_ptr<ScnetNet> open(const char* gguf_path, std::string& err);
    ~ScnetNet();
    ScnetNet(const ScnetNet&) = delete;
    ScnetNet& operator=(const ScnetNet&) = delete;

    int T() const;                                 // context frames
    int emit() const;                              // frames advanced per pass
    int look() const;                              // readout lookahead, frames
    bool masked() const;
    int64_t context_samples() const;               // C = (T-1)*hop
    int64_t step_samples() const;                  // emit*hop
    int64_t prefill_samples() const;               // cold-start zero roll (== C)
    // steady-state oldest-sample latency at the model rate:
    // nfft + (emit-1+look)*hop
    int64_t algorithmic_latency_samples() const;

    // Run one Sechet pass over the window [s0, s0+C), channel-major 2*C
    // (the caller assembles it: zeros across the prefill region).  Returns
    // the denormalized stems, (4 stems * 2 ch) * C samples in SCNet plane
    // order (drums, bass, other, vocals; L then R) — valid until the next
    // run_pass()/reset().
    const std::vector<float>& run_pass(int64_t s0, const float* win2);

    void reset();                                  // clear the norm EMA (weights kept)

private:
    ScnetNet();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace scnet
}  // namespace srf
