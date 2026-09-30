// SPDX-License-Identifier: MIT
#include <sonicanvas/async_recorder.hpp>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <vector>

namespace sonicanvas {
AsyncRecorder::AsyncRecorder(const std::filesystem::path& file,size_t channels,size_t capacity,uint64_t segment_frames)
    :channels_(channels),queue_(channels,capacity),file_(file),
     segment_frames_(std::min(segment_frames ? segment_frames : UINT64_MAX,(uint64_t{UINT32_MAX}-36)/(channels*2))),
     writer_(std::make_unique<WaveWriter>(file,static_cast<uint16_t>(channels))),files_{file},worker_([this]{run();}) {}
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
std::vector<std::filesystem::path> AsyncRecorder::files() const {
    std::lock_guard lock(error_lock_);return files_;
}
void AsyncRecorder::run() noexcept {
    uint64_t completed=0;
    size_t part=1;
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
            size_t offset=0;
            while(offset<count) {
                if(writer_->frames()==segment_frames_) {
                    completed+=writer_->frames();writer_->finish();
                    auto next=file_.parent_path()/(file_.stem().native()+std::filesystem::path(".part-"+std::to_string(++part)).native()+file_.extension().native());
                    writer_=std::make_unique<WaveWriter>(next,static_cast<uint16_t>(channels_));
                    {std::lock_guard lock(error_lock_);files_.push_back(next);}
                    checkpoint=0;
                }
                const auto chunk=static_cast<size_t>(std::min<uint64_t>(count-offset,segment_frames_-writer_->frames()));
                writer_->write(pcm.data()+offset*channels_,chunk);offset+=chunk;frames_.store(completed+writer_->frames());
                if(writer_->frames()-checkpoint>=48000) {writer_->checkpoint();checkpoint=writer_->frames();}
            }
        }
        writer_->finish();
    } catch(const std::exception& e) {
        { std::lock_guard lock(error_lock_);error_=e.what(); }
        failed_.store(true);
        // WaveWriter's destructor also attempts to salvage the valid prefix.
        try { writer_->finish(); } catch(...) {}
    }
}
} // namespace sonicanvas
