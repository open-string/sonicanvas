// SPDX-License-Identifier: MIT
#include <iostream>
#include <memory>
#include <sonicanvas/audio_graph.hpp>
#include <sonicanvas/multichannel_cable.hpp>
using namespace sonicanvas;
void require(bool ok, const char *reason) {
    if (!ok)
        throw std::runtime_error(reason);
}
struct Io final : GraphIo {
    MidiBatch sent;
    uint64_t time = 0;
    std::vector<std::pair<uint64_t, MidiEvent>> events;
    void read(const GraphNode &, float *, size_t) noexcept override {}
    void write(const GraphNode &, const float *, size_t, size_t) noexcept override {}
    void midi_write(const GraphNode &, const MidiBatch &batch) noexcept override {
        sent = batch;
        for (size_t i = 0; i < batch.size; ++i)
            events.emplace_back(time + batch.events[i].frame, batch.events[i]);
    }
};
int main() {
    try {
        Json sequence = {
            {"id", "seq"},
            {"kind", "seq"},
            {"channels", 0},
            {"inChannels", 0},
            {"params",
             {{"playing", true}, {"bpm", 120}, {"division", 4}, {"gate", .6}, {"steps", Json::array()}}}};
        for (int i = 0; i < 16; ++i)
            sequence["params"]["steps"].push_back({{"on", i % 2 == 0}, {"note", 60 + i}});
        Json keyboard = {{"id", "keys"}, {"kind", "midi"}, {"channels", 0}, {"ref", {{"virtual", true}}}};
        Json output = {{"id", "out"}, {"kind", "midiout"}, {"channels", 0}};
        Json profile = {
            {"id", "midi"},
            {"nodes", {sequence, keyboard, output}},
            {"edges",
             {{{"midi", true}, {"from", {{"node", "seq"}, {"ch", 0}}}, {"to", {{"node", "out"}, {"ch", 0}}}},
              {{"midi", true},
               {"from", {{"node", "keys"}, {"ch", 0}}},
               {"to", {{"node", "out"}, {"ch", 0}}}}}}};
        auto graph = AudioGraph::compile(profile);
        Io io;
        io.events.reserve(2048);
        for (int i = 0; i < 100; ++i) {
            graph.process(io);
            io.time += 480;
        }
        require(io.events.size() == 8, "sequencer on/off count");
        require(io.events[0].first == 0 && io.events[1].first == 3600 && io.events[2].first == 12000,
                "sample accurate sequencer boundaries/gate");
        auto replacement = AudioGraph::compile(profile);
        replacement.adopt_state(graph);
        replacement.process(io);
        require(io.sent.size == 1 && io.sent.events[0].data1 == 68, "sequence position survives graph edits");
        require(replacement.note("keys", {0, 0x90, 72, 100}), "keyboard enqueue");
        replacement.process(io);
        require(io.sent.size == 1 && io.sent.events[0].data1 == 72, "keyboard reaches MIDI destination");
        const std::array<uint8_t,6> exclusive={0xf0,0x7d,0x01,0x02,0x03,0xf7};
        require(replacement.sysex("keys",exclusive.data(),exclusive.size()),"SysEx enqueue");
        replacement.process(io);
        require(io.sent.size==1 && io.sent.events[0].sysex_size==exclusive.size() && std::equal(exclusive.begin(),exclusive.end(),io.sent.sysex.begin()),"SysEx survives graph routing and fanout arena copy");
        auto large=std::make_unique<MidiBatch>();std::array<uint8_t,65536> full{};full.front()=0xf0;full.back()=0xf7;
        require(large->push_sysex(full.data(),full.size()),"64 KiB SysEx accepted");
        require(!large->push_sysex(exclusive.data(),exclusive.size()) && large->dropped==1,"SysEx arena overflow bounded");
        large->clear();require(large->push_sysex(exclusive.data(),exclusive.size()),"SysEx arena reclaimed each quantum");
        replacement.panic(io);
        require(io.sent.size == 48 && io.sent.events[2].data1 == 120,
                "graph teardown sends sustain-off and panic to all channels");
        profile["nodes"][2]["params"]["muted"]=true;
        auto muted=AudioGraph::compile(profile);muted.note("keys",{0,0x90,60,100});muted.process(io);
        require(io.sent.size==0,"muted MIDI destination must not transmit notes");
        MidiBatch simultaneous;
        for(uint32_t i=0;i<128;++i)simultaneous.push({i%4,static_cast<uint8_t>(i%2 ? 0x90 : 0x80),static_cast<uint8_t>(i),100});
        simultaneous.sort();
        for(size_t i=1;i<simultaneous.size;++i)require(simultaneous.events[i-1].frame<simultaneous.events[i].frame || (simultaneous.events[i-1].frame==simultaneous.events[i].frame && simultaneous.events[i-1].data1<simultaneous.events[i].data1),"equal-offset MIDI event order must remain stable");
        for (uint32_t channels = 1; channels <= 64; ++channels) {
            auto cable = std::make_unique<MultichannelCable>(channels);
            std::vector<int16_t> input(480 * channels), first(input.size()), second(input.size());
            for (size_t i = 0; i < input.size(); ++i)
                input[i] = static_cast<int16_t>(i % 30000);
            require(cable->write(100, input.data(), 480), "multichannel write");
            require(cable->read(100, first.data(), 480).delivered == 480 && first == input,
                    "multichannel channel integrity");
            require(cable->read(100, second.data(), 480).delivered == 480 && second == input,
                    "independent multichannel readers");
            cable->reset();
            require(cable->read(100, first.data(), 480).silence == 480, "generation reset silence");
            for (auto x : first)
                require(x == 0, "stale multichannel sample leaked");
        }
        std::cout << "PASS MIDI sample offsets, gate, graph continuity, keyboard, panic; all 1..64 cable "
                     "channels and independent readers\n";
    } catch (const std::exception &e) {
        std::cerr << e.what() << '\n';
        return 1;
    }
}
