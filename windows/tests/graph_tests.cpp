// SPDX-License-Identifier: MIT
#include <sonicanvas/audio_graph.hpp>
#include <algorithm>
#include <array>
#include <cmath>
#include <iostream>
#include <stdexcept>

using namespace sonicanvas;
namespace {
void require(bool b,const char* reason) { if(!b)throw std::runtime_error(reason); }
Json node(const char* id,const char* kind,int channels=2,int inputs=0) {
    return {{"id",id},{"kind",kind},{"channels",channels},{"inChannels",inputs},{"params",{{"volume",1},{"muted",false}}}};
}
Json edge(const char* f,const char* t,int fc=0,int tc=0) { return {{"from",{{"node",f},{"ch",fc}}},{"to",{{"node",t},{"ch",tc}}}}; }
struct Io final:GraphIo {
    std::array<float,graph_quantum*64> recorded{},played{};
    std::array<float,74> delay{};size_t delay_position=0;
    void plugin(const GraphNode&,const float* in,float* out,size_t frames,const MidiBatch&) noexcept override {for(size_t f=0;f<frames;++f){for(size_t c=0;c<2;++c){out[f*2+c]=delay[delay_position*2+c];delay[delay_position*2+c]=in[f*2+c];}delay_position=(delay_position+1)%37;}}
    uint64_t position=0;double frequency=0;bool constant=true;size_t reads=0,writes=0;
    void read(const GraphNode& n,float* pcm,size_t frames) noexcept override {
        ++reads;
        for(size_t f=0;f<frames;++f)for(size_t c=0;c<n.channels;++c)
            pcm[f*n.channels+c]=constant ? (c==0 ? .2f : .6f) : static_cast<float>(std::sin(6.283185307179586*frequency*static_cast<double>(position+f)/graph_rate));
        position+=frames;
    }
    void write(const GraphNode& n,const float* pcm,size_t frames,size_t channels) noexcept override {
        ++writes;std::copy_n(pcm,frames*channels,n.kind==GraphNode::Kind::recorder ? recorded.data() : played.data());
    }
};
template<class F>void rejects(F action) { bool caught=false;try{action();}catch(const std::exception&){caught=true;}require(caught,"invalid graph must fail"); }
}
int main() {
    try {
        auto input=node("input","input"),mix=node("mix","mixer",1,2),filter=node("filter","filter",1,1),rec=node("rec","recorder",2,2),output=node("out","device");
        mix["params"]["inputGains"]={1,.25};mix["params"]["volume"]=.5;filter["params"]["volume"]=.8;
        Json p={{"id","graph"},{"nodes",{input,mix,filter,rec,output}},{"edges",{edge("input","mix"),edge("input","mix",1,1),edge("mix","filter"),edge("filter","rec"),edge("filter","out")}}};
        auto graph=AudioGraph::compile(p);Io io;require(graph.process(io),"process supported block");
        for(size_t f=0;f<graph_quantum;++f) { require(std::abs(io.recorded[f*2]-.14f)<1e-6,"mixer/filter signal amplitude");require(io.recorded[f*2+1]==0,"unconnected channel silent");require(io.played[f*2]==io.recorded[f*2],"fanout uses identical frame"); }
        require(io.reads==1 && io.writes==2,"source consumed once for multiple sinks");
        require(!graph.process(io,graph_quantum+1) && !graph.process(io,0),"bounded callback size");
        const auto levels=graph.levels();require(std::abs(levels["graph"]["nodes"]["mix"]["out"].get<float>()-.175f)<1e-6,"RMS meter matches DSP");
        p["nodes"][0]["params"]["muted"]=true;auto muted=AudioGraph::compile(p);muted.adopt_state(graph);muted.process(io);
        require(std::abs(io.recorded[0]-.14f*(1-1.0f/480))<1e-6 && std::abs(io.recorded[(graph_quantum-1)*2])<1e-6,"mute transitions across one block");
        muted.process(io);require(std::all_of(io.recorded.begin(),io.recorded.begin()+960,[](float x){return x==0;}),"muted source silent after ramp");
        require(muted.levels()["graph"]["nodes"]["input"]["in"].get<float>()>.5f,"muted source still meters its captured input");

        auto tone=node("tone","tone");tone["params"]["on"]=true;tone["params"]["amp"]=.5;tone["params"]["freq"]=440;
        Json tp={{"id","tone-test"},{"nodes",{tone,rec}},{"edges",{edge("tone","rec"),edge("tone","rec",1,1)}}};
        auto first=AudioGraph::compile(tp);first.process(io);auto continuous=AudioGraph::compile(tp);continuous.adopt_state(first);continuous.process(io);
        require(std::abs(io.recorded[0]-.5*std::sin(6.283185307179586*440*481/48000))<1e-5,"graph replacement preserves tone phase");
        require(io.recorded[0]==io.recorded[1],"tone stereo equality");

        auto low=node("low","filter",2,2);low["params"]["filterType"]="lowpass";low["params"]["freq"]=1000;
        Json fp={{"id","filter-test"},{"nodes",{input,low,rec}},{"edges",{edge("input","low"),edge("input","low",1,1),edge("low","rec"),edge("low","rec",1,1)}}};
        auto response=[&](double hz) { Io source;source.constant=false;source.frequency=hz;auto g=AudioGraph::compile(fp);for(int i=0;i<30;++i)g.process(source);return g.levels()["filter-test"]["nodes"]["low"]["out"].get<double>(); };
        require(response(200)>.65 && response(8000)<.02,"lowpass frequency rejection");
        fp["nodes"][1]["params"]["filterType"]="highpass";require(response(200)<.05 && response(8000)>.65,"highpass frequency rejection");

        Json definition={{"nodes",{tone,low}},{"edges",{edge("tone","low"),edge("tone","low",1,1)}},
            {"inputs",Json::array()},{"outputs",{{{"node","low"},{"ch",0}},{{"node","low"},{"ch",1}}}}};
        Json block={{"id","block"},{"kind","block"},{"params",{{"muted",false}}},{"block",definition}};
        Json bp={{"id","block-test"},{"nodes",{block,rec}},{"edges",{edge("block","rec"),edge("block","rec",1,1)}}};
        auto expanded=AudioGraph::compile(bp);expanded.process(io);require(expanded.nodes().size()==3,"Block expands to native nodes");
        require(std::any_of(io.recorded.begin(),io.recorded.begin()+960,[](float v){return std::abs(v)>.01f;}),"Block sends actual audio through port map");

        auto fx=node("fx","plugin",2,2);fx["ref"]={{"path","fixture.clap"},{"pluginId","fixture"}};
        Json compensated={{"id","latency"},{"nodes",{input,fx,rec}},{"edges",{edge("input","fx"),edge("input","fx",1,1),edge("input","rec",0,0),edge("fx","rec",0,1)}}};
        auto aligned=AudioGraph::compile(compensated);aligned.compensate({{"fx",37}});Io impulse;aligned.process(impulse);
        for(size_t f=0;f<480;++f){require(impulse.recorded[f*2]==impulse.recorded[f*2+1],"plugin and direct path must align at fan-in");require(impulse.recorded[f*2]==(f<37 ? 0.0f : .2f),"latency compensation delay length");}
        auto resumed=AudioGraph::compile(compensated);resumed.compensate({{"fx",37}});resumed.adopt_state(aligned);resumed.process(impulse);require(impulse.recorded[0]==.2f && impulse.recorded[1]==.2f,"latency delay survives graph replacement");

        // Separator: 2-in / 4-mono-stem out routing, gain ramp, and PDC compensation.
        struct SepIo final:GraphIo {
            std::array<float,graph_quantum*64> recorded{};
            size_t seen_in=0;
            void read(const GraphNode&,float* pcm,size_t frames) noexcept override {
                for(size_t f=0;f<frames;++f){pcm[f*2]=.4f;pcm[f*2+1]=-.2f;}
            }
            void separator(const GraphNode& n,const float* in,float* out,size_t frames) noexcept override {
                seen_in+=frames;
                for(size_t f=0;f<frames;++f)for(size_t c=0;c<n.channels;++c)out[f*n.channels+c]=in ? in[f*n.inputs+(c%2)] : 0.0f;
            }
            void write(const GraphNode&,const float* pcm,size_t frames,size_t channels) noexcept override {
                std::copy_n(pcm,frames*channels,recorded.data());
            }
        };
        auto sep=node("sep","separator",4,2);sep["params"]["sepPreset"]="saver";sep["params"]["volume"]=.5;
        Json sp={{"id","sep-test"},{"nodes",{input,sep,rec}},
            {"edges",{edge("input","sep"),edge("input","sep",1,1),edge("sep","rec",0,0),edge("sep","rec",3,1)}}};
        auto sep_g=AudioGraph::compile(sp);sep_g.compensate({{"sep",11}});
        SepIo sio;require(sep_g.process(sio),"process separator graph");
        require(sio.seen_in==graph_quantum,"separator received one quantum");
        require(sep_g.levels()["sep-test"]["nodes"]["sep"]["outCh"].size()==4,"separator reports 4 stem meters");
        for(size_t f=0;f<graph_quantum;++f){
            require(std::abs(sio.recorded[f*2]-.2f)<1e-6,"separator stem 0 routed to output L with gain");
            require(std::abs(sio.recorded[f*2+1]-(-.1f))<1e-6,"separator stem 3 routed to output R with gain");
        }
        // Verify mute ramp transitions cleanly across one quantum.
        sp["nodes"][1]["params"]["muted"]=true;auto sep_muted=AudioGraph::compile(sp);sep_muted.adopt_state(sep_g);
        require(sep_muted.process(sio),"process muted separator graph");
        require(std::abs(sio.recorded[0]-.2f*(1.0f-1.0f/480.0f))<1e-6 && std::abs(sio.recorded[(graph_quantum-1)*2])<1e-6,"separator mute ramp across one quantum");
        auto bad_sep=node("badsep","separator",2,2);
        Json bsp={{"id","bad-sep"},{"nodes",{input,bad_sep,rec}},{"edges",{edge("input","badsep"),edge("badsep","rec")}}};
        rejects([&]{AudioGraph::compile(bsp);});
        auto bad_sep_in=node("badsep","separator",4,4);
        Json bsp2={{"id","bad-sep-in"},{"nodes",{input,bad_sep_in,rec}},{"edges",{edge("input","badsep"),edge("badsep","rec")}}};
        rejects([&]{AudioGraph::compile(bsp2);});

        auto invalid=p;invalid["nodes"].push_back(input);rejects([&]{AudioGraph::compile(invalid);});
        invalid=p;invalid["edges"].push_back(edge("filter","mix"));rejects([&]{AudioGraph::compile(invalid);});
        invalid=p;invalid["edges"].push_back(edge("input","mix",63));rejects([&]{AudioGraph::compile(invalid);});
        invalid=p;invalid["nodes"][0]["kind"]="plugin";rejects([&]{AudioGraph::compile(invalid);});
        std::cout<<"PASS graph: channel routing, single pull/fanout, gain ramps, meters, phase, filter response, Block audio, invalid graphs\n";
        return 0;
    } catch(const std::exception& e) { std::cerr<<e.what()<<'\n';return 1; }
}
