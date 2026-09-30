// SPDX-License-Identifier: MIT
// Owned PCM transport core. No OS calls, allocation, blocking, exceptions or CRT
// containers. A caller MUST serialize every operation (WDK wrapper: spin lock).
#pragma once
#if defined(_KERNEL_MODE)
#include <ntdef.h>
#else
#include <stddef.h>
#include <stdint.h>
#endif

namespace sonicanvas {
#if defined(_KERNEL_MODE)
using int16_t = SHORT;
using uint16_t = USHORT;
using uint32_t = ULONG;
using uint64_t = ULONGLONG;
#endif
inline constexpr uint64_t cable_uint64_max = static_cast<uint64_t>(-1);
inline constexpr uint32_t cable_sample_rate = 48000;
inline constexpr uint16_t cable_channels = 2;
inline constexpr uint16_t cable_bits = 16;
inline constexpr uint32_t cable_capacity_frames = 4096;
inline constexpr uint32_t cable_max_packet_frames = 480;

struct StereoFrame { int16_t left; int16_t right; };
static_assert(sizeof(StereoFrame) == 4);

// Caller allocates Slot storage outside the audio callback (nonpaged in WDK).
// Absolute tags distinguish unwritten gaps and wrapped/overwritten frames.
struct CableSlot {
    uint64_t frame;
    StereoFrame sample;
    bool valid;
};
struct CableReadResult {
    size_t delivered;
    size_t silence;
    bool valid_request;
};

class CableTransport final {
public:
    CableTransport(CableSlot* slots, size_t capacity) noexcept
        : slots_(slots), capacity_(slots == nullptr ? 0 : capacity) { reset(); }

    // Call with producer stopped and synchronized with every reader. A new
    // render generation never reveals samples left over from the old stream.
    void reset() noexcept {
        for (size_t i = 0; i < capacity_; ++i) slots_[i].valid = false;
        next_write_ = 0;
        has_written_ = false;
    }

    // Single producer, monotonic absolute frame positions. Gaps are permitted
    // and later read as silence; a late packet cannot overwrite newer audio.
    bool write(uint64_t first, const StereoFrame* input, size_t count) noexcept {
        if (!valid_range(first, count) || (count != 0 && input == nullptr)) return false;
        if (count == 0) return true;
        if (has_written_ && first < next_write_) return false;
        for (size_t i = 0; i < count; ++i) {
            const uint64_t frame = first + i;
            CableSlot& slot = slots_[frame % capacity_];
            slot.frame = frame;
            slot.sample = input[i];
            slot.valid = true;
        }
        next_write_ = first + count;
        has_written_ = true;
        return true;
    }

    // Read does not consume or change the transport. Each capture stream owns
    // its position, so OBS and a meeting can read identical frames independently.
    CableReadResult read(uint64_t first, StereoFrame* output, size_t count) const noexcept {
        if (!valid_range(first, count) || (count != 0 && output == nullptr)) return {0, 0, false};
        size_t delivered = 0;
        for (size_t i = 0; i < count; ++i) {
            const uint64_t frame = first + i;
            const CableSlot& slot = slots_[frame % capacity_];
            // A long gap must age out old frames even before their slot wraps.
            const bool in_window = has_written_ && frame < next_write_ &&
                next_write_ - frame <= capacity_;
            if (in_window && slot.valid && slot.frame == frame) {
                output[i] = slot.sample;
                ++delivered;
            } else {
                output[i] = {0, 0};
            }
        }
        return {delivered, count - delivered, true};
    }

    uint64_t next_write_frame() const noexcept { return next_write_; }

private:
    bool valid_range(uint64_t first, size_t count) const noexcept {
        return capacity_ != 0 && count <= capacity_ &&
            static_cast<uint64_t>(count) <= cable_uint64_max - first;
    }
    CableSlot* slots_;
    size_t capacity_;
    uint64_t next_write_ = 0;
    bool has_written_ = false;
};
} // namespace sonicanvas
