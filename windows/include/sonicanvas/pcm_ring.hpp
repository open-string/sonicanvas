// SPDX-License-Identifier: MIT
#pragma once
#include <algorithm>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <stdexcept>
#include <vector>

#ifdef _MSC_VER
#pragma warning(push)
// The queue deliberately puts producer/consumer indices on separate cache lines.
#pragma warning(disable:4324)
#endif
namespace sonicanvas {
// One producer / one consumer, interleaved float frames. Allocate before audio
// starts. Overflow is explicit; an old unread frame is never overwritten.
class PcmRing final {
public:
    PcmRing(size_t channels,size_t capacity=4800):channels_(channels),capacity_(capacity),data_(checked(channels,capacity)) {}
    bool push(const float* input,size_t frames) noexcept {
        const uint64_t head=head_.load(std::memory_order_relaxed);
        if(frames>capacity_ || frames>capacity_-(head-tail_.load(std::memory_order_acquire)))return false;
        for(size_t f=0;f<frames;++f)for(size_t c=0;c<channels_;++c)data_[((head+f)%capacity_)*channels_+c]=input ? input[f*channels_+c] : 0;
        head_.store(head+frames,std::memory_order_release);return true;
    }
    size_t pop(float* output,size_t frames,bool pad=true) noexcept {
        const uint64_t tail=tail_.load(std::memory_order_relaxed);
        const auto count=std::min<uint64_t>(frames,head_.load(std::memory_order_acquire)-tail);
        for(size_t f=0;f<count;++f)for(size_t c=0;c<channels_;++c)output[f*channels_+c]=data_[((tail+f)%capacity_)*channels_+c];
        if(pad)std::fill(output+count*channels_,output+frames*channels_,0.0f);
        tail_.store(tail+count,std::memory_order_release);return static_cast<size_t>(count);
    }
    size_t available() const noexcept { const auto tail=tail_.load(std::memory_order_acquire); return static_cast<size_t>(head_.load(std::memory_order_acquire)-tail); }
    // Consumer only: call available() first and stay inside that snapshot. The
    // producer cannot overwrite these samples until discard() publishes tail.
    float sample(size_t frame,size_t channel) const noexcept {
        return data_[((tail_.load(std::memory_order_relaxed)+frame)%capacity_)*channels_+channel];
    }
    void discard(size_t frames) noexcept { tail_.fetch_add(frames,std::memory_order_release); }
private:
    static size_t checked(size_t channels,size_t capacity) {
        if(channels<1 || channels>64 || capacity<1 || capacity>48000*4)throw std::invalid_argument("invalid PCM ring dimensions");
        return channels*capacity;
    }
    size_t channels_,capacity_;
    std::vector<float> data_;
    alignas(64) std::atomic<uint64_t> head_{0};
    alignas(64) std::atomic<uint64_t> tail_{0};
};
} // namespace sonicanvas

#ifdef _MSC_VER
#pragma warning(pop)
#endif
