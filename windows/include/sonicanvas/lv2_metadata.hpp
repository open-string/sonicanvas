// SPDX-License-Identifier: MIT
#pragma once
#include <filesystem>
#include <sonicanvas/audio_graph.hpp>
namespace sonicanvas {
struct Lv2Port {
    uint32_t index = 0;
    bool input = false, audio = false, control = false, atom = false, midi = false, latency = false;
    std::string name, symbol;
    float minimum = 0, maximum = 1, value = 0;
    uint32_t flags = 0;
};
struct Lv2Definition {
    std::string uri, name, vendor;
    std::filesystem::path bundle, binary, ui_binary;
    std::string ui_uri;
    std::vector<Lv2Port> ports;
    std::vector<std::string> required;
    size_t inputs = 0, outputs = 0;
    bool notes = false;
    Json metadata() const;
};
std::vector<Lv2Definition> lv2_definitions(const std::filesystem::path &bundle);
} // namespace sonicanvas
