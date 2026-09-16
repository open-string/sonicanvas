// SPDX-License-Identifier: MIT
#pragma once
#include <sonicanvas/cable_transport.hpp>
namespace sonicanvas {
inline constexpr uint32_t cable_max_channels = 64;
inline bool valid_cable_channels(uint32_t channels) noexcept {
    return channels >= 1 && channels <= 64;
}
// Fixed nonpaged storage, variable interleaved frame width. Each reader has an
// independent absolute clock cursor; no reader consumes another reader's data.
class MultichannelCable final {
  public:
    explicit MultichannelCable(uint32_t channels) : channels_(channels) {
        reset();
    }
    void reset() noexcept {
        for (size_t i = 0; i < cable_capacity_frames; ++i)
            valid_[i] = false;
        next_ = 0;
        written_ = false;
    }
    bool write(uint64_t first, const int16_t *data, size_t frames) noexcept {
        if (!range(first, frames) || !data || (written_ && first < next_))
            return false;
        for (size_t f = 0; f < frames; ++f) {
            const auto slot = (first + f) % cable_capacity_frames;
            tags_[slot] = first + f;
            valid_[slot] = true;
            for (size_t c = 0; c < channels_; ++c)
                pcm_[slot * channels_ + c] = data[f * channels_ + c];
        }
        next_ = first + frames;
        written_ = true;
        return true;
    }
    CableReadResult read(uint64_t first, int16_t *data, size_t frames) const noexcept {
        if (!range(first, frames) || !data)
            return {0, 0, false};
        size_t delivered = 0;
        for (size_t f = 0; f < frames; ++f) {
            const auto at = first + f, slot = at % cable_capacity_frames;
            const bool present = written_ && at < next_ && next_ - at <= cable_capacity_frames &&
                                 valid_[slot] && tags_[slot] == at;
            if (present)
                ++delivered;
            for (size_t c = 0; c < channels_; ++c)
                data[f * channels_ + c] = present ? pcm_[slot * channels_ + c] : 0;
        }
        return {delivered, frames - delivered, true};
    }

  private:
    bool range(uint64_t first, size_t frames) const noexcept {
        return valid_cable_channels(channels_) && frames <= cable_capacity_frames &&
               static_cast<uint64_t>(frames) <= cable_uint64_max - first;
    }
    uint32_t channels_;
    uint64_t next_ = 0;
    bool written_ = false;
    uint64_t tags_[cable_capacity_frames];
    bool valid_[cable_capacity_frames];
    int16_t pcm_[cable_capacity_frames * cable_max_channels];
};
} // namespace sonicanvas
