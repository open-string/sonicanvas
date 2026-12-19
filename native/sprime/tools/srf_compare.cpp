// srf_compare: run S' Balanced on one backend over a music file, and compare the stems two runs produce.
//
//   srf_compare run  <model.gguf> <input.f32> <backend> <stems.f32> [pace] [tier]
//   srf_compare diff <a.f32> <b.f32> [--exact | --limits min-snr-db max-peak]
//   srf_compare gpu
//
// input.f32 is interleaved stereo 48 kHz float32, for example from
//   ffmpeg -i song.wav -f f32le -ac 2 -ar 48000 input.f32
// The input is fed in 20 ms blocks, as the apps do.  pace 1 feeds it in real time (the default); larger values feed it
// more slowly, so a backend that is too slow for real time still produces complete stems to compare.
// tier is 0 (power saving), 1 (standard) or 2 (low latency, S' Balanced: the default), or "S,A,R"
// to run one explicit stream config through the reference srf_stream_open path (62/16 ms halves).
// stems.f32 holds the eight output channels (vocals L/R, bass, drums, other) one after another, aligned with the input.
// For a quality regression check, use two runs with zero starved samples. --exact checks every bit;
// --limits checks the specified maximum sample error and minimum SNR independently for each stem.
#include "srf_stream.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <limits>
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
                 "usage: srf_compare run <model.gguf> <input.f32> <backend> <stems.f32> [pace] [tier]\n"
                 "       srf_compare diff <a.f32> <b.f32> [--exact | --limits min-snr-db max-peak]\n"
                 "       srf_compare gpu\n"
                 "backend: cpu | metal | gpu | dev:<ggml device name>, e.g. dev:Vulkan0\n");
    return 2;
}

int gpu() {
    char name[256] = {0};
    if (!srf_stream_discrete_gpu(name, sizeof name)) {
        std::printf("no discrete GPU\n");
        return 1;
    }
    std::printf("discrete GPU: %s\n", name);
    return 0;
}

// Signal-to-noise ratio of b against a, per stem (both channels).
int diff(const char* path_a, const char* path_b, bool exact, double min_snr, double max_peak) {
    std::vector<float> a, b;
    if (!load(path_a, a) || !load(path_b, b)) {
        std::fprintf(stderr, "cannot read %s or %s\n", path_a, path_b);
        return 1;
    }
    if (a.size() != b.size() || a.empty() || a.size() % 8 != 0) {
        std::fprintf(stderr, "the files must be stem outputs of the same input\n");
        return 1;
    }
    const size_t n = a.size() / 8;
    const char* stems[4] = {"vocals", "bass", "drums", "other"};
    double worst = std::numeric_limits<double>::infinity();
    bool passed = true;
    for (int s = 0; s < 4; ++s) {
        double signal = 0, error = 0, peak = 0;
        for (size_t i = static_cast<size_t>(s) * 2 * n; i < static_cast<size_t>(s + 1) * 2 * n; ++i) {
            if (!std::isfinite(a[i]) || !std::isfinite(b[i])) {
                std::fprintf(stderr, "%s: non-finite sample at channel %zu, frame %zu\n", stems[s], i / n % 2, i % n);
                return 1;
            }
            const double d = static_cast<double>(a[i]) - b[i];
            signal += static_cast<double>(a[i]) * a[i];
            error += d * d;
            peak = std::max(peak, std::fabs(d));
        }
        const double snr = error > 0 ? 10 * std::log10(signal / error) : std::numeric_limits<double>::infinity();
        worst = std::min(worst, snr);
        // A silent reference has no signal power. Its absolute peak limit still applies.
        if (peak > max_peak || (signal > 0 && snr < min_snr)) passed = false;
        std::printf("%-7s SNR %7.2f dB  max |diff| %.2e\n", stems[s], snr, peak);
    }
    std::printf("worst   SNR %7.2f dB\n", worst);
    if (exact && std::memcmp(a.data(), b.data(), a.size() * sizeof(float)) != 0) {
        std::fprintf(stderr, "stem outputs differ at the byte level\n");
        return 1;
    }
    return passed ? 0 : 1;
}

int run(const char* model, const char* input, const char* backend, const char* output, double pace, const char* tier_s) {
    std::vector<float> in;
    if (!load(input, in) || in.size() < 2 || in.size() % 2 != 0) {
        std::fprintf(stderr, "cannot read %s\n", input);
        return 1;
    }
    const size_t frames = in.size() / 2;
    int S = 0, A = 0, R = 0;
    const bool sar = std::sscanf(tier_s, "%d,%d,%d", &S, &A, &R) == 3 && S > 0 && A > 0 && R > 0;
    int tier = SRF_TIER_LOW_LATENCY;
    if (!sar) {
        tier = std::atoi(tier_s);
        if (tier < SRF_TIER_POWER_SAVING || tier > SRF_TIER_LOW_LATENCY) return usage();
    }
    char error[512] = {0};
    const auto t0 = std::chrono::steady_clock::now();
    // "S,A,R" runs the reference srf_stream_open path the apps use for non-balanced presets;
    // a plain tier number runs the profiled tier entry (optimized layout, +80 ms reserve on Metal tier 0).
    srf_stream* s = sar
        ? srf_stream_open(model, S, A, R, 50, 12, 62.0, 16.0, backend, 0, error, sizeof error)
        : srf_stream_open_sprime_tier(model, tier, backend, error, sizeof error);
    if (!s) {
        std::fprintf(stderr, "open failed: %s\n", error);
        return 1;
    }
    const size_t delay = static_cast<size_t>(srf_stream_delay_samples(s));
    std::printf("open %.0f ms, delay %zu samples\n",
                std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count(), delay);

    const int block = 960;   // 20 ms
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
        std::this_thread::sleep_until(start + std::chrono::microseconds(static_cast<long long>(done * 1e6 / 48000 * pace)));
    }

    // drop the leading delay so the stems line up with the input
    std::vector<float> stems(frames * 8);
    for (int c = 0; c < 8; ++c)
        std::memcpy(&stems[static_cast<size_t>(c) * frames], &out[static_cast<size_t>(c) * total + delay], frames * sizeof(float));
    std::ofstream file(output, std::ios::binary);
    file.write(reinterpret_cast<const char*>(stems.data()), static_cast<std::streamsize>(stems.size() * sizeof(float)));
    file.close();
    if (!file) {
        std::fprintf(stderr, "cannot write %s\n", output);
        srf_stream_close(s);
        return 1;
    }

    // The share of the audio's duration that the engine spent in steps: how busy it keeps the GPU.
    const double busy = srf_stream_step_ms_total(s) / (1000.0 * frames / 48000);
    std::printf("steps %lld, starved samples %lld, step p95 %.2f ms, busy %.0f%%\n", srf_stream_steps(s),
                srf_stream_starved(s), srf_stream_step_ms_p95(s), 100 * busy);
    char info[768]{};
    if (srf_stream_vulkan_info(s, info, sizeof info)) std::printf("%s\n", info);
    std::printf("peak model-owned GPU bytes %llu\n", srf_stream_peak_model_bytes(s));
    srf_step_profile p{};
    if (srf_stream_p95_profile(s, &p))
        std::printf("P95 step %.2f ms: analysis %.2f, prepare/upload %.2f, graph %.2f, readback %.2f, masks %.2f, synthesis %.2f, publish %.2f\n",
                    p.total_ms, p.analysis_ms, p.prepare_ms, p.compute_ms, p.readback_ms, p.masks_ms, p.synthesis_ms, p.publish_ms);
    const char* failure = srf_stream_error(s);
    const int status = failure ? 1 : 0;
    if (failure) std::fprintf(stderr, "stream error: %s\n", failure);
    srf_stream_close(s);
    return status;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc == 2 && !std::strcmp(argv[1], "gpu")) return gpu();
    if (argc >= 4 && !std::strcmp(argv[1], "diff")) {
        const bool exact = argc == 5 && !std::strcmp(argv[4], "--exact");
        double min_snr = -std::numeric_limits<double>::infinity();
        double max_peak = std::numeric_limits<double>::infinity();
        if (argc == 7 && !std::strcmp(argv[4], "--limits")) {
            char *snr_end, *peak_end;
            min_snr = std::strtod(argv[5], &snr_end);
            max_peak = std::strtod(argv[6], &peak_end);
            if (snr_end == argv[5] || *snr_end || peak_end == argv[6] || *peak_end ||
                !std::isfinite(min_snr) || !std::isfinite(max_peak) || max_peak < 0) return usage();
        } else if (argc != 4 && !exact) return usage();
        return diff(argv[2], argv[3], exact, min_snr, max_peak);
    }
    if (argc >= 6 && argc <= 8 && !std::strcmp(argv[1], "run")) {
        const double pace = argc >= 7 ? std::atof(argv[6]) : 1.0;
        const char* tier_s = argc == 8 ? argv[7] : "2";
        if (!(pace >= 1.0)) return usage();
        return run(argv[2], argv[3], argv[4], argv[5], pace, tier_s);
    }
    return usage();
}
