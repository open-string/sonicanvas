// scnet_abi_check.cpp — stream a planar-stereo f32 file through the plain-SCNet Sechet
// engine and report latency, throughput and dropouts.  Output: 8-channel planar f32.
//
// Two modes:
//   default    48 kHz input through the public C ABI (srf_stream_open_scnet), paced at
//              real time with absolute playback deadlines;
//              output sample t corresponds to input sample t, srf stem order
//              (vocals, bass, drums, other).
//   --model    44.1 kHz input injected past the resampler (ScnetEngine::push_model), so the
//              model stream sees scnet_scratch's exact samples; output is the raw model-rate
//              stream in SCNet order (drums, bass, other, vocals), index-aligned with
//              scnet_scratch --pipeline output[prefill:] (no delay shift).  Unpaced.
//
//   scnet_abi_check <model.gguf> <in.f32 planar stereo> <out.f32> [--fast] [--model]
#include "../include/srf_stream.h"
#include "../src/scnet/scnet_stream.h"

#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <thread>
#include <vector>

static std::vector<float> read_f32(const char* path) {
    FILE* f = fopen(path, "rb");
    if (!f) return {};
    fseek(f, 0, SEEK_END);
    long sz = ftell(f);
    fseek(f, 0, SEEK_SET);
    std::vector<float> v((size_t)sz / 4);
    if (!v.empty() && fread(v.data(), 4, v.size(), f) != v.size()) v.clear();
    fclose(f);
    return v;
}

int main(int argc, char** argv) {
    if (argc < 4) {
        fprintf(stderr, "usage: scnet_abi_check <model.gguf> <in.f32> <out.f32> [--fast] [--model]\n");
        return 2;
    }
    bool fast = false, model = false;
    double pace_scale = 1.0;
    for (int i = 4; i < argc; i++) {
        if (!strcmp(argv[i], "--fast")) fast = true;
        if (!strcmp(argv[i], "--model")) model = true;
        if (!strncmp(argv[i], "--pace=", 7)) {
            pace_scale = std::strtod(argv[i] + 7, nullptr);
            if (!std::isfinite(pace_scale) || pace_scale < 1.0) return 2;
        }
    }
    const auto input = read_f32(argv[2]);
    if (input.empty() || input.size() % 2) { fprintf(stderr, "read %s failed\n", argv[2]); return 1; }
    const size_t samples = input.size() / 2;
    std::vector<std::vector<float>> chans(8);

    const auto t0 = std::chrono::steady_clock::now();
    if (model) {
        // direct model-rate injection; no delay line, drain as we go
        std::string err;
        auto eng = srf::scnet::ScnetEngine::open(argv[1], err);
        if (!eng) { fprintf(stderr, "open: %s\n", err.c_str()); return 1; }
        const size_t block = 44100 * 10;               // 10 s, then drain
        std::vector<float> blk(8 * 441000);
        for (size_t pos = 0; pos < samples; pos += block) {
            const int n = (int)std::min(block, samples - pos);
            eng->push_model(input.data() + pos, input.data() + samples + pos, n);
            const int got = eng->read_model(blk.data(), 441000);
            for (int c = 0; c < 8; c++)
                chans[c].insert(chans[c].end(), blk.begin() + (size_t)c * got,
                                blk.begin() + (size_t)(c + 1) * got);
        }
        eng->flush();
        for (;;) {
            const int got = eng->read_model(blk.data(), 441000);
            if (got <= 0) break;
            for (int c = 0; c < 8; c++)
                chans[c].insert(chans[c].end(), blk.begin() + (size_t)c * got,
                                blk.begin() + (size_t)(c + 1) * got);
        }
        const double wall = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
        fprintf(stderr, "model mode: %.2fs audio in %.2fs (RTF %.3f)  steps %lld  p95 %.2f ms  out %zu/ch\n",
                double(samples) / 44100.0, wall, wall / (double(samples) / 44100.0),
                (long long)eng->steps(), eng->step_ms_p95(), chans[0].size());
    } else {
        const int rate = srf_stream_sample_rate();
        char err[256] = {0};
        srf_stream* s = srf_stream_open_scnet(argv[1], 0, err, sizeof err);
        if (!s) { fprintf(stderr, "open: %s\n", err); return 1; }
        const int delay = srf_stream_delay_samples(s);
        fprintf(stderr, "delay: %d samples (%.1f ms)\n", delay, delay * 1000.0 / rate);

        std::vector<float> blkout;
        const int block = 480;                         // 10 ms
        // pace at real time: the delay-line margin (burst + compute) is
        // calibrated for a 1x feed, exactly like the app's audio callback
        fprintf(stderr, "wall seconds per audio second: %.3f\n", pace_scale);
        const auto start = std::chrono::steady_clock::now();
        long long fed = 0;
        const auto pace = [&](int n) {
            fed += n;
            if (!fast) std::this_thread::sleep_until(start + std::chrono::microseconds(static_cast<long long>(fed * 1e6 * pace_scale / rate)));
        };
        for (size_t pos = 0; pos < samples; pos += block) {
            const int n = (int)((samples - pos < (size_t)block) ? samples - pos : block);
            blkout.assign((size_t)n * 8, 0.f);
            if (srf_stream_process(s, input.data() + pos, input.data() + samples + pos, n,
                                   blkout.data()) != 0) {
                fprintf(stderr, "process failed: %s\n", srf_stream_error(s) ? srf_stream_error(s) : "?");
                return 1;
            }
            for (int c = 0; c < 8; ++c)
                chans[c].insert(chans[c].end(), blkout.begin() + (size_t)c * n,
                                blkout.begin() + (size_t)(c + 1) * n);
            pace(n);
        }
        // drain the delay line with paced silence until every real sample is out
        std::vector<float> tail((size_t)block * 8);
        std::vector<float> zin((size_t)block, 0.f);
        for (int remaining = delay; remaining > 0; remaining -= block) {
            const int n = std::min(block, remaining);
            if (srf_stream_process(s, zin.data(), zin.data(), n, tail.data()) != 0) return 1;
            for (int c = 0; c < 8; ++c)
                chans[c].insert(chans[c].end(), tail.begin() + c * n, tail.begin() + (c + 1) * n);
            pace(n);
        }
        const double wall = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
        const double audio = double(samples) / rate;
        fprintf(stderr, "audio %.2fs wall %.2fs%s  starved %lld  out %lld/%zu  steps %lld  p95 %.2f ms\n",
                audio, wall, fast ? " (unpaced)" : "", srf_stream_starved(s),
                srf_stream_out_samples(s), size_t(fed), srf_stream_steps(s),
                srf_stream_step_ms_p95(s));
        const bool ok = srf_stream_in_samples(s) == fed && (fast || srf_stream_starved(s) == 0);
        const bool reset = srf_stream_reset(s) == 0 && srf_stream_in_samples(s) == 0 &&
                           srf_stream_out_samples(s) == 0 && srf_stream_steps(s) == 0;
        srf_stream_close(s);
        if (!ok || !reset) return 1;
        for (auto& chan : chans) chan.erase(chan.begin(), chan.begin() + delay);
    }

    FILE* f = fopen(argv[3], "wb");
    if (!f) return 1;
    bool ok = true;
    for (const auto& chan : chans)
        ok = ok && fwrite(chan.data(), sizeof(float), chan.size(), f) == chan.size();
    return fclose(f) == 0 && ok ? 0 : 1;
}
