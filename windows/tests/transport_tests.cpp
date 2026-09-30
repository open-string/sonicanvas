// SPDX-License-Identifier: MIT
#include <sonicanvas/cable_transport.hpp>
#include <sonicanvas/cable_clock.hpp>
#include <array>
#include <iostream>
#include <random>
#include <stdexcept>
#include <unordered_map>

using namespace sonicanvas;
static size_t checks = 0;
static void require(bool result, const char* text) {
    ++checks;
    if (!result) throw std::runtime_error(text);
}
static bool equal(StereoFrame a, StereoFrame b) { return a.left == b.left && a.right == b.right; }

int main() {
    try {
        require(cable_frame_at(10000000, 10000000) == 48000, "one second on the shared QPC clock");
        require(cable_frame_at(10000001, 10000000) == 48000, "fractional frame rounds down");
        require(cable_frame_at(2084, 10000000) == 10, "small QPC interval");
        require(cable_frame_at(10000000000000000ULL, 10000000) == 48000000000000ULL,
                "long uptime does not overflow ticks times rate");
        require(cable_frame_at(UINT64_MAX, 1) == UINT64_MAX, "saturate frame overflow");
        require(cable_frame_at(1, 0) == 0 && cable_frame_at(1, UINT64_MAX) == 0, "invalid clock frequency");
        std::array<CableSlot, 8> slots{};
        CableTransport bus(slots.data(), slots.size());
        const StereoFrame input[] = {{100, -101}, {200, -201}, {300, -301}, {400, -401}};
        std::array<StereoFrame, 8> output{};
        auto result = bus.read(0, output.data(), 8);
        require(result.valid_request && result.silence == 8, "empty device must produce silence");
        require(bus.write(10, input, 4), "write initial packet");
        for (int reader = 0; reader < 3; ++reader) {
            result = bus.read(10, output.data(), 4);
            require(result.delivered == 4, "readers must not consume each other's frames");
            for (size_t i = 0; i < 4; ++i) require(equal(output[i], input[i]), "channel/sample integrity");
        }
        result = bus.read(8, output.data(), 8);
        require(result.delivered == 4 && result.silence == 4, "unwritten past and future are silent");
        require(!bus.write(12, input, 4), "reject late/overlapping producer packet");
        require(bus.next_write_frame() == 14, "failed write must not advance timeline");
        require(bus.write(18, input, 4), "forward gap accepted");
        result = bus.read(10, output.data(), 8);
        require(result.silence == 8, "old history and gaps cannot replay after wrap");
        require(bus.write(1000, input, 1), "large timeline jump");
        result = bus.read(18, output.data(), 4);
        require(result.silence == 4, "stale slots must expire after long discontinuity");
        require(!bus.write(UINT64_MAX - 1, input, 4), "reject timestamp overflow");
        require(!bus.write(1001, nullptr, 1), "reject null input");
        require(!bus.read(1000, nullptr, 1).valid_request, "reject null output");
        require(!bus.read(UINT64_MAX, output.data(), 1).valid_request, "reject read overflow");
        require(!bus.read(0, output.data(), 9).valid_request, "reject oversized read");
        bus.reset();
        require(bus.read(1000, output.data(), 1).silence == 1, "reset removes previous generation");
        require(bus.write(0, input, 4), "new stream can start at zero");
        CableTransport disabled(nullptr, 8);
        require(!disabled.write(0, input, 1), "null backing store is disabled");

        // Independent timestamp-map oracle with randomized packets, wraparound,
        // gaps and reads by multiple clients; reproducible seed.
        std::array<CableSlot, 127> random_slots{};
        CableTransport random_bus(random_slots.data(), random_slots.size());
        std::unordered_map<uint64_t, StereoFrame> oracle;
        std::mt19937 rng(0x53434e56);
        uint64_t end = 0;
        for (size_t iteration = 0; iteration < 5000; ++iteration) {
            const size_t count = 1 + rng() % 32;
            const uint64_t first = end + rng() % 9;
            std::array<StereoFrame, 32> samples{};
            for (size_t i = 0; i < count; ++i) {
                const auto value = static_cast<int16_t>(rng() % 30000);
                samples[i] = {value, static_cast<int16_t>(-value)};
                oracle[first + i] = samples[i];
            }
            require(random_bus.write(first, samples.data(), count), "random producer");
            end = first + count;
            for (auto it = oracle.begin(); it != oracle.end();) {
                if (end - it->first > random_slots.size()) it = oracle.erase(it); else ++it;
            }
            for (size_t reader = 0; reader < 3; ++reader) {
                const uint64_t back = rng() % 160;
                const uint64_t read_start = end > back ? end - back : 0;
                std::array<StereoFrame, 32> actual{};
                require(random_bus.read(read_start, actual.data(), actual.size()).valid_request, "random reader");
                for (size_t i = 0; i < actual.size(); ++i) {
                    const auto found = oracle.find(read_start + i);
                    const StereoFrame expected = found == oracle.end() ? StereoFrame{0, 0} : found->second;
                    require(equal(actual[i], expected), "timestamp-map oracle mismatch");
                }
            }
        }
        std::cout << "PASS cable transport: " << checks << " checks\n";
        return 0;
    } catch (const std::exception& error) {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
