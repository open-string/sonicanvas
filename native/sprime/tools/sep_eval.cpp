// sep_eval.cpp — sonicanvas-local evaluation shim (NOT part of Separatit's engine/tools).
//
// Runs one streaming separation config over an f32 input file and writes the stems, with the
// exact CLI contract research/ggml_subroformer/eval_native.py expects from its --bin driver:
//
//   sep_eval run --gguf <model.gguf> --config S,A,R,N,W --backend metal \
//                --input in.f32 --output out.f32 --analysis-half-ms 62 [--synth-half-ms 16]
//                [--delay-ms 0] [--optimized] [--pace 1]
//
// input.f32:  interleaved stereo 48 kHz float32.  output.f32: planar [stem*2+ch][t] aligned with
// the input (vocals, bass, drums, other), i.e. the fixed engine delay line is trimmed, exactly
// like srf_compare run.  Feeding is paced in real time by default: srf_stream_process() accepts
// only what its input FIFO holds and silently drops the rest, so faster-than-real-time feeding
// would corrupt the run.
//
// --optimized opens through Separatit's accelerated entry points when the config matches one
// (2/1/7 -> SRF_TIER_LOW_LATENCY, 4/1/7 -> STANDARD, 6/1/9 -> POWER_SAVING, 6/2/8@93ms ->
// original_base); other configs always use the reference srf_stream_open path.
#include "../include/srf_stream.h"

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <string>
#include <thread>
#include <vector>

namespace {

bool load(const char* path, std::vector<float>& v) {
    std::ifstream f(path, std::ios::binary | std::ios::ate);
    if (!f) return false;
    const std::streamoff bytes = f.tellg();
    if (bytes < 0 || bytes % sizeof(float) != 0) return false;
    v.resize(static_cast<size_t>(bytes) / sizeof(float));
    f.seekg(0);
    f.read(reinterpret_cast<char*>(v.data()), static_cast<std::streamsize>(v.size() * sizeof(float)));
    return static_cast<bool>(f);
}

int usage() {
    std::fprintf(stderr,
                 "usage: sep_eval run --gguf <model.gguf> --config S,A,R,N,W --backend <name>\n"
                 "                    --input <in.f32> --output <out.f32> --analysis-half-ms <ms>\n"
                 "                    [--synth-half-ms 16] [--delay-ms 0] [--optimized] [--pace 1]\n");
    return 2;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc < 2 || std::strcmp(argv[1], "run") != 0) return usage();
    std::string gguf, backend = "metal", input, output, config = "2,1,7,50,12";
    double half = 62, synth_half = 16, pace = 1;
    int delay_ms = 0;
    bool optimized = false;
    for (int i = 2; i < argc; ++i) {
        auto value = [&]() -> const char* { return i + 1 < argc ? argv[++i] : ""; };
        if (!std::strcmp(argv[i], "--gguf")) gguf = value();
        else if (!std::strcmp(argv[i], "--config")) config = value();
        else if (!std::strcmp(argv[i], "--backend")) backend = value();
        else if (!std::strcmp(argv[i], "--input")) input = value();
        else if (!std::strcmp(argv[i], "--output")) output = value();
        else if (!std::strcmp(argv[i], "--analysis-half-ms")) half = std::atof(value());
        else if (!std::strcmp(argv[i], "--synth-half-ms")) synth_half = std::atof(value());
        else if (!std::strcmp(argv[i], "--delay-ms")) delay_ms = std::atoi(value());
        else if (!std::strcmp(argv[i], "--pace")) pace = std::atof(value());
        else if (!std::strcmp(argv[i], "--optimized")) optimized = true;
        else return usage();
    }
    if (gguf.empty() || input.empty() || output.empty()) return usage();
    int S = 2, A = 1, R = 7, N = 50, W = 12;
    if (std::sscanf(config.c_str(), "%d,%d,%d,%d,%d", &S, &A, &R, &N, &W) != 5) return usage();

    std::vector<float> in;
    if (!load(input.c_str(), in) || in.size() < 2 || in.size() % 2 != 0) {
        std::fprintf(stderr, "cannot read %s\n", input.c_str());
        return 1;
    }
    const size_t frames = in.size() / 2;

    char err[512] = {0};
    srf_stream* s = nullptr;
    if (optimized) {
        int tier = -1;
        if (S == 2 && A == 1 && R == 7) tier = SRF_TIER_LOW_LATENCY;
        else if (S == 4 && A == 1 && R == 7) tier = SRF_TIER_STANDARD;
        else if (S == 6 && A == 1 && R == 9) tier = SRF_TIER_POWER_SAVING;
        if (S == 6 && A == 2 && R == 8 && half == 93)
            s = srf_stream_open_original_base(gguf.c_str(), backend.c_str(), err, sizeof err);
        else if (tier >= 0)
            s = srf_stream_open_sprime_tier(gguf.c_str(), tier, backend.c_str(), err, sizeof err);
    }
    if (!s)
        s = srf_stream_open(gguf.c_str(), S, A, R, N, W, half, synth_half, backend.c_str(), delay_ms, err, sizeof err);
    if (!s) {
        std::fprintf(stderr, "open failed: %s\n", err);
        return 1;
    }
    const size_t delay = static_cast<size_t>(srf_stream_delay_samples(s));
    std::printf("open ok, delay %zu samples (%.0f ms)\n", delay, delay * 1000.0 / 48000);

    const int block = 960;   // 20 ms, as the apps feed
    const size_t total = frames + delay;   // run on until the delay line has flushed
    std::vector<float> left(block), right(block), out8(static_cast<size_t>(block) * 8), out(total * 8);
    size_t done = 0;
    const auto start = std::chrono::steady_clock::now();
    while (done < total) {
        const int n = static_cast<int>(std::min<size_t>(block, total - done));
        for (int i = 0; i < n; ++i) {
            const size_t t = done + i;
            left[i] = t < frames ? in[2 * t] : 0.f;
            right[i] = t < frames ? in[2 * t + 1] : 0.f;
        }
        if (srf_stream_process(s, left.data(), right.data(), n, out8.data()) != 0) {
            std::fprintf(stderr, "process failed: %s\n", srf_stream_error(s));
            srf_stream_close(s);
            return 1;
        }
        for (int c = 0; c < 8; ++c)
            std::memcpy(&out[static_cast<size_t>(c) * total + done], &out8[static_cast<size_t>(c) * n], n * sizeof(float));
        done += n;
        if (pace > 0)
            std::this_thread::sleep_until(start + std::chrono::microseconds(static_cast<long long>(done * 1e6 / 48000 * pace)));
    }

    std::vector<float> stems(frames * 8);   // drop the leading delay so stems line up with the input
    for (int c = 0; c < 8; ++c)
        std::memcpy(&stems[static_cast<size_t>(c) * frames], &out[static_cast<size_t>(c) * total + delay], frames * sizeof(float));
    std::ofstream file(output, std::ios::binary);
    file.write(reinterpret_cast<const char*>(stems.data()), static_cast<std::streamsize>(stems.size() * sizeof(float)));
    file.close();
    if (!file) {
        std::fprintf(stderr, "cannot write %s\n", output.c_str());
        srf_stream_close(s);
        return 1;
    }
    std::printf("steps %lld, starved samples %lld, step p95 %.2f ms\n", srf_stream_steps(s),
                srf_stream_starved(s), srf_stream_step_ms_p95(s));
    const char* failure = srf_stream_error(s);
    const int status = failure ? 1 : 0;
    if (failure) std::fprintf(stderr, "stream error: %s\n", failure);
    srf_stream_close(s);
    return status;
}
