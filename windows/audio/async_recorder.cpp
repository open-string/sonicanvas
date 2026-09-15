// SPDX-License-Identifier: MIT
#include <sonicanvas/async_recorder.hpp>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <vector>

namespace sonicanvas {
AsyncRecorder::AsyncRecorder(const std::filesystem::path& file,size_t channels,size_t capacity)
    :channels_(channels),queue_(channels,capacity),writer_(file,static_cast<uint16_t>(channels)),worker_([this]{run();}) {}
AsyncRecorder::~AsyncRecorder() { finish(); }
void AsyncRecorder::push(const float* samples,size_t count) noexcept {
    if(!failed_.load(std::memory_order_relaxed) && !queue_.push(samples,count))failed_.store(true);
}
void AsyncRecorder::finish() {
    stopping_.store(true);
    if(worker_.joinable())worker_.join();
}
std::string AsyncRecorder::error() const {
    std::lock_guard lock(error_lock_);
    return error_.empty() && failed() ? "recording queue overflow; file contains the valid prefix only" : error_;
}
void AsyncRecorder::run() noexcept {
    try {
        std::vector<float> floats(480*channels_);
        std::vector<int16_t> pcm(480*channels_);
        uint64_t checkpoint=0;
        for(;;) {
            const auto count=queue_.pop(floats.data(),480,false);
            if(count==0) {
                if(stopping_.load() || failed_.load())break;
                std::this_thread::sleep_for(std::chrono::milliseconds(2));continue;
            }
            for(size_t i=0;i<count*channels_;++i) {
                const float value=std::isfinite(floats[i]) ? std::clamp(floats[i],-1.0f,1.0f) : 0;
                pcm[i]=static_cast<int16_t>(std::lround(value*(value<0 ? 32768.0f : 32767.0f)));
            }
            writer_.write(pcm.data(),count);frames_.store(writer_.frames());
            if(writer_.frames()-checkpoint>=48000) { writer_.checkpoint();checkpoint=writer_.frames(); }
        }
        writer_.finish();
    } catch(const std::exception& e) {
        { std::lock_guard lock(error_lock_);error_=e.what(); }
        failed_.store(true);
        // WaveWriter's destructor also attempts to salvage the valid prefix.
        try { writer_.finish(); } catch(...) {}
    }
}
} // namespace sonicanvas
