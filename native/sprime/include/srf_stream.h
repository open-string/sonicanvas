// srf_stream.h — C ABI over the native streaming SubRoFormer runtime (dsp.cpp + net.cpp), for
// embedding into a host audio application.  One object = one live stereo 48 kHz stream.
//
// Threading model: the host calls srf_stream_process() from its audio thread.  Input is copied
// into a FIFO and the network runs on an internal worker thread; output is read back through a
// fixed delay line of srf_stream_delay_samples() samples, so the object behaves exactly like a
// box that delays the stream by that many samples and replaces the signal with the 4 separated
// stems.  If the worker falls behind (it should not: RTF << 1), unready slots are played as
// zeros (a dropout) and the stream stays aligned — it never skews.
//
// Layout of the 8 output channels: [stem * 2 + channel], stems in the model order
// vocals, bass, drums, other; channel 0 = L, 1 = R.  All planar float.
#pragma once
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct srf_stream srf_stream;

// gguf_path: f16 or q8_0 GGUF (B or S').  S/A/R/N/W: engine stream config (net.hpp).
// analysis_half_ms / synth_half_ms: 93 / 16 for the reference bank, 62 / 16 for low latency.
// backend: "metal" | "cpu" | "auto".  delay_ms: host-facing latency of the delay line; 0 = auto
// (engine latency + margin).  On failure returns NULL and writes a message into err.
srf_stream* srf_stream_open(const char* gguf_path, int S, int A, int R, int N, int W,
                            double analysis_half_ms, double synth_half_ms, const char* backend,
                            int delay_ms, char* err, size_t err_len);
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

// Drop all stream state (rings, network caches) and restart the delay line from silence.
// The weights stay loaded.  Returns 0, or -1 on a fatal error.
int srf_stream_reset(srf_stream*);

// Diagnostics (all monotonic counters since open / the last reset).
long long srf_stream_in_samples(const srf_stream*);      // samples accepted per channel
long long srf_stream_out_samples(const srf_stream*);     // samples emitted per channel
long long srf_stream_starved(const srf_stream*);         // slots that were zero-filled
long long srf_stream_steps(const srf_stream*);           // engine steps run
double srf_stream_step_ms_p95(const srf_stream*);        // engine step wall time p95

#ifdef __cplusplus
}
#endif
