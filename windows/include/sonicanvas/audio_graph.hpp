// SPDX-License-Identifier: MIT
#pragma once
#include <nlohmann/json.hpp>
#include <sonicanvas/midi.hpp>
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
    enum class Kind { input, application, system, tone, mixer, filter, device, recorder, soundcard, player, midi, midiout, seq, plugin, separator };
    struct Edge { size_t source; size_t from_channel; size_t to_channel;std::vector<float> delay;size_t position=0; };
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
    std::vector<size_t> midi_sources;
    MidiBatch notes,pending;
    uint64_t panic_drops=0;
    Json parameters;
    std::string plugin_spec; // Serialized by compile(), outside the audio callback.
    std::array<int,16> steps{}; // -1 is a rest; otherwise a MIDI note number.
    bool playing=false;
    double bpm=120,division=4,gate=.6,until_step=0,until_off=-1;
    int step=-1,active_note=-1;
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
    virtual void midi_read(const GraphNode&,MidiBatch&) noexcept {}
    virtual void midi_write(const GraphNode&,const MidiBatch&) noexcept {}
    virtual void plugin(const GraphNode&,const float*,float*,size_t,const MidiBatch&) noexcept {}
    virtual void separator(const GraphNode&,const float*,float*,size_t) noexcept {}
};

class AudioGraph final {
public:
    static AudioGraph compile(const Json& profile);
    // Called on the processing thread at a block boundary, never concurrently
    // with process(). Buffers are already sized; no allocations are needed.
    void adopt_state(const AudioGraph& old) noexcept;
    bool process(GraphIo& io, size_t frames = graph_quantum) noexcept;
    bool note(const std::string& node,MidiEvent event) noexcept;
    bool sysex(const std::string& node,const uint8_t* bytes,size_t size) noexcept;
    void panic(GraphIo& io) noexcept;
    void compensate(const std::unordered_map<std::string,size_t>& latencies);
    const std::string& midi_signature() const noexcept { return midi_signature_; }
    const std::vector<GraphNode>& nodes() const noexcept { return nodes_; }
    Json levels() const; // Control thread only, synchronized with process().
    const std::string& profile_id() const noexcept { return profile_id_; }
private:
    std::string profile_id_;
    std::string midi_signature_;
    std::vector<GraphNode> nodes_;
    std::vector<size_t> order_;
    std::unordered_map<std::string,size_t> index_;
};
} // namespace sonicanvas
