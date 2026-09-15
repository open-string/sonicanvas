// SPDX-License-Identifier: MIT
#pragma once
#include "cable_transport.hpp"

namespace sonicanvas {
// QPC conversion without floating point or multiplying the full uptime.
// The kernel uses one epoch/frequency for both halves of each cable instance.
inline uint64_t cable_frame_at(uint64_t ticks, uint64_t frequency) noexcept {
    if (frequency == 0 || frequency > cable_uint64_max / cable_sample_rate) return 0;
    const auto seconds = ticks / frequency;
    if (seconds > cable_uint64_max / cable_sample_rate) return cable_uint64_max;
    const auto fraction = ((ticks % frequency) * cable_sample_rate) / frequency;
    const auto whole = seconds * cable_sample_rate;
    return whole > cable_uint64_max - fraction ? cable_uint64_max : whole + fraction;
}
inline constexpr uint32_t cable_capture_delay_frames = 1440; // 30 ms scheduling margin.
} // namespace sonicanvas
