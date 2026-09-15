// SPDX-License-Identifier: MIT
#pragma once
#include "win_support.hpp"
#include <sonicanvas/cable_transport.hpp>
#include <sonicanvas/wave_writer.hpp>
#include <array>
#include <atomic>
#include <chrono>
#include <cstring>
#include <exception>
#include <thread>

namespace sonicanvas::win {
// One capture producer and one disk consumer. Both storage and the writer thread
// are created before IAudioClient::Start. A full queue fails explicitly.
class CaptureSink final {
public:
    explicit CaptureSink(const std::filesystem::path& path)
        : wave_(path), ready_(CreateEventW(nullptr, FALSE, FALSE, nullptr)),
          thread_([this] { run(); }) {}
    ~CaptureSink() { stop(); }
    CaptureSink(const CaptureSink&) = delete;
    CaptureSink& operator=(const CaptureSink&) = delete;

    void push(const unsigned char* data, size_t frames) {
        if (failed_.load(std::memory_order_acquire)) throw std::runtime_error("recording writer failed");
        while (frames != 0) {
            const size_t count = (frames < cable_max_packet_frames) ? frames : cable_max_packet_frames;
            const uint64_t head = head_.load(std::memory_order_relaxed);
            if (head - tail_.load(std::memory_order_acquire) >= queue_.size())
                throw std::runtime_error("recording queue overflow; partial WAV preserved");
            Packet& packet = queue_[head % queue_.size()];
            packet.frames = count;
            if (data) std::memcpy(packet.samples.data(), data, count * sizeof(StereoFrame));
            else std::memset(packet.samples.data(), 0, count * sizeof(StereoFrame));
            head_.store(head + 1, std::memory_order_release);
            SetEvent(ready_.get());
            if (data) data += count * sizeof(StereoFrame);
            frames -= count;
        }
    }
    void check_writer() const {
        if (failed_.load(std::memory_order_acquire)) throw std::runtime_error("recording writer failed");
    }
    void finish() {
        stop();
        if (error_) std::rethrow_exception(error_);
        wave_.finish();
    }

private:
    struct Packet { std::array<StereoFrame, cable_max_packet_frames> samples; size_t frames = 0; };
    void stop() noexcept {
        stopping_.store(true, std::memory_order_release);
        SetEvent(ready_.get());
        if (thread_.joinable()) thread_.join();
    }
    void run() noexcept {
        try {
            auto last_checkpoint = std::chrono::steady_clock::now();
            for (;;) {
                const uint64_t tail = tail_.load(std::memory_order_relaxed);
                if (tail == head_.load(std::memory_order_acquire)) {
                    if (stopping_.load(std::memory_order_acquire)) break;
                    if (WaitForSingleObject(ready_.get(), 250) == WAIT_FAILED) check_win(FALSE, "writer wait");
                    continue;
                }
                const Packet& packet = queue_[tail % queue_.size()];
                wave_.write(packet.samples.data(), packet.frames);
                tail_.store(tail + 1, std::memory_order_release);
                const auto now = std::chrono::steady_clock::now();
                if (now - last_checkpoint >= std::chrono::seconds(1)) {
                    wave_.checkpoint();
                    last_checkpoint = now;
                }
            }
        } catch (...) {
            error_ = std::current_exception();
            failed_.store(true, std::memory_order_release);
        }
    }
    WaveWriter wave_;
    Handle ready_;
    std::array<Packet, 128> queue_{};
    std::atomic<uint64_t> head_{0}, tail_{0};
    std::atomic_bool stopping_{false}, failed_{false};
    std::exception_ptr error_;
    std::thread thread_;
};
} // namespace sonicanvas::win
