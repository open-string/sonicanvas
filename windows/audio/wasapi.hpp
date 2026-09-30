// SPDX-License-Identifier: MIT
#pragma once
#include <atomic>
#include <cstdint>
#include <filesystem>
#include <string>
#include <nlohmann/json.hpp>

namespace sonicanvas::win {
enum class CaptureKind { process, input, output_loopback };
struct CaptureOptions {
    CaptureKind kind = CaptureKind::process;
    uint32_t pid = 0;
    bool exclude_tree = false;
    std::wstring endpoint;
    uint32_t seconds = 10;
    std::filesystem::path file;
};
struct CaptureResult {
    uint64_t frames = 0;
    uint64_t packets = 0;
    uint64_t silent_frames = 0;
    uint64_t discontinuities = 0;
    uint64_t timestamp_errors = 0;
};
std::string json_string(const std::wstring& value);
std::string list_endpoints();
nlohmann::json probe_process_loopback();
CaptureResult capture(const CaptureOptions& options, const std::atomic_bool& cancelled);
void tone(const std::wstring& endpoint, uint32_t seconds, double frequency, double gain,
          const std::atomic_bool& cancelled);
} // namespace sonicanvas::win
