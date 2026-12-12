#include "srf_stream.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <memory>

namespace {

constexpr int cue_frames = 104 * 48;
constexpr int fade_frames = 12 * 48;
constexpr int block = 157;
using Cue = std::unique_ptr<srf_connection_cue, decltype(&srf_connection_cue_close)>;
using Trace = std::array<float, 2 * cue_frames>;

bool collect(int delay, Trace& trace) {
    Cue cue(srf_connection_cue_open(delay), srf_connection_cue_close);
    if (!cue) return false;
    std::array<float, 2 * block> out{};
    for (int start = 0; start < delay + cue_frames + 2 * block; start += block) {
        const int status = srf_connection_cue_render(cue.get(), block, 1, out.data());
        if (start + block <= delay) {
            if (status != 0) return false;
            continue;
        }
        if (start >= delay + cue_frames) return status == -1;
        if (status != 1) return false;
        for (int i = 0; i < block; ++i) {
            const int frame = start + i - delay;
            const float gain = out[i], tone = out[block + i];
            if (frame < 0 || frame >= cue_frames) {
                if (gain != 1 || tone != 0) return false;
                continue;
            }
            if (!(gain >= 0 && gain <= 1 && std::abs(tone) < 0.06f)) return false;
            trace[frame] = gain;
            trace[cue_frames + frame] = tone;
        }
    }
    return false;
}

bool check_fixed_effect() {
    Trace reference{}, actual{};
    if (!collect(0, reference)) return false;
    for (int delay : {337 * 48, 417 * 48, 577 * 48 + 7, 1157 * 48}) {
        if (!collect(delay, actual) || actual != reference) return false;
    }
    float first = 0, second = 0;
    for (int frame = 0; frame < cue_frames; ++frame) {
        const auto gain = reference[frame];
        if (frame >= fade_frames && gain != 1) return false;
        if (frame > 0 && gain < reference[frame - 1]) return false;
        const float tone = std::abs(reference[cue_frames + frame]);
        if (frame < 32 * 48) first = std::max(first, tone);
        if (frame >= 50 * 48) second = std::max(second, tone);
    }
    return reference[0] == 0 && reference[cue_frames] == 0 && first > 0.015f && second > 0.009f;
}

} // namespace

int main() {
    Cue muted(srf_connection_cue_open(0), srf_connection_cue_close);
    float out[] = {2.f, 3.f};
    if (!check_fixed_effect() || !muted ||
        srf_connection_cue_render(muted.get(), 1, 0, out) != -1 || out[0] != 2.f || out[1] != 3.f) {
        std::fprintf(stderr, "Connection cue duration, clock, or monitor bypass check failed\n");
        return 1;
    }
    return 0;
}
