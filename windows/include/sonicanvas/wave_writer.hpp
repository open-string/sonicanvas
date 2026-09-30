// SPDX-License-Identifier: MIT
#pragma once
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <filesystem>
#include <memory>

namespace sonicanvas {
// PCM16, 1..64 channels, 48 kHz. Creates exclusively: never truncates an existing file.
// Call from a writer thread, not the capture callback or a driver DPC.
class WaveWriter final {
public:
    explicit WaveWriter(const std::filesystem::path& path, uint16_t channels = 2);
    ~WaveWriter();
    WaveWriter(const WaveWriter&) = delete;
    WaveWriter& operator=(const WaveWriter&) = delete;
    void write(const void* pcm, size_t frames); // nullptr writes silence
    void checkpoint();
    void finish();
    uint64_t frames() const noexcept { return bytes_ / block_align_; }
private:
    struct Close { void operator()(std::FILE* f) const noexcept { if (f) std::fclose(f); } };
    std::unique_ptr<std::FILE, Close> file_;
    uint64_t bytes_ = 0;
    uint16_t block_align_ = 4;
};
} // namespace sonicanvas
