// Benchmark SCNet on planar stereo input at 44.1 kHz, bypassing the resampler.
#include "../src/scnet/scnet_stream.h"

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <cstring>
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
    if (argc != 4 && !(argc == 5 && std::strcmp(argv[4], "--model") == 0)) {
        fprintf(stderr, "usage: scnet_model_bench <model.gguf> <in-44k.f32> <out.f32> [--model]\n");
        return 2;
    }
    const auto input = read_f32(argv[2]);
    if (input.empty() || input.size() % 2) { fprintf(stderr, "read %s failed\n", argv[2]); return 1; }
    const size_t samples = input.size() / 2;
    std::vector<std::vector<float>> chans(8);

    const auto t0 = std::chrono::steady_clock::now();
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

    FILE* f = fopen(argv[3], "wb");
    if (!f) return 1;
    bool ok = true;
    for (const auto& chan : chans)
        ok = ok && fwrite(chan.data(), sizeof(float), chan.size(), f) == chan.size();
    return fclose(f) == 0 && ok ? 0 : 1;
}
