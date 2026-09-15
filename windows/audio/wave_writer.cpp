// SPDX-License-Identifier: MIT
#include <sonicanvas/wave_writer.hpp>
#include <array>
#include <cerrno>
#include <cstring>
#include <limits>
#include <stdexcept>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#include <share.h>
#include <sys/stat.h>
#else
#include <fcntl.h>
#include <unistd.h>
#endif

namespace sonicanvas {
namespace {
[[noreturn]] void io_error(const char* operation) {
#ifdef _WIN32
    char detail[256]{};
    if (strerror_s(detail, sizeof(detail), errno) != 0)
        throw std::runtime_error(std::string(operation) + ": I/O error");
    throw std::runtime_error(std::string(operation) + ": " + detail);
#else
    throw std::runtime_error(std::string(operation) + ": " + std::strerror(errno));
#endif
}
void put16(unsigned char* p, uint16_t v) { p[0] = static_cast<unsigned char>(v); p[1] = static_cast<unsigned char>(v >> 8); }
void put32(unsigned char* p, uint32_t v) {
    for (unsigned i = 0; i < 4; ++i) p[i] = static_cast<unsigned char>(v >> (i * 8));
}
std::FILE* create_exclusive(const std::filesystem::path& path) {
#ifdef _WIN32
    int fd = -1;
    const auto status = _wsopen_s(&fd, path.c_str(), _O_CREAT | _O_EXCL | _O_RDWR | _O_BINARY,
        _SH_DENYWR, _S_IREAD | _S_IWRITE);
    if (status != 0) { errno = status; io_error("create WAV"); }
    auto* file = _fdopen(fd, "w+b");
    if (!file) { _close(fd); io_error("open WAV stream"); }
#else
    const int fd = ::open(path.c_str(), O_CREAT | O_EXCL | O_RDWR, 0600);
    if (fd < 0) io_error("create WAV");
    auto* file = fdopen(fd, "w+b");
    if (!file) { ::close(fd); io_error("open WAV stream"); }
#endif
    return file;
}
} // namespace

WaveWriter::WaveWriter(const std::filesystem::path& path) : file_(create_exclusive(path)) {
    std::array<unsigned char, 44> header{};
    std::memcpy(header.data(), "RIFF", 4);
    put32(header.data() + 4, 36);
    std::memcpy(header.data() + 8, "WAVEfmt ", 8);
    put32(header.data() + 16, 16);
    put16(header.data() + 20, 1);
    put16(header.data() + 22, 2);
    put32(header.data() + 24, 48000);
    put32(header.data() + 28, 192000);
    put16(header.data() + 32, 4);
    put16(header.data() + 34, 16);
    std::memcpy(header.data() + 36, "data", 4);
    if (std::fwrite(header.data(), 1, header.size(), file_.get()) != header.size()) io_error("write WAV header");
    if (std::fflush(file_.get()) != 0) io_error("flush WAV header");
}

WaveWriter::~WaveWriter() { try { finish(); } catch (...) { /* explicit finish reports errors */ } }

void WaveWriter::write(const void* pcm, size_t frames) {
    if (!file_) throw std::runtime_error("WAV is closed");
    constexpr uint64_t max_data = (std::numeric_limits<uint32_t>::max() - uint64_t{36}) & ~uint64_t{3};
    if (frames > (max_data - bytes_) / 4) throw std::runtime_error("RIFF size limit: stop or segment the recording");
    const auto* input = static_cast<const unsigned char*>(pcm);
    const std::array<unsigned char, 1920> zeros{};
    size_t remaining = frames * 4;
    while (remaining != 0) {
        const size_t count = remaining < zeros.size() ? remaining : zeros.size();
        const size_t written = std::fwrite(input ? input : zeros.data(), 1, count, file_.get());
        bytes_ += written;
        if (written != count) io_error("write WAV samples");
        if (input) input += count;
        remaining -= count;
    }
}

void WaveWriter::checkpoint() {
    if (!file_) return;
    unsigned char value[4];
    const auto aligned_bytes = static_cast<uint32_t>(bytes_ & ~uint64_t{3});
    put32(value, aligned_bytes + 36);
    if (std::fseek(file_.get(), 4, SEEK_SET) != 0 || std::fwrite(value, 1, 4, file_.get()) != 4) io_error("update RIFF size");
    put32(value, aligned_bytes);
    if (std::fseek(file_.get(), 40, SEEK_SET) != 0 || std::fwrite(value, 1, 4, file_.get()) != 4) io_error("update WAV data size");
    if (std::fseek(file_.get(), 0, SEEK_END) != 0 || std::fflush(file_.get()) != 0) io_error("flush WAV checkpoint");
}

void WaveWriter::finish() {
    if (!file_) return;
    checkpoint();
    auto* raw = file_.release();
    if (std::fclose(raw) != 0) io_error("close WAV");
}
} // namespace sonicanvas
