#pragma once

#include <algorithm>
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

namespace srf {

// One producer and one consumer. The cursors protect the floats from reuse while
// being read. Frame numbers keep gaps and late blocks on the original timeline.
template <size_t Channels>
class AudioFIFO {
    static_assert(std::atomic<size_t>::is_always_lock_free);

public:
    void allocate(size_t capacity) {
        frames_.resize(capacity);
        for (auto& plane : planes_) plane.resize(capacity);
    }

    // Returns how many frames fit. The producer owns the timeline even when full.
    size_t push(const std::array<const float*, Channels>& source, size_t count, int64_t first_frame) noexcept {
        size_t tail = write_.load(std::memory_order_relaxed);
        const size_t head = read_.load(std::memory_order_acquire);
        const size_t capacity = frames_.size();
        const size_t take = std::min(count, capacity - (tail - head));
        for (size_t copied = 0; copied < take;) {
            const size_t offset = tail % capacity;
            const size_t span = std::min(take - copied, capacity - offset);
            for (size_t channel = 0; channel < Channels; ++channel) {
                float* dest = planes_[channel].data() + offset;
                if (source[channel]) std::memcpy(dest, source[channel] + copied, span * sizeof(float));
                else std::fill_n(dest, span, 0.f);
            }
            for (size_t i = 0; i < span; ++i) frames_[offset + i] = first_frame + int64_t(copied + i);
            tail += span;
            copied += span;
        }
        if (take > 0) write_.store(tail, std::memory_order_release);
        return take;
    }

    // Read exactly this range, zero-fill holes, and discard samples that missed their deadline.
    size_t pull(const std::array<float*, Channels>& destination, size_t count, int64_t first_frame) noexcept {
        const size_t tail = write_.load(std::memory_order_acquire);
        const size_t initial_head = read_.load(std::memory_order_relaxed);
        const size_t capacity = frames_.size();
        size_t head = initial_head;
        size_t copied = 0;
        for (size_t done = 0; done < count;) {
            const int64_t frame = first_frame + int64_t(done);
            while (head < tail && frames_[head % capacity] < frame) ++head;
            const size_t offset = head % capacity;
            if (head == tail || frames_[offset] > frame) {
                const size_t gap = head == tail ? count - done
                    : size_t(std::min<int64_t>(int64_t(count - done), frames_[offset] - frame));
                for (float* dest : destination) std::fill_n(dest + done, gap, 0.f);
                done += gap;
                continue;
            }

            const size_t limit = std::min({tail - head, count - done, capacity - offset});
            size_t span = 1;
            while (span < limit && frames_[offset + span] == frame + int64_t(span)) ++span;
            for (size_t channel = 0; channel < Channels; ++channel) {
                std::memcpy(destination[channel] + done, planes_[channel].data() + offset, span * sizeof(float));
            }
            head += span;
            done += span;
            copied += span;
        }
        if (head != initial_head) read_.store(head, std::memory_order_release);
        return copied;
    }

    // Both ends must be stopped before resetting the cursors.
    void clear() noexcept {
        read_.store(0, std::memory_order_relaxed);
        write_.store(0, std::memory_order_relaxed);
    }

private:
    std::array<std::vector<float>, Channels> planes_;
    std::vector<int64_t> frames_;
    alignas(64) std::atomic<size_t> read_{0};
    alignas(64) std::atomic<size_t> write_{0};
};

}  // namespace srf
