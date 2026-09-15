// SPDX-License-Identifier: MIT
#pragma once
#include <sonicanvas/pcm_ring.hpp>
#include <sonicanvas/wave_writer.hpp>
#include <atomic>
#include <filesystem>
#include <mutex>
#include <string>
#include <thread>

namespace sonicanvas {
// push() has one audio-thread caller; finish() is called after detaching it
// from that thread. Disk I/O and PCM conversion never run in the audio graph.
class AsyncRecorder final {
public:
    AsyncRecorder(const std::filesystem::path& file,size_t channels,size_t capacity=48000);
    ~AsyncRecorder();
    AsyncRecorder(const AsyncRecorder&)=delete;
    AsyncRecorder& operator=(const AsyncRecorder&)=delete;
    void push(const float* samples,size_t frames) noexcept;
    void finish();
    uint64_t frames() const noexcept { return frames_.load(); }
    bool failed() const noexcept { return failed_.load(); }
    std::string error() const;
private:
    void run() noexcept;
    const size_t channels_;
    PcmRing queue_;
    WaveWriter writer_;
    std::atomic_bool stopping_{false},failed_{false};
    std::atomic<uint64_t> frames_{0};
    mutable std::mutex error_lock_;
    std::string error_;
    std::thread worker_;
};
} // namespace sonicanvas
