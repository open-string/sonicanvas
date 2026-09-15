// SPDX-License-Identifier: MIT
#pragma once
#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
namespace sonicanvas {
struct MidiEvent {
    uint32_t frame = 0;
    uint8_t status = 0, data1 = 0, data2 = 0;
};
struct MidiBatch {
    std::array<MidiEvent, 512> events{};
    size_t size = 0;
    uint64_t dropped = 0;
    void clear() noexcept {
        size = 0;
    }
    bool push(MidiEvent event) noexcept {
        if (size == events.size()) {
            ++dropped;
            return false;
        }
        events[size++] = event;
        return true;
    }
    void append(const MidiBatch &other) noexcept {
        for (size_t i = 0; i < other.size; ++i)
            push(other.events[i]);
    }
    void sort() noexcept {
        // Stable insertion sort uses no heap. Same-frame note-off / note-on
        // ordering matters when retriggering the same key at a step boundary.
        for(size_t i=1;i<size;++i) {
            const auto event=events[i];size_t at=i;
            while(at && events[at-1].frame>event.frame) {events[at]=events[at-1];--at;}
            events[at]=event;
        }
    }
    void panic() noexcept {
        clear();
        for (uint8_t channel = 0; channel < 16; ++channel) {
            push({0, static_cast<uint8_t>(0xb0 | channel), 64, 0});
            push({0, static_cast<uint8_t>(0xb0 | channel), 123, 0});
            push({0, static_cast<uint8_t>(0xb0 | channel), 120, 0});
        }
    }
};
} // namespace sonicanvas
