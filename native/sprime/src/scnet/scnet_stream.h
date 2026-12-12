// scnet_stream.h — plain SCNet Sechet engine adapter for the srf_stream C ABI.
//
// The model runs at 44.1 kHz while the host ABI is 48 kHz, so this wraps it
// in streaming polyphase resamplers (Kaiser-windowed sinc, exact 160:147
// ratio).  Latency accounting: the Sechet pass has a steady-state
// oldest-sample age of nfft + (emit-1+look)*hop = 39936 samples @44.1 kHz
// (906 ms for 80/32/4); a cold-start zero prefill of C = (T-1)*hop virtual
// frames makes the first emission already sit at that age — first audio after
// emit*hop (743 ms), fixed delay = 906 ms + resamplers + the scheduling
// margin.  The cost: the first ~1.3 s of a stream is separated with a
// half-empty context (the prefill frames read as silence).
#pragma once
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

#include "scnet_net.h"

namespace srf {
namespace scnet {

class ScnetEngine {
public:
    static constexpr int kHostRate = 48000;
    static constexpr int kChannels = 8;            // 4 stems * 2

    static std::unique_ptr<ScnetEngine> open(const char* gguf_path, std::string& err);
    ~ScnetEngine();
    ScnetEngine(const ScnetEngine&) = delete;
    ScnetEngine& operator=(const ScnetEngine&) = delete;

    // Planar stereo 48 kHz in; finalized 8-channel planar samples accumulate
    // for read() (channel order vocals, bass, drums, other — L then R).
    void push(const float* L, const float* R, int n);

    // Validation hook (scnet_abi_check --model): inject model-rate 44.1 kHz
    // stereo directly, bypassing the down-sampler, so the model stream sees
    // scnet_scratch's exact input samples for the zero-gap comparison.
    void push_model(const float* L, const float* R, int n);

    // Host-domain (48 kHz) samples from an input sample to its fully emitted
    // output: algorithmic latency + both resampler group delays.
    long long latency_host_samples() const;

    // Reset drops all stream state; the norm EMA restarts (weights kept).
    bool reset(std::string& err);

    // End of stream: pad with silence until every real sample has been
    // emitted (the trailing output corresponds to the silence input).
    void flush();

    // Move up to `max` finalized 48 kHz samples per channel into out8
    // (planar [ch][t]); returns count.
    int read(float* out8, int max);

    // Model-domain drain (44.1 kHz, SCNet plane order drums/bass/other/vocals)
    // for scnet_abi_check's zero-gap comparison; returns count.
    int read_model(float* out8, int max);

    double step_audio_ms() const;
    long long steps() const;
    double step_ms_p95() const;
    double step_ms_total() const;

private:
    ScnetEngine();
    struct Impl;
    std::unique_ptr<Impl> impl_;
};

}  // namespace scnet
}  // namespace srf
