// SPDX-License-Identifier: MIT
#pragma once
#include <array>
#include <cmath>
#include <numbers>
#include <sonicanvas/pcm_ring.hpp>

namespace sonicanvas {
// Each independent audio clock gets its own bridge. Only the consumer calls
// read(). Occupancy feedback changes the conversion ratio gradually, without
// periodically duplicating/dropping a whole block. All storage is preallocated.
class ClockBridge final {
  public:
    static constexpr size_t taps = 32, phases = 1024, target = 1440;
    explicit ClockBridge(size_t channels) : channels_(channels) {
        if (channels < 1 || channels > 64)
            throw std::invalid_argument("invalid clock bridge channels");
        for (size_t p = 0; p <= phases; ++p) {
            double total = 0;
            for (size_t t = 0; t < taps; ++t) {
                const double x = static_cast<double>(t) - 15 - static_cast<double>(p) / phases;
                const double sinc =
                    std::abs(x) < 1e-12 ? 1 : std::sin(std::numbers::pi * x) / (std::numbers::pi * x);
                const double window = std::abs(x) >= 16 ? 0 : .5 + .5 * std::cos(std::numbers::pi * x / 16);
                coefficients_[p][t] = static_cast<float>(sinc * window);
                total += sinc * window;
            }
            for (float &value : coefficients_[p])
                value = static_cast<float>(value / total);
        }
    }
    size_t read(PcmRing &ring, float *output, size_t frames) noexcept {
        std::fill_n(output, frames * channels_, 0.0f);
        const size_t available = ring.available();
        if (prefill_) {
            if (available < target + frames + 32)
                return 0;
            phase_ = 16;
            prefill_ = false;
            filtered_ = 0;
        }
        const double seconds = static_cast<double>(frames) / 48000;
        // Mid-block occupancy makes the controller insensitive to host period.
        const double error = static_cast<double>(available) - static_cast<double>(frames) * .5 - target;
        filtered_ += (error - filtered_) * std::min(1.0, seconds / .5);
        integral_ = std::clamp(integral_ + filtered_ * seconds * .0000003, -.0015, .0015);
        const double desired = std::clamp(filtered_ * .000004 + integral_, -.002, .002);
        correction_ += std::clamp(desired - correction_, -seconds * .0003, seconds * .0003);
        const double ratio = 1 + correction_;
        size_t produced = 0;
        for (; produced < frames; ++produced) {
            const auto center = static_cast<size_t>(phase_);
            if (center + 16 >= available)
                break;
            const size_t fraction = static_cast<size_t>((phase_ - static_cast<double>(center)) * phases);
            const auto &kernel = coefficients_[fraction];
            for (size_t c = 0; c < channels_; ++c) {
                float sum = 0;
                for (size_t t = 0; t < taps; ++t)
                    sum += ring.sample(center + t - 15, c) * kernel[t];
                output[produced * channels_ + c] = sum;
            }
            phase_ += ratio;
        }
        const size_t consumed = std::min(available, static_cast<size_t>(phase_) - 16);
        ring.discard(consumed);
        phase_ -= static_cast<double>(consumed);
        if (produced < frames) {
            prefill_ = true;
            integral_ = 0;
            correction_ = 0;
            ++recoveries_;
        }
        return produced;
    }
    double ppm() const noexcept {
        return correction_ * 1000000;
    }
    uint64_t recoveries() const noexcept {
        return recoveries_;
    }

  private:
    size_t channels_;
    std::array<std::array<float, taps>, phases + 1> coefficients_{};
    double phase_ = 16, filtered_ = 0, integral_ = 0, correction_ = 0;
    bool prefill_ = true;
    uint64_t recoveries_ = 0;
};
} // namespace sonicanvas
