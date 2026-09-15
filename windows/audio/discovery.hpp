// SPDX-License-Identifier: MIT
#pragma once
#include <sonicanvas/audio_graph.hpp>
#include <string>
namespace sonicanvas::win {
std::wstring wide(const std::string& value);
std::string utf8(const std::wstring& value);
Json physical_devices();
Json audio_processes();
Json process_identity(uint32_t pid);
uint32_t resolve_process(const Json& reference);
} // namespace sonicanvas::win
