// SPDX-License-Identifier: MIT
#include <sonicanvas/wave_writer.hpp>
#include <sonicanvas/async_recorder.hpp>
#include <sonicanvas/cable_transport.hpp>
#include <array>
#include <chrono>
#include <cmath>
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
        {
            AsyncRecorder recording(dir/"segmented.wav",2,4800,701);
            std::vector<float> signal(2200*2);
            for(size_t i=0;i<signal.size();++i)signal[i]=static_cast<float>(static_cast<int>(i%401)-200)/256;
            recording.push(signal.data(),2200);recording.finish();
            require(!recording.failed() && recording.frames()==2200,"segmented recording frame count");
            const auto files=recording.files();require(files.size()==4,"segment rollover");
            size_t frame=0;
            for(const auto& segment:files) {
                auto data=load(segment);require(u32(data,4)+8==data.size() && u32(data,40)+44==data.size(),"each segment has final WAV header");
                for(size_t i=44;i<data.size();i+=2) {
                    const auto actual=static_cast<int16_t>(static_cast<uint16_t>(data[i]) | static_cast<uint16_t>(data[i+1]<<8));
                    const auto value=signal[frame++];
                    require(actual==static_cast<int16_t>(std::lround(value*(value<0 ? 32768.0f : 32767.0f))),"no skipped or repeated samples across segments");
                }
            }
            require(frame==signal.size(),"all segment samples preserved");
            WaveWriter collision(dir/"collision.part-2.wav");collision.finish();
            AsyncRecorder refuses(dir/"collision.wav",2,4800,500);refuses.push(signal.data(),1000);refuses.finish();
            require(refuses.failed() && load(dir/"collision.wav").size()==2044 && load(dir/"collision.part-2.wav").size()==44,"segment collision preserves valid prefix and existing file");
        }
        std::filesystem::remove_all(dir);
        std::cout << "PASS WAV: headers, PCM, silence, checkpoint, salvage, Unicode, no overwrite, size limit\n";
        return 0;
    } catch (const std::exception& e) {
        std::cerr << "FAIL: " << e.what() << " (artifacts: " << dir << ")\n";
        return 1;
    }
}
