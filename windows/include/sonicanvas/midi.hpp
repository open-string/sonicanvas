// SPDX-License-Identifier: MIT
#pragma once
#include <algorithm>
#include <array>
#include <cstddef>
#include <cstdint>
#include <cstring>
namespace sonicanvas {
struct MidiEvent {
  uint32_t frame = 0;
  uint8_t status = 0, data1 = 0, data2 = 0;
  uint32_t sysex_offset = 0, sysex_size = 0;
};
struct MidiBatch {
  std::array<MidiEvent, 512> events{};
  size_t size = 0;
  uint64_t dropped = 0;
  std::array<uint8_t, 65536> sysex{};
  size_t sysex_used = 0;
  void clear() noexcept {
    size = 0;
    sysex_used = 0;
  }
  bool push(MidiEvent event) noexcept {
    if (size == events.size() || event.sysex_size) {
      ++dropped;
      return false;
    }
    events[size++] = event;
    return true;
  }
  bool push_sysex(const uint8_t *bytes, size_t count,
                  uint32_t frame = 0) noexcept {
    if (size == events.size() || !bytes || count == 0 ||
        count > sysex.size() - sysex_used) {
      ++dropped;
      return false;
    }
    std::memcpy(sysex.data() + sysex_used, bytes, count);
    MidiEvent event{frame, 0xf0, 0, 0};
    event.sysex_offset = static_cast<uint32_t>(sysex_used);
    event.sysex_size = static_cast<uint32_t>(count);
    events[size++] = event;
    sysex_used += count;
    return true;
  }
  void append(const MidiBatch &other) noexcept {
    for (size_t i = 0; i < other.size; ++i)
      if (other.events[i].sysex_size)
        push_sysex(other.sysex.data() + other.events[i].sysex_offset,
                   other.events[i].sysex_size, other.events[i].frame);
      else
        push(other.events[i]);
  }
  void sort() noexcept {
    // Stable insertion sort uses no heap. Same-frame note-off / note-on
    // ordering matters when retriggering the same key at a step boundary.
    for (size_t i = 1; i < size; ++i) {
      const auto event = events[i];
      size_t at = i;
      while (at && events[at - 1].frame > event.frame) {
        events[at] = events[at - 1];
        --at;
      }
      events[at] = event;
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
