// SPDX-License-Identifier: MIT
#pragma once
#include "wasapi.hpp"
#include <memory>

namespace sonicanvas::win {
struct StreamStats { uint64_t frames, underruns, overflows, discontinuities; bool running; std::string error; double clock_ppm; size_t buffered_frames; uint64_t clock_recoveries; };
class AudioStream final {
public:
    AudioStream(const CaptureOptions& capture,size_t channels);
    AudioStream(const std::wstring& output,size_t channels);
    ~AudioStream();
    AudioStream(const AudioStream&)=delete;
    AudioStream& operator=(const AudioStream&)=delete;
    void read(float* data,size_t frames) noexcept;
    void write(const float* data,size_t frames) noexcept;
    StreamStats stats() const;
private:
    struct Impl;
    std::unique_ptr<Impl> impl_;
};
} // namespace sonicanvas::win
