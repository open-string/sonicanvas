#include "synth_drums.h"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdio>
#include <memory>

int main() {
    constexpr int frames = 256;
    std::array<float, frames> left{}, right{}, openTail{};
    for (double rate : {8000., 44100., 48000., 96000., 384000.}) {
        std::unique_ptr<sm_drums, decltype(&sm_drums_close)> kit(sm_drums_open(rate), sm_drums_close);
        if (!kit) return 1;
        auto block = [&](uint32_t word) {
            sm_drums_render(kit.get(), &word, 1, left.data(), right.data(), frames);
            float peak = 0;
            for (int i = 0; i < frames; ++i) {
                if (!std::isfinite(left[i]) || !std::isfinite(right[i])) return -1.f;
                peak = std::max({peak, std::abs(left[i]), std::abs(right[i])});
            }
            return peak;
        };
        // A drum pad can send a note-off immediately after every strike.
        for (uint32_t note : {36, 38, 39, 42, 46, 45, 47, 50, 49, 51}) {
            block(0xB97800);
            const float soft = block(0x990020 | note << 8);
            block(0xB97800);
            const float loud = block(0x990070 | note << 8);
            if (soft <= 0 || loud < 3 * soft || block(0x890000 | note << 8) <= 0) return 1;
        }
        if (block(0xB97800) != 0 || block(0x992400) != 0 || block(0x990C7F) != 0) return 1;

        // A closed hat must choke an open one on the same channel within 10 ms.
        const int blocks = 1 + static_cast<int>(std::ceil(rate * .010 / frames));
        block(0x992E7F);
        block(0x992A70);
        for (int i = 0; i < blocks; ++i) block(0);
        openTail = left;
        block(0xB97800);
        block(0x992A70);
        for (int i = 0; i < blocks; ++i) block(0);
        if (left != openTail) return 1;

        block(0x992E7F);
        if (block(0xB07800) <= 0 || block(0xB97B00) != 0) return 1;
    }
    std::puts("Synth drum voices, MIDI dynamics, choke and channel reset passed.");
}
