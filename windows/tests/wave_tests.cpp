// SPDX-License-Identifier: MIT
#include <sonicanvas/wave_writer.hpp>
#include <sonicanvas/cable_transport.hpp>
#include <array>
#include <chrono>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <vector>

using namespace sonicanvas;
static void require(bool value, const char* message) { if (!value) throw std::runtime_error(message); }
static uint32_t u32(const std::vector<unsigned char>& data, size_t p) {
    return uint32_t(data.at(p)) | (uint32_t(data.at(p+1)) << 8) |
        (uint32_t(data.at(p+2)) << 16) | (uint32_t(data.at(p+3)) << 24);
}
static std::vector<unsigned char> load(const std::filesystem::path& p) {
    std::ifstream f(p, std::ios::binary);
    return {std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>()};
}
int main() {
    const auto dir = std::filesystem::temp_directory_path() /
        ("sonicanvas-wave-test-" + std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
    try {
        require(std::filesystem::create_directory(dir), "create isolated test directory");
        const auto path = dir / std::filesystem::path(u8"声音 test.wav");
        const StereoFrame samples[] = {{0x1234, -1}, {-32768, 32767}};
        {
            WaveWriter wave(path);
            wave.write(samples, 2);
            wave.write(nullptr, 3);
            wave.checkpoint();
            auto data = load(path);
            require(data.size() == 64 && u32(data, 4) == 56 && u32(data, 40) == 20, "checkpoint sizes");
            require(u32(data, 24) == 48000 && data.at(22) == 2 && data.at(34) == 16, "PCM format");
            require(data.at(44) == 0x34 && data.at(45) == 0x12 && data.at(46) == 0xff, "little endian samples");
            for (size_t i = 52; i < 64; ++i) require(data.at(i) == 0, "silent packet must be zero");
            wave.write(samples, 2);
            require(wave.frames() == 7, "frame count");
            bool limit = false;
            try { wave.write(samples, UINT32_MAX); } catch (const std::exception&) { limit = true; }
            require(limit && wave.frames() == 7, "reject RIFF overflow before touching input");
            // Destructor recovers header if caller leaves before explicit finish.
        }
        const auto complete = load(path);
        require(complete.size() == 72 && u32(complete, 40) == 28, "destructor finalization");
        bool refused = false;
        try { WaveWriter existing(path); } catch (const std::exception&) { refused = true; }
        require(refused && load(path) == complete, "existing recording must never be overwritten");
        {
            WaveWriter empty(dir / "empty.wav");
            empty.finish();
            empty.finish();
            bool closed = false;
            try { empty.write(samples, 1); } catch (const std::exception&) { closed = true; }
            require(closed, "reject writes after close");
        }
        require(load(dir / "empty.wav").size() == 44, "empty WAV is valid");
        std::filesystem::remove_all(dir);
        std::cout << "PASS WAV: headers, PCM, silence, checkpoint, salvage, Unicode, no overwrite, size limit\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "FAIL: " << e.what() << " (artifacts: " << dir << ")\n";
        return 1;
    }
}
