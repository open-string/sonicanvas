// SPDX-License-Identifier: MIT
#include <iostream>
#include <sonicanvas/clock_bridge.hpp>
#include <stdexcept>
using namespace sonicanvas;
static void require(bool ok, const char *message) {
    if (!ok)
        throw std::runtime_error(message);
}
int main() {
    try {
        for (const double drift : {-750.0, 750.0}) {
            PcmRing ring(2);
            ClockBridge bridge(2);
            std::array<float, 520 * 2> source{}, output{};
            double source_time = 0;
            uint64_t sample = 0;
            size_t minimum = 4800, maximum = 0;
            double energy = 0;
            size_t measured = 0;
            // Two minutes of independent clocks. The producer also has a
            // deterministic +/- 17-frame packet jitter, with no net drift.
            for (size_t tick = 0; tick < 12000; ++tick) {
                source_time += 480 * (1 + drift / 1000000);
                const auto due = static_cast<uint64_t>(source_time) + (tick % 2 == 0 ? 17 : 0);
                const auto count = static_cast<size_t>(due - sample);
                for (size_t f = 0; f < count; ++f) {
                    const auto tone = static_cast<float>(
                        .5 * std::sin(2 * std::numbers::pi * 997 * static_cast<double>(sample + f) / 48000));
                    source[f * 2] = tone;
                    source[f * 2 + 1] = -tone;
                }
                sample = due;
                require(ring.push(source.data(), count), "drift bridge overflowed");
                const auto got = bridge.read(ring, output.data(), 480);
                if (tick > 100)
                    require(got == 480, "drift bridge underrun after prefill");
                if (tick > 9000) {
                    minimum = std::min(minimum, ring.available());
                    maximum = std::max(maximum, ring.available());
                    for (size_t f = 0; f < 480; ++f) {
                        require(std::abs(output[f * 2] + output[f * 2 + 1]) < .00001f,
                                "clock bridge channel corruption");
                        energy += output[f * 2] * output[f * 2];
                        ++measured;
                    }
                }
            }
            require(minimum > 700 && maximum < 2000, "clock correction did not stabilize occupancy");
            require(std::abs(bridge.ppm() - drift) < 100, "estimated clock drift did not converge");
            require(std::abs(std::sqrt(energy / static_cast<double>(measured)) - .353553) < .002,
                    "resampler changed tone amplitude");
            require(bridge.recoveries() == 0, "clock drift caused recovery");
            // Starvation must insert silence and recover once data resumes.
            for (int i = 0; i < 20; ++i)
                bridge.read(ring, output.data(), 480);
            require(bridge.recoveries() == 1, "dropout should enter one recovery cycle");
            for (float x : output)
                require(x == 0, "starvation leaked stale audio");
            for (int i = 0; i < 6; ++i) {
                require(ring.push(nullptr, 480), "recovery input overflow");
                bridge.read(ring, output.data(), 480);
            }
            require(bridge.read(ring, output.data(), 480) == 480, "bridge did not resume after dropout");
            std::cout << "PASS independent clock " << drift << " ppm, queue " << minimum << ".." << maximum
                      << " frames\n";
        }
    } catch (const std::exception &failure) {
        std::cerr << failure.what() << '\n';
        return 1;
    }
}
