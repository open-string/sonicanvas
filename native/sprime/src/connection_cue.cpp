#include "srf_stream.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <new>

namespace {

constexpr int frames_per_ms = 48;
constexpr int cue_frames = 104 * frames_per_ms;
constexpr int fade_frames = 12 * frames_per_ms;

float smooth(float phase) { return phase * phase * (3 - 2 * phase); }

float bubble(int frame, int offset, int duration, float frequency) {
    const int age = frame - offset;
    if (age < 0 || age >= duration) return 0;
    const float t = float(age) / 48000;
    const float release = 1 - float(age) / duration;
    const float attack = smooth(std::min(1.f, age / (4.f * frames_per_ms)));
    const float phase = 6.28318530718f * (frequency * t + 780 * t * t);
    return attack * release * release * (std::sin(phase) + 0.06f * std::sin(2 * phase));
}

} // namespace

struct srf_connection_cue {
    explicit srf_connection_cue(int delay) : position(-int64_t(delay)) {
        for (size_t i = 0; i < tone.size(); ++i) {
            tone[i] = 0.031f * bubble(int(i), 0, 50 * frames_per_ms, 540)
                    + 0.025f * bubble(int(i), 32 * frames_per_ms, 72 * frames_per_ms, 810);
        }
    }

    int64_t position;
    std::array<float, cue_frames> tone;
};

srf_connection_cue* srf_connection_cue_open(int delay_samples) {
    return delay_samples >= 0 ? new (std::nothrow) srf_connection_cue(delay_samples) : nullptr;
}

void srf_connection_cue_close(srf_connection_cue* cue) { delete cue; }

int srf_connection_cue_render(srf_connection_cue* cue, int n, int enabled, float* out) {
    if (!cue || !enabled || cue->position >= cue_frames) return -1;
    if (n <= 0) return 0;
    const int64_t first = cue->position;
    cue->position += n;
    if (cue->position <= 0) return 0;
    for (int i = 0; i < n; ++i) {
        const int64_t frame = first + i;
        const float phase = frame >= 0 && frame < fade_frames ? float(frame) / fade_frames : 1.f;
        out[i] = smooth(phase);
        out[n + i] = frame >= 0 && frame < cue_frames ? cue->tone[size_t(frame)] : 0.f;
    }
    return 1;
}
