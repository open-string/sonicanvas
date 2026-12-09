// srf_stream.cpp — C ABI wrapper (see srf_stream.h).  The host logic mirrors main.cpp's Host
// exactly (analysis -> net -> synthesis); everything runs on an internal worker thread so the
// audio thread only ever touches two small FIFOs.
#include "srf_stream.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <complex>
#include <cstdio>
#include <cstring>
#include <mutex>
#include <new>
#include <pthread.h>
#include <string>
#include <thread>
#include <vector>

#include "dsp.hpp"
#include "net.hpp"

using namespace srf;

namespace {

long long now_us() { return std::chrono::duration_cast<std::chrono::microseconds>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

struct StepStats {
    std::vector<double> v;                      // rolling window of the last step times
    std::atomic<double> p95{0.0};
    void add(double ms) {
        if (v.size() >= 512) v.erase(v.begin(), v.begin() + 256);   // cheap amortized trim
        v.push_back(ms);
        std::vector<double> s = v;
        std::nth_element(s.begin(), s.begin() + (ptrdiff_t)(0.95 * (s.size() - 1)), s.end());
        p95.store(s[(size_t)(0.95 * (s.size() - 1))]);
    }
};

}  // namespace

struct srf_stream {
    // configuration (immutable after open)
    StreamConfig cfg;
    int delay = 0;                              // delay line depth in samples
    double half_ms_an = 93.0, half_ms_sy = 16.0;

    // engine objects (worker thread only, guarded by eng_mu; built on open before the thread starts)
    std::mutex eng_mu;
    std::unique_ptr<SubRoFormerNet> net;
    std::unique_ptr<StreamingAnalysis> an;
    std::unique_ptr<StreamingSynthesis> sy;

    // input FIFO (audio -> worker), planar stereo
    std::mutex in_mu;
    std::condition_variable in_cv;
    std::vector<float> in_ring[2];
    size_t in_head = 0, in_tail = 0;            // counts in floats; head = worker read, tail = audio write

    // output delay line (worker -> audio), 8 planar channels.  y-space indices: y[j] is engine
    // output sample j.  The reader starts at -delay (the first `delay' samples handed out are
    // deterministic silence), so y[j] is due at wall time (j + delay)/rate — the engine only has
    // to beat that, and its worst-case latency is delay - 60 ms.
    std::mutex out_mu;
    std::vector<float> out_ring[kStemCount * kChannels];
    long long produced_abs = 0;                 // y-space index one past the newest engine sample
    long long read_abs = 0;                     // y-space index the next read takes (starts at -delay)

    // worker
    std::thread worker;
    std::atomic<bool> stop{false};
    std::atomic<bool> fatal{false};
    std::string fatal_msg;
    std::mutex err_mu;

    // diagnostics
    std::atomic<long long> in_samples{0}, out_samples{0}, starved{0}, steps{0};
    StepStats step_ms;                          // worker only

    size_t in_cap = 0, out_cap = 0;
    int chunk = 0;                              // engine input block = kSamplesPerToken * S

    void publish_error(const std::string& msg) {
        { std::lock_guard<std::mutex> g(err_mu); fatal_msg = msg; }
        fatal = true;
        std::fprintf(stderr, "srf_stream: fatal: %s\n", msg.c_str());
    }

    // One engine step on `chunk' planar samples [2][chunk] (contiguous, channel-major).
    void engine_push(const float* x) {
        const long long t0 = now_us();
        std::vector<float> feats = an->push(x, chunk);
        const int k = int(feats.size() / (size_t(4) * kFeatureChannels * kBands));
        net->add_features(feats.data(), k);
        std::vector<std::complex<float>> est;
        const int emitted = net->step(est);
        if (emitted > 0) sy->push_frames(est.data(), 4 * emitted);
        std::vector<float> out = sy->read();    // [stem*2+ch][n_out]
        step_ms.add((now_us() - t0) / 1e3);
        ++steps;
        const long long n_out = (long long)out.size() / (kStemCount * kChannels);
        if (n_out <= 0) return;

        std::lock_guard<std::mutex> g(out_mu);
        // samples the reader already played (read_abs > 0 = past the delay-line priming) are
        // gone; drop them and re-anchor.  During priming read_abs <= 0 and nothing is dropped.
        long long n_app = n_out;
        if (read_abs > produced_abs) {
            const long long gone = read_abs - produced_abs;
            if (gone >= n_out) { produced_abs = read_abs; return; }
            produced_abs = read_abs;
            n_app = n_out - gone;               // the NEW samples of this burst
        }
        const long long room = (long long)out_cap - (produced_abs - read_abs);
        n_app = std::min(n_app, room);          // overflow guard: never write into the unread window
        for (int c = 0; c < kStemCount * kChannels; ++c) {
            const float* src = out.data() + (size_t)(c * n_out) + (size_t)(n_out - n_app);
            for (long long t = 0; t < n_app; ++t)
                out_ring[c][(size_t)((produced_abs + t) % out_cap)] = src[t];
        }
        produced_abs += n_app;
        if (n_app < n_out) starved += n_out - n_app;
    }

    void worker_loop() {
#if defined(__APPLE__)
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);   // keep up with the RT audio thread
#endif
        std::vector<float> blk((size_t)2 * chunk);   // [2][chunk] contiguous
        try {
            for (;;) {
                bool have = false;
                {
                    std::unique_lock<std::mutex> g(in_mu);
                    const size_t avail = in_tail - in_head;
                    if (avail < (size_t)chunk) {
                        if (stop) return;
                        in_cv.wait_for(g, std::chrono::milliseconds(4));   // lost wakeups bounded by 4 ms
                        continue;
                    }
                    for (int c = 0; c < 2; ++c)
                        for (int t = 0; t < chunk; ++t) blk[(size_t)c * chunk + t] = in_ring[c][(in_head + t) % in_cap];
                    in_head += chunk;
                    have = true;
                }
                if (have) {
                    std::lock_guard<std::mutex> g(eng_mu);
                    if (fatal) return;
                    engine_push(blk.data());
                }
            }
        } catch (const std::exception& e) {
            publish_error(e.what());
        }
    }
};

extern "C" {

int srf_stream_sample_rate(void) { return kSampleRate; }
int srf_stream_stems(void) { return kStemCount; }
int srf_stream_channels(void) { return kChannels; }

srf_stream* srf_stream_open(const char* gguf_path, int S, int A, int R, int N, int W,
                            double analysis_half_ms, double synth_half_ms, const char* backend,
                            int delay_ms, char* err, size_t err_len) {
    auto fail = [&](const std::string& m) -> srf_stream* {
        if (err && err_len) std::snprintf(err, err_len, "%s", m.c_str());
        return nullptr;
    };
    if (!gguf_path || !*gguf_path) return fail("gguf_path is empty");
    if (S < 1 || A < 1 || R < S + 1 || N < 4 || N > 128 || W < 1) return fail("bad S/A/R/N/W");

    std::unique_ptr<srf_stream> e(new (std::nothrow) srf_stream());
    if (!e) return fail("out of memory");
    e->cfg = StreamConfig{S, A, R, N, W};
    e->half_ms_an = analysis_half_ms > 0 ? analysis_half_ms : 93.0;
    e->half_ms_sy = synth_half_ms > 0 ? synth_half_ms : 16.0;
    e->chunk = kSamplesPerToken * S;

    try {
        e->net.reset(new SubRoFormerNet(gguf_path, e->cfg, backend && *backend ? backend : "auto", false));
        NetWeights w = SubRoFormerNet::load_dsp_weights(gguf_path);
        Bank bank = build_bank_symmetric(w.sb_w.data(), (int)(w.sb_w.size() / kBands), e->half_ms_an);
        // the centre frequencies are data (GGUF sb_filter.f_center), not derivable — fill_fc semantics
        if (bank.fc.size() != (size_t)kBands) bank.fc.assign(w.sb_f_center.begin(), w.sb_f_center.end());
        else for (int b = 0; b < kBands; ++b) bank.fc[(size_t)b] = w.sb_f_center[(size_t)b];
        e->an.reset(new StreamingAnalysis(bank));
        e->sy.reset(new StreamingSynthesis(w.sb_up.data(), w.sb_f_center.data(), (int)e->half_ms_sy));
    } catch (const std::exception& ex) {
        if (err && err_len) std::snprintf(err, err_len, "engine init: %s", ex.what());
        return nullptr;
    }

    // auto delay: engine worst-case latency + 150 ms of scheduling margin (worker wake-up +
    // compute spikes under host contention; the engine's freshest-sample latency is far lower)
    if (delay_ms <= 0) {
        const int d = e->an->latency_tokens;
        delay_ms = (int)((d + A) * 40 + 26.75 + S * 40 + 150.0 + 0.999);
    }
    e->delay = (int)((long long)delay_ms * kSampleRate / 1000);
    e->in_cap = (size_t)e->chunk * 6 + 16384;
    e->out_cap = (size_t)e->delay + 19200;
    for (int c = 0; c < 2; ++c) e->in_ring[c].assign(e->in_cap, 0.0f);
    for (int c = 0; c < kStemCount * kChannels; ++c) e->out_ring[c].assign(e->out_cap, 0.0f);
    e->read_abs = -(long long)e->delay;         // the delay line starts primed with silence

    e->worker = std::thread(&srf_stream::worker_loop, e.get());
    return e.release();
}

void srf_stream_close(srf_stream* e) {
    if (!e) return;
    e->stop = true;
    e->in_cv.notify_all();
    if (e->worker.joinable()) e->worker.join();
    delete e;
}

const char* srf_stream_error(const srf_stream* e) {
    if (!e || !e->fatal) return nullptr;
    std::lock_guard<std::mutex> g(const_cast<srf_stream*>(e)->err_mu);
    static thread_local std::string buf;
    buf = e->fatal_msg;
    return buf.c_str();
}

int srf_stream_delay_samples(const srf_stream* e) { return e ? e->delay : -1; }

int srf_stream_process(srf_stream* e, const float* L, const float* R, int n, float* out8) {
    if (!e || n < 0) return -1;
    if (e->fatal) { if (out8) std::memset(out8, 0, sizeof(float) * (size_t)8 * (size_t)n); return -1; }
    if (n == 0) return 0;

    {   // feed the input FIFO
        std::lock_guard<std::mutex> g(e->in_mu);
        const size_t room = e->in_cap - (e->in_tail - e->in_head);
        const int take = (int)std::min((size_t)n, room);
        for (int c = 0; c < 2; ++c) {
            const float* src = c ? R : L;
            for (int t = 0; t < take; ++t) e->in_ring[c][(e->in_tail + t) % e->in_cap] = src ? src[t] : 0.0f;
        }
        e->in_tail += take;
        e->in_samples += take;
    }
    e->in_cv.notify_all();

    if (out8) {   // pull the delay line: slots < 0 are the priming silence, slots in
                  // [0, produced_abs) carry engine output, the rest are starved (zeros)
        std::lock_guard<std::mutex> g(e->out_mu);
        const long long start = e->read_abs, end = start + n;
        long long idx = start;
        if (idx < 0) {                          // deterministic leading silence of the delay line
            const long long z = std::min<long long>(n, -idx);
            for (int c = 0; c < kStemCount * kChannels; ++c) std::memset(out8 + (size_t)c * n, 0, sizeof(float) * (size_t)z);
            idx += z;
        }
        const long long have = std::min<long long>(end, std::max<long long>(0, e->produced_abs));
        const long long take = std::max<long long>(0, have - idx);
        const long long zeros = end - idx - take;   // slots past what the engine has produced
        for (int c = 0; c < kStemCount * kChannels; ++c) {
            float* dst = out8 + (size_t)c * n + (size_t)(idx - start);
            for (long long t = 0; t < take; ++t) dst[t] = e->out_ring[c][(size_t)((idx + t) % e->out_cap)];
            if (zeros > 0) std::memset(dst + take, 0, sizeof(float) * (size_t)zeros);
        }
        e->read_abs = end;
        e->out_samples += n;
        e->starved += std::max<long long>(0, zeros);
    }
    return 0;
}

int srf_stream_reset(srf_stream* e) {
    if (!e || e->fatal) return -1;
    { std::lock_guard<std::mutex> g(e->in_mu); e->in_head = e->in_tail = 0; }
    { std::lock_guard<std::mutex> g(e->out_mu); e->produced_abs = 0; e->read_abs = -(long long)e->delay; }
    {
        std::lock_guard<std::mutex> g(e->eng_mu);
        try {
            e->net->reset(); e->an->reset(); e->sy->reset();
        } catch (const std::exception& ex) { e->publish_error(ex.what()); return -1; }
    }
    e->in_samples = e->out_samples = e->starved = e->steps = 0;
    return 0;
}

long long srf_stream_in_samples(const srf_stream* e) { return e ? e->in_samples.load() : -1; }
long long srf_stream_out_samples(const srf_stream* e) { return e ? e->out_samples.load() : -1; }
long long srf_stream_starved(const srf_stream* e) { return e ? e->starved.load() : -1; }
long long srf_stream_steps(const srf_stream* e) { return e ? e->steps.load() : -1; }
double srf_stream_step_ms_p95(const srf_stream* e) { return e ? e->step_ms.p95.load() : -1.0; }

}  // extern "C"
