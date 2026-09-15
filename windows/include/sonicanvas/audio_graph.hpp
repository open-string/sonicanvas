// SPDX-License-Identifier: MIT
#pragma once
#include <nlohmann/json.hpp>
#include <array>
#include <cstdint>
#include <string>
#include <vector>
#include <unordered_map>

namespace sonicanvas {
using Json = nlohmann::json;
constexpr size_t graph_quantum = 480;
constexpr double graph_rate = 48000.0;

struct GraphNode {
    enum class Kind { input, application, system, tone, mixer, filter, device, recorder, soundcard, player };
    struct Edge { size_t source; size_t from_channel; size_t to_channel; };
    std::string id, product_kind, block_id;
    Kind kind;
    size_t channels, inputs;
    Json reference;
    std::string file, filter_type;
    bool muted = false, mono = false, on = false, loop = false;
    float gain = 1, previous_gain = -1, amplitude = .85f;
    double frequency = 440, phase = 0;
    std::array<float,5> biquad{1,0,0,0,0};
    std::vector<float> input_gains, previous_input_gains, z1, z2;
    std::vector<float> input, output;
    std::vector<Edge> edges;
    std::array<float,64> input_rms{}, output_rms{};
    bool source() const noexcept;
    bool sink() const noexcept;
};

// Implementations must not allocate/block in the processing methods. Device
// workers, disk queues and format conversion sit outside this portable DSP.
class GraphIo {
public:
    virtual ~GraphIo() = default;
    virtual void read(const GraphNode& node, float* pcm, size_t frames) noexcept = 0;
    virtual void write(const GraphNode& node, const float* pcm, size_t frames, size_t channels) noexcept = 0;
};

class AudioGraph final {
public:
    static AudioGraph compile(const Json& profile);
    // Called on the processing thread at a block boundary, never concurrently
    // with process(). Buffers are already sized; no allocations are needed.
    void adopt_state(const AudioGraph& old) noexcept;
    bool process(GraphIo& io, size_t frames = graph_quantum) noexcept;
    const std::vector<GraphNode>& nodes() const noexcept { return nodes_; }
    Json levels() const; // Control thread only, synchronized with process().
    const std::string& profile_id() const noexcept { return profile_id_; }
private:
    std::string profile_id_;
    std::vector<GraphNode> nodes_;
    std::vector<size_t> order_;
    std::unordered_map<std::string,size_t> index_;
};
} // namespace sonicanvas
