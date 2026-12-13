// srf_stream.h — C ABI over the native streaming SubRoFormer runtime (dsp.cpp + net.cpp), for
// embedding into a host audio application.  One object = one live stereo 48 kHz stream.
//
// Threading model: the host calls srf_stream_process() from one audio thread. Input and output
// use preallocated queues without waiting on the network worker. Output is read back through a
// fixed delay line of srf_stream_delay_samples() samples, so the object behaves exactly like a
// box that delays the stream by that many samples and replaces the signal with the 4 separated
// stems.  If the worker falls behind (it should not: RTF << 1), unready slots are played as
// zeros (a dropout) and the stream stays aligned — it never skews.
//
// Silent input costs little: after one full context of silence (every sample below -100 dBFS) the worker
// skips the engine and publishes silence in step with the input until audio returns, running one real step
// every couple of seconds so the accelerator stays powered and the first step after a pause stays inside the
// scheduling margin.  S' and B only; SRF_STREAM_SILENCE_GATE=0 disables the gate and
// SRF_STREAM_SILENCE_KEEPWARM overrides the keep-warm seconds (0 = no steps while idle).
//
// Layout of the 8 output channels: [stem * 2 + channel], stems in the model order
// vocals, bass, drums, other; channel 0 = L, 1 = R.  All planar float.
#pragma once
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct srf_stream srf_stream;
typedef struct srf_connection_cue srf_connection_cue;

// A fixed 48 kHz monitor cue and short fade at the engine's normal output
// start. It has no PCM input and leaves the stream clock with the engine.
// render returns 1 for two n-frame planes (gain, mono cue), 0 while waiting
// through the original startup delay, or -1 when finished or suppressed.
srf_connection_cue* srf_connection_cue_open(int delay_samples);
void srf_connection_cue_close(srf_connection_cue* cue);
int srf_connection_cue_render(srf_connection_cue* cue, int n, int enabled, float* out);

// gguf_path: f16 or q8_0 GGUF (B or S').  S/A/R/N/W: engine stream config (net.hpp).
// analysis_half_ms / synth_half_ms: 93 / 16 for the reference bank, 62 / 16 for low latency.
// backend: "metal" | "cpu" | "gpu" | "auto" | "dev:<name>".  delay_ms: host-facing latency of the delay line; 0 = auto
// (engine latency + margin).  On failure returns NULL and writes a message into err.
srf_stream* srf_stream_open(const char* gguf_path, int S, int A, int R, int N, int W,
                            double analysis_half_ms, double synth_half_ms, const char* backend,
                            int delay_ms, char* err, size_t err_len);
// Original Base FP16 with the high-quality streaming preset and accelerator graph optimizations.
srf_stream* srf_stream_open_original_base(const char* gguf_path, const char* backend, char* err, size_t err_len);
// S' Balanced. Uses the optimized Metal path on Apple builds and a discrete GPU ("gpu") otherwise.
srf_stream* srf_stream_open_sprime_balanced(const char* gguf_path, char* err, size_t err_len);
// S' Balanced on an explicit backend: "metal" | "gpu" (a discrete GPU, never an integrated one) | "cpu" |
// "dev:<ggml device name>" (e.g. "dev:Vulkan0", for tests).
srf_stream* srf_stream_open_sprime_balanced_on(const char* gguf_path, const char* backend, char* err, size_t err_len);
// S' at one of three streaming tiers.  A step takes S new 40 ms tokens and recomputes R; the latency grows by 40 ms for
// each token per step, and the work per second of audio shrinks as steps get fewer.
//   SRF_TIER_LOW_LATENCY   S/A/R = 2/1/7, 337 ms: S' Balanced, the heaviest
//   SRF_TIER_STANDARD      S/A/R = 4/1/7, 417 ms: about half the work
//   SRF_TIER_POWER_SAVING  S/A/R = 6/1/9, 577 ms on Metal (497 ms elsewhere): the least work
// Each figure includes 150 ms of scheduling margin, plus the 100 ms reserve of Intel Mac builds (srf_stream.cpp).
// backend: as for srf_stream_open_sprime_balanced_on, or NULL for the platform's default.
enum { SRF_TIER_POWER_SAVING = 0, SRF_TIER_STANDARD = 1, SRF_TIER_LOW_LATENCY = 2 };
srf_stream* srf_stream_open_sprime_tier(const char* gguf_path, int tier, const char* backend, char* err, size_t err_len);
// With measured_p95, warm and measure a full-context Vulkan stream before handing it to the host.
srf_stream* srf_stream_open_sprime_profiled(const char* gguf_path, int tier, const char* backend, double* measured_p95, char* err, size_t err_len);
// The plain-SCNet Sechet CPU engine (Apple Silicon and Windows x64): 906 ms of algorithmic latency at
// 80/32/4 plus the scheduling margin.  gguf_path: scnet_plain_t80_f32.gguf.  delay_ms: as for
// srf_stream_open. Returns NULL and supplies an error message if opening fails.
srf_stream* srf_stream_open_scnet(const char* gguf_path, int delay_ms, char* err, size_t err_len);
// 1 when this build can run on a discrete GPU, with its description written to name; 0 otherwise.
int srf_stream_discrete_gpu(char* name, size_t name_len);
// Enumerate discrete Vulkan adapters, returning a ggml device name and a hardware/driver cache key.
int srf_stream_vulkan_adapter(int ordinal, char* id, char* name, char* key, size_t size,
                              unsigned long long* free_bytes, unsigned long long* total_bytes);
// Device of this opened model. The returned UTF-8 string is valid until close.
const char* srf_stream_device(const srf_stream*);
int srf_stream_vulkan_info(const srf_stream*, char* info, size_t size);
// High-water mark of S' GPU weights, state and graph buffers. Excludes driver allocations.
unsigned long long srf_stream_peak_model_bytes(const srf_stream*);
void srf_stream_close(srf_stream*);

// After a fatal worker error the object keeps producing silence; this returns the message
// (NULL while healthy).
const char* srf_stream_error(const srf_stream*);

int srf_stream_sample_rate(void);   // 48000
int srf_stream_stems(void);         // 4
int srf_stream_channels(void);      // 2
int srf_stream_delay_samples(const srf_stream*);

// One audio block.  L/R: n input samples each; out8: n samples for each of the 8 output
// channels, planar [stem * 2 + ch][t].  Returns 0 on success, -1 on a fatal error.
int srf_stream_process(srf_stream*, const float* L, const float* R, int n, float* out8);

// With the host's audio callback stopped, reset the queues and network state and restart the delay line.
// The weights stay loaded.  Returns 0, or -1 on a fatal error.
int srf_stream_reset(srf_stream*);

// Diagnostics (all monotonic counters since open / the last reset).
long long srf_stream_in_samples(const srf_stream*);      // samples accepted per channel
long long srf_stream_out_samples(const srf_stream*);     // samples emitted per channel
long long srf_stream_starved(const srf_stream*);         // slots that were zero-filled
long long srf_stream_steps(const srf_stream*);           // engine steps run
long long srf_stream_idle_blocks(const srf_stream*);     // input blocks the silence gate bypassed the engine for
double srf_stream_step_audio_ms(const srf_stream*);      // audio duration advanced by one steady-state inference step
double srf_stream_step_ms_p95(const srf_stream*);        // engine step wall time p95
double srf_stream_step_ms_total(const srf_stream*);      // engine step wall time, summed since open

// Wall-clock phases of the single S' step at P95. The fields sum to total_ms
// and include host/driver waits. Returns the sample count (up to 256), or 0
// for SCNet or before the first live step. Call from a diagnostics thread.
typedef struct srf_step_profile {
    double total_ms, analysis_ms, prepare_ms, compute_ms, readback_ms, masks_ms, synthesis_ms, publish_ms;
} srf_step_profile;
int srf_stream_p95_profile(srf_stream*, srf_step_profile*);

#ifdef __cplusplus
}
#endif
