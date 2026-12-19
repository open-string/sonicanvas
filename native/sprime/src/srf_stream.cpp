// srf_stream.cpp — C ABI wrapper (see srf_stream.h).  The host logic mirrors main.cpp's Host
// exactly (analysis -> net -> synthesis); everything runs on an internal worker thread so the
// audio thread only ever touches two small FIFOs.
#include "srf_stream.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <complex>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <new>
#if defined(__APPLE__)
#include <dispatch/dispatch.h>
#include <pthread.h>
#elif defined(_WIN32)
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <avrt.h>
#endif
#include <string>
#include <thread>
#include <vector>

#ifdef SRF_HAVE_SCNET
#include "scnet/scnet_stream.h"
#endif
#include "audio_fifo.hpp"
#include "dsp.hpp"
#include "ggml-backend.h"
#ifdef SRF_HAVE_VULKAN
#include "ggml-vulkan.h"
#endif
#include "net.hpp"

using namespace srf;

namespace {

long long now_ns() { return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch()).count(); }

// A block counts as silent when every sample stays below this floor (-100 dBFS).  A paused application feeds
// exact zeros through its process tap; the floor also catches dither residue.
constexpr float kSilenceFloor = 1e-5f;

bool block_is_silent(const float* x, size_t n) {
    for (size_t i = 0; i < n; ++i) if (std::fabs(x[i]) > kSilenceFloor) return false;
    return true;
}

// Environment switch that is on unless it is set to "0".
bool env_enabled(const char* name) {
    const char* v = std::getenv(name);
    return !v || std::strcmp(v, "0") != 0;
}

// Non-negative floating-point environment value, or the fallback when unset or malformed.
double env_seconds(const char* name, double fallback) {
    const char* v = std::getenv(name);
    if (!v || !*v) return fallback;
    char* end = nullptr;
    const double d = std::strtod(v, &end);
    return (end && *end == '\0' && d >= 0) ? d : fallback;
}

// Integer environment value, or the fallback when unset or malformed.
int env_int(const char* name, int fallback) {
    const char* v = std::getenv(name);
    if (!v || !*v) return fallback;
    char* end = nullptr;
    const long n = std::strtol(v, &end, 10);
    return (end && *end == '\0') ? (int)n : fallback;
}

struct StepStats {
    std::array<srf_step_profile, 256> times{};
    std::array<const srf_step_profile*, 256> sorted{};
    size_t count = 0, next = 0;
    std::atomic<double> p95{0.0};
    std::atomic<double> total{0.0};
    std::mutex profile_mu;
    srf_step_profile profile{};
    int profile_count = 0;

    void add(const srf_step_profile& sample) {
        total.store(total.load(std::memory_order_relaxed) + sample.total_ms, std::memory_order_relaxed);
        times[next] = sample;
        next = (next + 1) % times.size();
        count = std::min(count + 1, times.size());
        for (size_t i = 0; i < count; ++i) sorted[i] = &times[i];
        const size_t percentile = 95 * (count - 1) / 100;
        std::nth_element(sorted.begin(), sorted.begin() + percentile, sorted.begin() + count,
                         [](auto a, auto b) { return a->total_ms < b->total_ms; });
        std::lock_guard<std::mutex> lock(profile_mu);
        profile = *sorted[percentile];
        profile_count = (int)count;
        p95.store(profile.total_ms, std::memory_order_relaxed);
    }

    void clear() {
        count = next = 0;
        total = p95 = 0;
        std::lock_guard<std::mutex> lock(profile_mu);
        profile = {};
        profile_count = 0;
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
#ifdef SRF_HAVE_SCNET
    std::unique_ptr<scnet::ScnetEngine> scnet;
    static constexpr int burst_block = 4096;
    std::vector<float> burst;
#endif
    std::unique_ptr<SubRoFormerNet> net;
    std::unique_ptr<StreamingAnalysis> an;
    std::unique_ptr<StreamingSynthesis> sy;

    static constexpr size_t output_channels = kStemCount * kChannels;
    AudioFIFO<kChannels> input;
    AudioFIFO<output_channels> output;
    std::atomic<int64_t> captured{0};            // input clock, including any dropped input frames
    std::atomic<int64_t> played{0};              // output clock, starts at -delay
    std::atomic<int64_t> output_frame{0};        // output clock, owned by the synthesis stage (see below)
    int64_t input_frame = 0;                     // input engine clock, owned by the worker

    // worker
    std::thread worker;
    std::atomic<bool> stop{false};
    std::atomic<bool> fatal{false};
    std::string fatal_msg;
    std::mutex err_mu;
#if defined(__APPLE__)
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
#else
    std::mutex wake_mu;
    std::condition_variable ready;
#endif

    // Synthesis stage: sy->push_frames/read (pure CPU DSP) run on their own thread so they overlap
    // the next step's analysis and GPU graph.  AudioFIFO is SPSC, so this thread — not the worker —
    // performs every publish: synthesis results and gated silence alike, strictly in submission
    // order.  reset() drains it (while eng_mu keeps the worker from submitting anything new) and
    // close() joins it after the worker.
    struct SynthJob {
        std::vector<std::complex<float>> est;    // emitted spectra, moved from the worker
        int frames = 0;                          // frames in est; 0 = read whatever the synthesizer holds
        bool silence = false;                    // publish one zero block (gated / idle path)
    };
    std::thread synth_worker;
    std::mutex synth_mu;
    std::condition_variable synth_cv;            // wakes synth_worker on new jobs / stop
    std::condition_variable synth_idle_cv;       // wakes reset once the stage has drained
    std::vector<SynthJob> synth_queue;
    std::atomic<size_t> synth_pending{0};        // queued + running jobs
    std::atomic<bool> synth_stop{false};
    std::atomic<float> last_synth_ms{0};         // synthesis duration of the last completed job
    std::vector<std::complex<float>> synth_free; // recycled est buffer (largest seen), synth_mu-guarded
    bool overlap = true;                         // SRF_STREAM_OVERLAP=0 reverts to inline synthesis
    // Vulkan async pipeline: one worker thread, no synthesis stage.  The step graph is submitted
    // without waiting; the worker flushes the PREVIOUS submission, submits the current one, then
    // synthesizes the previous step's spectra on the CPU while the GPU runs.  Same cadence as the
    // overlap stage (publish lags one block, absorbed by the delay line) with one thread fewer.
    // Warm start: until the delay line has filled once (output_frame >= delay) every step is
    // flushed and published in its own block.  The deferred cadence publishes ~a block late; with
    // the synthesizer's own start-up tail that first deferred publish would land past its playback
    // deadline, and the resulting frame-position deficit never heals (publish and playback clocks
    // advance at the same rate) — every later block would drop the same number of late frames.
    bool pipeline = false;
    bool pipe_pending = false;
    bool pipe_warm = true;

    // diagnostics
    std::atomic<long long> in_samples{0}, starved{0}, steps{0}, idle_blocks{0};
    StepStats step_ms;                          // worker only

    int chunk = 0;                              // engine input block = kSamplesPerToken * S
    std::vector<std::complex<float>> balanced_est; // worker scratch for the emitted spectra

    // Silence gating (worker only; S' and B, not SCNet).  After silence_drain silent blocks in a row the network
    // is skipped and one zero block is published per input block, in step with the input clock, until audio returns.
    // Idle does not idle the accelerator completely: one real step on silence every keepwarm_blocks keeps the GPU
    // powered up and the context flushed.  Without it the first step after a long pause pays seconds of wake-up
    // (measured 1.2 s after 12 s of silence on a Radeon Pro 5300M) and everything it produced misses its deadline.
    bool gate_enabled = true;
    int silence_drain = 1;                      // silent blocks to run through the engine before idling
    int keepwarm_blocks = 10;                   // idle blocks between keep-warm steps (0 = never run while idle)
    int silent_blocks = 0;
    int idle_since_run = 0;
    bool idle = false;
    std::vector<float> silence;                 // worker scratch for the idle publish
    bool trace = false;                         // SRF_STREAM_TRACE=1: one line per worker block
    long long idle_wait_total = 0;              // trace aid: time spent waiting for input between blocks
    long long trace_it = 0;
    long long trace_t0 = 0;

    ~srf_stream() {
#if defined(__APPLE__)
        if (ready) dispatch_release(ready);
#endif
    }

    void wake_worker() {
#if defined(__APPLE__)
        dispatch_semaphore_signal(ready);
#else
        ready.notify_one();
#endif
    }

    void wait_for_input() {
#if defined(__APPLE__)
        dispatch_semaphore_wait(ready, DISPATCH_TIME_FOREVER);
#else
        std::unique_lock<std::mutex> lock(wake_mu);
        // The audio callback never locks wake_mu. Bound a missed notification.
        ready.wait_for(lock, std::chrono::milliseconds(4));
#endif
    }

    void publish_error(const std::string& msg) {
        { std::lock_guard<std::mutex> g(err_mu); fatal_msg = msg; }
        fatal = true;
        std::fprintf(stderr, "srf_stream: fatal: %s\n", msg.c_str());
    }

    std::vector<float> separate(const float* x, srf_step_profile& sample) {
        const auto start = now_ns();
        std::vector<float> feats = an->push(x, chunk);
        const auto analysis_done = now_ns();
        const int k = int(feats.size() / (size_t(4) * kFeatureChannels * kBands));
        net->add_features(feats.data(), k);
        std::vector<std::complex<float>> local_est;
        auto& est = cfg.optimize_balanced ? balanced_est : local_est;
        est.clear();
        const int emitted = net->step(est);
        const auto net_done = now_ns();
        if (emitted > 0) sy->push_frames(est.data(), 4 * emitted);
        auto separated = sy->read();                    // [stem * 2 + ch][n_out]
        sample.analysis_ms = (analysis_done - start) / 1e6;
        sample.compute_ms = net->last_ns_compute / 1e6;
        sample.readback_ms = net->last_ns_readback / 1e6;
        sample.masks_ms = net->last_ns_mask / 1e6;
        sample.prepare_ms = (net_done - analysis_done - net->last_ns_compute - net->last_ns_readback - net->last_ns_mask) / 1e6;
        sample.synthesis_ms = (now_ns() - net_done) / 1e6;
        return separated;
    }

    // Worker-side half of a step: analysis and the network only; the spectra are handed to the
    // synthesis stage (or synthesized inline when the stage is disabled, i.e. warm-up and
    // SRF_STREAM_OVERLAP=0).  With the stage running, sample.synthesis_ms carries the duration of
    // the previous job — close in steady state, and the p95 that matters for real time is the
    // worker cadence this sample measures.
    void separate_async(const float* x, srf_step_profile& sample) {
        const auto start = now_ns();
        std::vector<float> feats = an->push(x, chunk);
        const auto analysis_done = now_ns();
        const int k = int(feats.size() / (size_t(4) * kFeatureChannels * kBands));
        net->add_features(feats.data(), k);
        std::vector<std::complex<float>> est = take_recycled_est();
        est.clear();
        const int emitted = net->step(est);
        const auto net_done = now_ns();
        sample.analysis_ms = (analysis_done - start) / 1e6;
        sample.compute_ms = net->last_ns_compute / 1e6;
        sample.readback_ms = net->last_ns_readback / 1e6;
        sample.masks_ms = net->last_ns_mask / 1e6;
        sample.prepare_ms = (net_done - analysis_done - net->last_ns_compute - net->last_ns_readback - net->last_ns_mask) / 1e6;
        if (synth_worker.joinable()) {
            sample.synthesis_ms = last_synth_ms.load(std::memory_order_relaxed);
            submit_synthesis(std::move(est), 4 * emitted);
        } else {
            const auto synth_t0 = now_ns();
            if (emitted > 0) sy->push_frames(est.data(), 4 * emitted);
            auto separated = sy->read();
            publish(separated.data(), int64_t(separated.size() / output_channels));
            sample.synthesis_ms = (now_ns() - synth_t0) / 1e6;
        }
    }

    // Recycled spectra buffer: the synthesis stage returns each est it consumed, keeping the
    // capacity of the largest emission alive across steps.
    std::vector<std::complex<float>> take_recycled_est() {
        std::lock_guard<std::mutex> g(synth_mu);
        return std::move(synth_free);   // moved-from == empty when nothing was recycled yet
    }

    void submit_synthesis(std::vector<std::complex<float>> est, int frames) {
        std::lock_guard<std::mutex> g(synth_mu);
        synth_queue.push_back({std::move(est), frames, false});
        synth_pending.fetch_add(1, std::memory_order_release);
        synth_cv.notify_one();
    }

    void synth_loop() {
#if defined(_WIN32)
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_ABOVE_NORMAL);
#endif
        std::vector<float> separated, silence_block;
        while (true) {
            SynthJob job;
            {
                std::unique_lock<std::mutex> lock(synth_mu);
                synth_cv.wait(lock, [&] { return synth_stop.load(std::memory_order_acquire) || !synth_queue.empty(); });
                if (synth_queue.empty()) break;   // stop signalled and the queue is drained
                job = std::move(synth_queue.front());
                synth_queue.erase(synth_queue.begin());
            }
            const auto t0 = now_ns();
            try {
                if (job.silence) {
                    if (silence_block.empty()) silence_block.assign(output_channels * size_t(chunk), 0.f);
                    publish(silence_block.data(), chunk);
                    last_synth_ms.store(0.f, std::memory_order_relaxed);
                } else {
                    if (job.frames > 0) sy->push_frames(job.est.data(), job.frames);
                    separated = sy->read();       // [stem * 2 + ch][n_out]
                    publish(separated.data(), int64_t(separated.size() / output_channels));
                    last_synth_ms.store(float((now_ns() - t0) / 1e6), std::memory_order_relaxed);
                }
                // Recycle under the same mutex that guards the state reset waits on, so the
                // pending decrement cannot slip between its check and its wait.
                {
                    std::lock_guard<std::mutex> g(synth_mu);
                    if (synth_free.capacity() < job.est.capacity()) synth_free = std::move(job.est);
                    const size_t left = synth_pending.fetch_sub(1, std::memory_order_acq_rel);
                    if (left == 1) synth_idle_cv.notify_all();
                }
            } catch (const std::exception& e) {
                publish_error(e.what());          // every remaining job reports the same failure
                std::lock_guard<std::mutex> g(synth_mu);
                const size_t left = synth_pending.fetch_sub(1, std::memory_order_acq_rel);
                if (left == 1) synth_idle_cv.notify_all();
            }
        }
    }

    // Blocks until every submitted synthesis job has run and published.  The caller must hold
    // eng_mu: the worker cannot submit anything new while the stage drains.
    void quiesce_synthesis() {
        if (!synth_worker.joinable()) return;
        std::unique_lock<std::mutex> lock(synth_mu);
        synth_idle_cv.wait(lock, [&] { return synth_pending.load(std::memory_order_acquire) == 0; });
    }

    void reset_engine() {
#ifdef SRF_HAVE_SCNET
        if (scnet) {
            std::string error;
            if (!scnet->reset(error)) throw std::runtime_error(error);
            return;
        }
#endif
        net->reset();
        an->reset();
        sy->reset();
    }

    void warm_up(double* measured_p95) {
        // The optional probe exercises full-context attention, mask readback and
        // stereo synthesis before the worker or its playback clock is started.
        std::vector<float> block(2 * size_t(chunk), 0.f);
        if (measured_p95) {
            for (int i = 0; i < chunk; ++i) {
                const double angle = i * 6.283185307179586 / kSampleRate;
                block[i] = float(.16 * std::sin(125 * angle) + .09 * std::sin(575 * angle));
                block[chunk + i] = float(.14 * std::sin(150 * angle) + .11 * std::sin(675 * angle));
            }
        }
        const int lookback = std::max(cfg.R, cfg.W + cfg.A + 1);
        const int tokens = an->latency_tokens + (measured_p95 ? std::max(cfg.N, lookback) : lookback) + cfg.S;
        srf_step_profile warm{};
        for (int i = 0; i < tokens; i += cfg.S) separate(block.data(), warm);
        if (measured_p95) {
            std::array<double, 12> times;
            std::array<double, 4> energy{};
            for (auto& ms : times) {
                const auto start = now_ns();
                const auto pcm = separate(block.data(), warm);
                ms = (now_ns() - start) / 1e6;
                if (pcm.empty() || pcm.size() % output_channels != 0)
                    throw std::runtime_error("GPU calibration produced an incomplete audio block");
                const size_t stem_size = pcm.size() / energy.size();
                for (size_t i = 0; i < pcm.size(); ++i) energy[i / stem_size] += double(pcm[i]) * pcm[i];
            }
            for (double e : energy) if (!std::isfinite(e) || e <= 0)
                throw std::runtime_error("GPU calibration produced invalid four-stem audio");
            // Nearest-rank P95 over twelve complete, synchronized steps.
            *measured_p95 = *std::max_element(times.begin(), times.end());
        }
        net->warm_rebase();
        reset_engine();
    }

    void publish(const float* separated, int64_t count) {
        const int64_t first = output_frame.fetch_add(count, std::memory_order_relaxed);
        // Advance by the whole engine block, even if it arrived after its playback deadline.
        const int64_t late = std::max<int64_t>(0, played.load(std::memory_order_relaxed) - first);
        if (late >= count) return;
        std::array<const float*, output_channels> planes;
        for (size_t c = 0; c < planes.size(); ++c) planes[c] = separated + c * count + late;
        output.push(planes, size_t(count - late), first + late);
    }

    // 0 = run the engine on this block, 1 = bypass it and publish silence.  The drain first runs the silence
    // through the engine, so the tail of the last audio is released and the context settles on nothing but
    // silence; the keep-warm steps during idle keep it that way and hold the GPU at a powered state.
    bool gate(const float* block) {
#ifdef SRF_HAVE_SCNET
        if (scnet) return false;
#endif
        if (!gate_enabled || !block_is_silent(block, size_t(2) * chunk)) {
            silent_blocks = 0;
            idle = false;
            return false;
        }
        if (idle) {
            if (keepwarm_blocks <= 0 || ++idle_since_run < keepwarm_blocks) return true;
            idle_since_run = 0;
            return false;
        }
        if (++silent_blocks <= silence_drain) return false;
        idle = true;
        idle_since_run = 0;
        return true;
    }

    void publish_silence() {
        if (silence.empty()) silence.assign(output_channels * size_t(chunk), 0.f);
        if (synth_worker.joinable()) {   // keep AudioFIFO SPSC: only the synthesis stage publishes
            std::lock_guard<std::mutex> g(synth_mu);
            synth_queue.push_back({{}, 0, true});
            synth_pending.fetch_add(1, std::memory_order_release);
            synth_cv.notify_one();
        } else {
            publish(silence.data(), chunk);
        }
        idle_blocks.fetch_add(1, std::memory_order_relaxed);
    }

    void process_block(const float* block) {
        if (pipeline) {
            // Deferred cadence: flush(previous) -> submit(this) -> masks+synthesis(previous); the
            // analysis and the synthesis run while the previous graph is still on the GPU.  Warm
            // cadence: submit(this) then flush+masks+synthesis(this) in the same block, so the very
            // first publishes (with the synthesizer's start-up tail) meet their deadlines.
            srf_step_profile sample{};
            const auto start = now_ns();
            std::vector<float> feats = an->push(block, chunk);
            const auto analysis_done = now_ns();
            std::vector<std::complex<float>> est;
            int emitted = 0;
            bool flushed = false;
            double wait_ms = 0.0, readback_ms = 0.0;
            if (pipe_pending) {
                emitted = net->step_flush();               // waits for the previous graph, reads its masks out
                wait_ms = net->last_ns_compute / 1e6;      // the GPU wait of the previous step's graph
                readback_ms = net->last_ns_readback / 1e6;
                pipe_pending = false;
                flushed = true;
            }
            const auto flush_done = now_ns();
            net->add_features(feats.data(), int(feats.size() / (size_t(4) * kFeatureChannels * kBands)));
            const int submitted = net->step_submit();
            pipe_pending = submitted >= 0;
            const auto submit_done = now_ns();
            if (pipe_warm && pipe_pending) {
                emitted = net->step_flush();               // warm: publish this block in this block
                pipe_pending = false;
                wait_ms += net->last_ns_compute / 1e6;
                readback_ms += net->last_ns_readback / 1e6;
                flushed = true;
                net->step_masks(est);
                if (output_frame.load(std::memory_order_relaxed) >= delay) pipe_warm = false;
            } else if (flushed) {
                net->step_masks(est);                      // host product on the flushed copy, overlapping the GPU
            }
            if (emitted > 0) sy->push_frames(est.data(), 4 * emitted);
            auto separated = sy->read();                   // [stem * 2 + ch][n_out]
            publish(separated.data(), int64_t(separated.size() / output_channels));
            sample.analysis_ms = (analysis_done - start) / 1e6;
            sample.compute_ms = wait_ms;
            sample.readback_ms = readback_ms;
            sample.masks_ms = net->last_ns_mask / 1e6;
            sample.prepare_ms = std::max(0.0, (submit_done - flush_done - net->last_ns_build) / 1e6);
            sample.synthesis_ms = (now_ns() - submit_done) / 1e6;
            sample.total_ms = (now_ns() - start) / 1e6;
            if (trace) std::fprintf(stderr, "BLK total=%.1f ENDL", sample.total_ms);
            sample.publish_ms = std::max(0.0, sample.total_ms - (sample.analysis_ms + sample.prepare_ms + sample.compute_ms +
                                                                 sample.readback_ms + sample.masks_ms + sample.synthesis_ms));
            step_ms.add(sample);
            steps.fetch_add(1, std::memory_order_relaxed);
            return;
        }
#ifdef SRF_HAVE_SCNET
        if (scnet) {
            scnet->push(block, block + chunk, chunk);
            while (int count = scnet->read(burst.data(), burst_block)) publish(burst.data(), count);
            // The getters are read by the host while the worker is running.
            steps.store(scnet->steps(), std::memory_order_relaxed);
            step_ms.p95.store(scnet->step_ms_p95(), std::memory_order_relaxed);
            step_ms.total.store(scnet->step_ms_total(), std::memory_order_relaxed);
            return;
        }
#endif
        srf_step_profile sample{};
        const auto start = now_ns();
        separate_async(block, sample);
        sample.total_ms = (now_ns() - start) / 1e6;
        // With the synthesis stage running, sample.synthesis_ms carries the previous job's duration,
        // so the residual can go slightly negative; clamp it to keep the profile sane.
        sample.publish_ms = std::max(0.0, sample.total_ms - (sample.analysis_ms + sample.prepare_ms + sample.compute_ms +
                                                             sample.readback_ms + sample.masks_ms + sample.synthesis_ms));
        step_ms.add(sample);
        steps.fetch_add(1, std::memory_order_relaxed);
    }

    void worker_loop() {
#if defined(__APPLE__)
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);   // keep up with the RT audio thread
#elif defined(_WIN32)
        // Mirror macOS QOS_CLASS_USER_INTERACTIVE on Windows: register with MMCSS "Audio"
        // so UMA iGPU fence wakeups and analysis/masks aren't starved by browser/desktop load.
        DWORD avrt_index = 0;
        HANDLE avrt_task = AvSetMmThreadCharacteristicsW(L"Audio", &avrt_index);
        if (!avrt_task) SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_HIGHEST);
        struct AvrtGuard {
            HANDLE task;
            ~AvrtGuard() { if (task) AvRevertMmThreadCharacteristics(task); }
        } avrt_guard{avrt_task};
#endif
        try {
            std::vector<float> block(size_t(2) * chunk);
            while (!stop.load(std::memory_order_acquire)) {
                std::unique_lock<std::mutex> lock(eng_mu);
                if (captured.load(std::memory_order_acquire) - input_frame < chunk) {
                    lock.unlock();
                    const auto idle0 = now_ns();
                    wait_for_input();
                    idle_wait_total += now_ns() - idle0;
                    continue;
                }
                if (trace) {
                    std::fprintf(stderr, "IDLE it=%lld idle=%lldms ENDL", trace_it + 1, idle_wait_total / 1000000);
                    idle_wait_total = 0;
                }
                input.pull({block.data(), block.data() + chunk}, size_t(chunk), input_frame);
                input_frame += chunk;
                const bool bypass = gate(block.data());
                if (bypass) publish_silence(); else process_block(block.data());
                if (trace) {
                    std::fprintf(stderr, "it=%lld wall=%.3f in=%lld out=%lld played=%lld cap=%lld starved=%lld bypass=%d\n",
                                 ++trace_it, (now_ns() - trace_t0) / 1e9, input_frame,
                                 output_frame.load(std::memory_order_relaxed),
                                 played.load(std::memory_order_relaxed), captured.load(std::memory_order_relaxed),
                                 starved.load(std::memory_order_relaxed), (int)bypass);
                }
            }
        } catch (const std::exception& e) {
            publish_error(e.what());
        }
    }
};

static srf_stream* open_stream(const char* gguf_path, const StreamConfig& cfg,
                               double analysis_half_ms, double synth_half_ms, const char* backend,
                               int delay_ms, char* err, size_t err_len, int extra_margin_ms = 0, double* measured_p95 = nullptr) {
    auto fail = [&](const std::string& m) -> srf_stream* {
        if (err && err_len) std::snprintf(err, err_len, "%s", m.c_str());
        return nullptr;
    };
    if (!gguf_path || !*gguf_path) return fail("gguf_path is empty");
    if (cfg.S < 1 || cfg.A < 1 || cfg.R < cfg.S + 1 || cfg.N < 4 || cfg.N > 128 || cfg.W < 1) return fail("bad S/A/R/N/W");

    std::unique_ptr<srf_stream> e(new (std::nothrow) srf_stream());
    if (!e) return fail("out of memory");
#if defined(__APPLE__)
    if (!e->ready) return fail("cannot create the audio worker semaphore");
#endif
    e->cfg = cfg;
    e->half_ms_an = analysis_half_ms > 0 ? analysis_half_ms : 93.0;
    e->half_ms_sy = synth_half_ms > 0 ? synth_half_ms : 16.0;
    e->chunk = kSamplesPerToken * cfg.S;

    try {
        const std::string backend_name = backend && *backend ? backend : "auto";
        e->net = std::make_unique<SubRoFormerNet>(gguf_path, e->cfg, backend_name, false);
        NetWeights w = SubRoFormerNet::load_dsp_weights(gguf_path);
        Bank bank = build_bank_symmetric(w.sb_w.data(), (int)(w.sb_w.size() / kBands), e->half_ms_an);
        // the centre frequencies are data (GGUF sb_filter.f_center), not derivable — fill_fc semantics
        if (bank.fc.size() != (size_t)kBands) bank.fc.assign(w.sb_f_center.begin(), w.sb_f_center.end());
        else for (int b = 0; b < kBands; ++b) bank.fc[(size_t)b] = w.sb_f_center[(size_t)b];
        e->an = std::make_unique<StreamingAnalysis>(bank);
        e->sy = std::make_unique<StreamingSynthesis>(w.sb_up.data(), w.sb_f_center.data(), int(e->half_ms_sy));
        if (backend_name == "metal" || e->net->uses_vulkan()) e->warm_up(measured_p95);

        // The silence gate first runs one full context of silence (attention window, analysis, lookahead) through the
        // engine: that releases the tail of the last audio and leaves the engine holding nothing else, which is
        // where skipping further steps stops changing the state.
        e->gate_enabled = env_enabled("SRF_STREAM_SILENCE_GATE");
        {
            const char* tv = std::getenv("SRF_STREAM_TRACE");
            e->trace = tv && *tv && std::strcmp(tv, "0") != 0;
            e->trace_t0 = now_ns();
        }
        // The silence drain runs the engine on silence until the K/V rings (the last round_up(N,32) tokens) and
        // the analysis/lookahead path hold nothing but silence: the tail of the last audio is released and the
        // resumed step attends to the same all-silence context an un-gated engine would have.  About 2.6 s of
        // full-rate stepping at the onset of a pause; shorter gaps never engage the gate at all.
        const int ring_tokens = ((cfg.N + 31) / 32) * 32;
        const int drain_tokens = std::max(ring_tokens, cfg.R + e->an->latency_tokens + cfg.A);
        e->silence_drain = std::max(1, (drain_tokens + cfg.S - 1) / cfg.S);
        // Keep-warm cadence, in blocks: one real step every ~2.4 s of idle (2.88 s of idle measured harmless,
        // 11.8 s measured at 1.2 s of wake-up).  SRF_STREAM_SILENCE_KEEPWARM overrides the seconds (0 = off).
        const double keepwarm_s = env_seconds("SRF_STREAM_SILENCE_KEEPWARM", 2.4);
        e->keepwarm_blocks = keepwarm_s > 0 ? std::max(1, int(keepwarm_s * kSampleRate / e->chunk + 0.5)) : 0;

        // Auto delay covers the analysis/lookahead window and 150 ms of scheduling margin.  A step that runs longer
        // than (margin + 26.75) ms misses its playback deadline, and the GPUs of Intel Macs step close enough to the
        // budget that the historical margin starved there (Power Saving tier: 17-18% of a minute zero-filled under
        // desktop load), so those builds carry 100 ms more.  On Vulkan, serial GPU + overlapped synthesis
        // (SRF_STREAM_OVERLAP=1) runs step p95 ~250-340 ms on UMA iGPUs, so auto delay carries a 300 ms scheduling
        // reserve (total 450 ms margin; SRF_STREAM_VK_RESERVE_MS overrides it) to absorb OS/driver spikes without
        // dropouts; the opt-in async pipeline (SRF_STREAM_PIPELINE=1) publishes one block late and carries its
        // own pipeline delay reserve.
        e->pipeline = !e->scnet && e->net->uses_vulkan() && cfg.optimize_balanced &&
                      env_int("SRF_STREAM_PIPELINE", 0) != 0;
        const int pipeline_reserve_ms = e->pipeline ? env_int("SRF_STREAM_PIPELINE_DELAY", 100) : 0;
        if (delay_ms <= 0) {
            const int d = e->an->latency_tokens;
#if defined(__APPLE__) && defined(__x86_64__)
            const int scheduling_reserve_ms = 100;
#else
            const int scheduling_reserve_ms = e->net->uses_vulkan()
                ? env_int("SRF_STREAM_VK_RESERVE_MS", e->pipeline ? 100 : 300)
                : 0;
#endif
            delay_ms = int((d + cfg.A) * 40 + 26.75 + cfg.S * 40 + 150.0 + scheduling_reserve_ms + extra_margin_ms +
                           pipeline_reserve_ms + 0.999);
        }
        e->delay = int(int64_t(delay_ms) * kSampleRate / 1000);
        // The synthesis stage overlaps the CPU-side synthesis of step k with the analysis and GPU
        // graph of step k+1.  Output, latency and the delay line are unchanged: each block still
        // publishes right after its own synthesis; only the next step starts earlier.  It also
        // takes over publishing entirely, which is what keeps the SPSC output FIFO single-producer.
        // SRF_STREAM_OVERLAP=0 (and the warm-up path above) synthesize inline on the worker.
        // On Vulkan the async pipeline (decided above, before the delay line is sized) supersedes
        // the stage: the same overlap on one thread.
        e->overlap = env_enabled("SRF_STREAM_OVERLAP");
        if (e->overlap && !e->scnet && !e->pipeline) e->synth_worker = std::thread(&srf_stream::synth_loop, e.get());
        e->input.allocate(size_t(e->chunk) * 6 + 16384);
        e->output.allocate(size_t(e->delay) + 19200);
        e->played.store(-int64_t(e->delay), std::memory_order_relaxed);
        e->worker = std::thread(&srf_stream::worker_loop, e.get());
    } catch (const std::exception& ex) {
        if (err && err_len) std::snprintf(err, err_len, "engine init: %s", ex.what());
        return nullptr;
    }

    return e.release();
}

static bool backend_uses_vulkan(const char* backend) {
#if defined(SRF_HAVE_VULKAN)
    const std::string name = backend && *backend ? backend : "auto";
    if (name.rfind("dev:Vulkan", 0) == 0) return true;
    if (name == "gpu" || name == "auto") {
        ggml_backend_dev_t dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU);
        return dev && std::strncmp(ggml_backend_dev_name(dev), "Vulkan", 6) == 0;
    }
    return false;
#else
    (void)backend;
    return false;
#endif
}

extern "C" {

int srf_stream_sample_rate(void) { return kSampleRate; }
int srf_stream_stems(void) { return kStemCount; }
int srf_stream_channels(void) { return kChannels; }

srf_stream* srf_stream_open(const char* gguf_path, int S, int A, int R, int N, int W,
                            double analysis_half_ms, double synth_half_ms, const char* backend,
                            int delay_ms, char* err, size_t err_len) {
    StreamConfig cfg{S, A, R, N, W};
    cfg.optimize_balanced = backend_uses_vulkan(backend);
    return open_stream(gguf_path, cfg, analysis_half_ms, synth_half_ms, backend, delay_ms, err, err_len);
}

srf_stream* srf_stream_open_original_base(const char* gguf_path, const char* backend, char* err, size_t err_len) {
    const std::string device = backend && *backend ? backend : "auto";
    StreamConfig cfg{6, 2, 8, 50, 12};
    cfg.optimize_balanced = device != "cpu";
    return open_stream(gguf_path, cfg, 93, 16, device.c_str(), 0, err, err_len);
}

srf_stream* srf_stream_open_sprime_profiled(const char* gguf_path, int tier, const char* backend, double* measured_p95, char* err, size_t err_len) {
    if (measured_p95) *measured_p95 = 0;
#if defined(SRF_HAVE_METAL)
    const std::string name = backend && *backend ? backend : "metal";
#else
    const std::string name = backend && *backend ? backend : "gpu";
#endif
    StreamConfig cfg;
    switch (tier) {
    case SRF_TIER_LOW_LATENCY: cfg = {2, 1, 7, 50, 12}; break;
    case SRF_TIER_STANDARD: cfg = {4, 1, 7, 50, 12}; break;
    case SRF_TIER_POWER_SAVING: cfg = {6, 1, 9, 50, 12}; break;
    default:
        if (err && err_len) std::snprintf(err, err_len, "unknown tier %d", tier);
        return nullptr;
    }
    // the optimized layout (trimmed heads, emitted-frame readback) pays off on accelerators; CPU keeps the reference
    // layout
    cfg.optimize_balanced = name != "cpu";
    // Power Saving recompute window probe (R is a preset value, not free: R = S + A + 1 = 8
    // passes validation but measurably changes the output — the 9th recomputed token is
    // load-bearing — so the preset stays 9; SRF_TIER_ECO_{S,A,R,N,W} exist for A/B measurement only).
    if (tier == SRF_TIER_POWER_SAVING) {
        cfg.S = env_int("SRF_TIER_ECO_S", cfg.S);
        cfg.A = env_int("SRF_TIER_ECO_A", cfg.A);
        cfg.R = env_int("SRF_TIER_ECO_R", cfg.R);
        cfg.N = env_int("SRF_TIER_ECO_N", cfg.N);
        cfg.W = env_int("SRF_TIER_ECO_W", cfg.W);
    }
    // Power Saving uses larger bursts. Its default Metal playback reserve absorbs GPU scheduling spikes.
    int extra_margin = name == "metal" && tier == SRF_TIER_POWER_SAVING ? 80 : 0;
    if (tier == SRF_TIER_POWER_SAVING) extra_margin = env_int("SRF_TIER_ECO_MARGIN", extra_margin);
    return open_stream(gguf_path, cfg, 62, 16, name.c_str(), 0, err, err_len, extra_margin, measured_p95);
}

srf_stream* srf_stream_open_sprime_tier(const char* gguf_path, int tier, const char* backend, char* err, size_t err_len) {
    return srf_stream_open_sprime_profiled(gguf_path, tier, backend, nullptr, err, err_len);
}

srf_stream* srf_stream_open_sprime_balanced_on(const char* gguf_path, const char* backend, char* err, size_t err_len) {
    return srf_stream_open_sprime_tier(gguf_path, SRF_TIER_LOW_LATENCY, backend && *backend ? backend : "auto", err, err_len);
}

srf_stream* srf_stream_open_sprime_balanced(const char* gguf_path, char* err, size_t err_len) {
    return srf_stream_open_sprime_tier(gguf_path, SRF_TIER_LOW_LATENCY, nullptr, err, err_len);
}

srf_stream* srf_stream_open_scnet(const char* path, int delay_ms, char* err, size_t err_len) {
    auto fail = [&](const char* msg) -> srf_stream* {
        if (err && err_len) std::snprintf(err, err_len, "%s", msg);
        return nullptr;
    };
#ifdef SRF_HAVE_SCNET
    if (!path || !*path) return fail("SCNet model path is empty");
    try {
        auto e = std::make_unique<srf_stream>();
#if defined(__APPLE__)
        if (!e->ready) return fail("cannot create the SCNet worker semaphore");
#endif
        std::string error;
        e->scnet = scnet::ScnetEngine::open(path, error);
        if (!e->scnet) return fail(error.c_str());
        e->chunk = 1024;
        // Each pass releases 743 ms of audio. Keep one burst plus scheduling
        // headroom in the queues even when a host requests a short delay.
        if (delay_ms <= 0) {
            const auto frames = e->scnet->latency_host_samples();
            int margin_ms = 250;
#if defined(_WIN32)
            // Measure the all-padding first pass on this CPU. It has no audible
            // output and would otherwise occupy the first live callback period.
            float silence = 0;
            e->scnet->push(&silence, &silence, 0);
            margin_ms = std::max(margin_ms, int(std::ceil(e->scnet->step_ms_p95() * 1.4)) + 50);
#endif
            delay_ms = int((frames * 1000 + kSampleRate - 1) / kSampleRate) + margin_ms;
        }
        e->delay = int(int64_t(delay_ms) * kSampleRate / 1000);
        e->input.allocate(kSampleRate * 2);
        e->output.allocate(size_t(e->delay) + 73728);
        e->burst.resize(srf_stream::output_channels * srf_stream::burst_block);
        e->played = -int64_t(e->delay);
        e->worker = std::thread(&srf_stream::worker_loop, e.get());
        return e.release();
    } catch (const std::exception& ex) {
        return fail(ex.what());
    }
#else
    return fail("SCNet is unavailable on this architecture");
#endif
}

int srf_stream_discrete_gpu(char* name, size_t name_len) {
    try {
        ggml_backend_dev_t dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_GPU);
        if (!dev) return 0;
        if (name && name_len) std::snprintf(name, name_len, "%s", ggml_backend_dev_description(dev));
        return 1;
    } catch (...) {
        return 0;
    }
}

int srf_stream_vulkan_adapter(int ordinal, char* id, char* name, char* key, size_t size,
                              unsigned long long* free_bytes, unsigned long long* total_bytes) {
#ifdef SRF_HAVE_VULKAN
    if (ordinal < 0 || !id || !name || !key || !size || !free_bytes || !total_bytes) return 0;
    try {
        const auto reg = ggml_backend_vk_reg();
        if (!reg) return 0;
        for (size_t i = 0; i < ggml_backend_reg_dev_count(reg); ++i) {
            auto dev = ggml_backend_reg_dev_get(reg, i);
            // Vulkan runtimes can also enumerate software and virtual devices.
            if (ggml_backend_dev_type(dev) != GGML_BACKEND_DEVICE_TYPE_GPU ||
                !ggml_backend_vk_get_discrete_key(int(i), key, size) || ordinal-- != 0) continue;
            size_t available, total;
            ggml_backend_dev_memory(dev, &available, &total);
            *free_bytes = available;
            *total_bytes = total;
            std::snprintf(id, size, "%s", ggml_backend_dev_name(dev));
            std::snprintf(name, size, "%s", ggml_backend_dev_description(dev));
            return 1;
        }
    } catch (...) { }
#else
    (void)ordinal; (void)id; (void)name; (void)key; (void)size; (void)free_bytes; (void)total_bytes;
#endif
    return 0;
}

const char* srf_stream_device(const srf_stream* e) {
    if (!e) return nullptr;
    return e->net ? e->net->device_description() : "CPU";
}

int srf_stream_vulkan_info(const srf_stream* e, char* info, size_t size) {
    return e && e->net && e->net->vulkan_info(info, size);
}

unsigned long long srf_stream_peak_model_bytes(const srf_stream* e) {
    return e && e->net ? e->net->peak_model_bytes() : 0;
}

void srf_stream_close(srf_stream* e) {
    if (!e) return;
    e->stop.store(true, std::memory_order_release);
    e->wake_worker();
    if (e->worker.joinable()) e->worker.join();
    // The worker no longer submits anything; the synthesis stage drains what is left and exits.
    // The flag is stored under synth_mu so the stage cannot check-then-sleep past it.
    {
        std::lock_guard<std::mutex> g(e->synth_mu);
        e->synth_stop.store(true, std::memory_order_release);
        e->synth_cv.notify_all();
    }
    if (e->synth_worker.joinable()) e->synth_worker.join();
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

    const int64_t first_input = e->captured.load(std::memory_order_relaxed);
    const size_t accepted = e->input.push({L, R}, size_t(n), first_input);
    e->in_samples.fetch_add(accepted, std::memory_order_relaxed);
    e->captured.store(first_input + n, std::memory_order_release);
    if ((first_input + n) / e->chunk != first_input / e->chunk) e->wake_worker();

    if (out8) {
        std::array<float*, srf_stream::output_channels> planes;
        for (size_t c = 0; c < planes.size(); ++c) planes[c] = out8 + c * size_t(n);
        const int64_t first_output = e->played.load(std::memory_order_relaxed);
        const int64_t played = first_output + n;
        const size_t available = e->output.pull(planes, size_t(n), first_output);
        // Initial delay is intentional silence, not a missed playback deadline.
        const int64_t due = std::max<int64_t>(0, played) - std::max<int64_t>(0, first_output);
        if (due > int64_t(available)) e->starved.fetch_add(due - int64_t(available), std::memory_order_relaxed);
        e->played.store(played, std::memory_order_relaxed);
    }
    return 0;
}

int srf_stream_reset(srf_stream* e) {
    if (!e || e->fatal) return -1;
    std::lock_guard<std::mutex> lock(e->eng_mu);
    try {
        e->quiesce_synthesis();   // drain the stage; eng_mu keeps the worker from submitting meanwhile
        e->reset_engine();
    } catch (const std::exception& ex) {
        e->publish_error(ex.what());
        return -1;
    }
    e->input.clear();
    e->output.clear();
    e->input_frame = 0;
    e->output_frame.store(0, std::memory_order_relaxed);
    e->captured = 0;
    e->played = -int64_t(e->delay);
    e->in_samples = e->starved = e->steps = e->idle_blocks = 0;
    e->silent_blocks = 0;
    e->idle = false;
    e->pipe_pending = false;   // reset_engine() (above) already synchronized the submitted graph away
    e->pipe_warm = true;       // a restarted stream re-primes the delay line before deferring
    e->step_ms.clear();
    return 0;
}

long long srf_stream_in_samples(const srf_stream* e) { return e ? e->in_samples.load() : -1; }
long long srf_stream_out_samples(const srf_stream* e) { return e ? e->played.load(std::memory_order_relaxed) + e->delay : -1; }
long long srf_stream_starved(const srf_stream* e) { return e ? e->starved.load() : -1; }
long long srf_stream_steps(const srf_stream* e) { return e ? e->steps.load() : -1; }
long long srf_stream_idle_blocks(const srf_stream* e) { return e ? e->idle_blocks.load() : -1; }
double srf_stream_step_audio_ms(const srf_stream* e) {
    if (!e) return 0;
#ifdef SRF_HAVE_SCNET
    if (e->scnet) return e->scnet->step_audio_ms();
#endif
    return 1000.0 * e->chunk / kSampleRate;
}

double srf_stream_step_ms_p95(const srf_stream* e) { return e ? e->step_ms.p95.load() : -1.0; }
double srf_stream_step_ms_total(const srf_stream* e) { return e ? e->step_ms.total.load() : -1.0; }

int srf_stream_p95_profile(srf_stream* e, srf_step_profile* profile) {
    if (!e || !profile) return 0;
    std::lock_guard<std::mutex> lock(e->step_ms.profile_mu);
    *profile = e->step_ms.profile;
    return e->step_ms.profile_count;
}

}  // extern "C"
