// SPDX-License-Identifier: MIT
#include <sonicanvas/audio_graph.hpp>
#include <algorithm>
#include <cmath>
#include <stdexcept>
#include <unordered_set>

namespace sonicanvas {
namespace {
size_t count(const Json& node, const char* field, size_t fallback, size_t minimum=1) {
    const auto n=node.value(field,static_cast<int>(fallback));
    if(n<static_cast<int>(minimum) || n>64) throw std::runtime_error(std::string("invalid ")+field);
    return static_cast<size_t>(n);
}
double number(const Json& j,const char* key,double fallback,double lo,double hi) {
    const double v=j.value(key,fallback);
    if(!std::isfinite(v)) throw std::runtime_error(std::string("non-finite ")+key);
    return std::clamp(v,lo,hi);
}
Json expand(const Json& profile) {
    Json result=profile;result["nodes"]=Json::array();result["edges"]=Json::array();
    std::unordered_set<std::string> blocks;
    std::unordered_map<std::string,Json> inputs,outputs,midi_inputs;
    for(const auto& n:profile.at("nodes")) {
        if(n.at("kind")!="block") { result["nodes"].push_back(n);continue; }
        const auto id=n.at("id").get<std::string>();blocks.insert(id);
        if(n.value("params",Json::object()).value("muted",false))continue;
        const auto& def=n.at("block");
        if(def.at("nodes").size()>50 || def.at("edges").size()>500)throw std::runtime_error("Block is too large");
        for(auto inner:def.at("nodes")) {
            if(inner.at("kind")=="block")throw std::runtime_error("nested Block is unsupported");
            inner["id"]=id+"/"+inner.at("id").get<std::string>();inner["blockId"]=id;result["nodes"].push_back(std::move(inner));
        }
        for(auto e:def.at("edges")) {
            for(const char* side:{"from","to"})e[side]["node"]=id+"/"+e.at(side).at("node").get<std::string>();
            result["edges"].push_back(std::move(e));
        }
        midi_inputs[id]=Json::array();for(auto port:def.value("midiIns",Json::array())) {
            port["node"]=id+"/"+port.at("node").get<std::string>();midi_inputs[id].push_back(std::move(port));
        }
        for(const char* field:{"inputs","outputs"}) {
            size_t i=0;for(auto port:def.at(field)) {
                port["node"]=id+"/"+port.at("node").get<std::string>();
                (std::string(field)=="inputs" ? inputs : outputs)[id+":"+std::to_string(i++)]=std::move(port);
            }
        }
    }
    for(auto e:profile.at("edges")) {
        const auto destination=e.at("to").at("node").get<std::string>();
        if(e.value("midi",false) && blocks.contains(destination)) {
            const auto ports=midi_inputs.find(destination);if(ports!=midi_inputs.end())for(const auto& port:ports->second) {auto routed=e;routed["to"]=port;result["edges"].push_back(std::move(routed));}continue;
        }
        bool keep=true;
        for(const char* side:{"from","to"}) {
            const auto id=e.at(side).at("node").get<std::string>();
            if(!blocks.contains(id))continue;
            const auto key=id+":"+std::to_string(e.at(side).value("ch",0));
            const auto& table=std::string(side)=="from" ? outputs : e.value("midi",false) ? midi_inputs : inputs;
            const auto p=table.find(key);if(p==table.end()) { keep=false;break; }
            e[side]=p->second;
        }
        if(keep)result["edges"].push_back(std::move(e));
    }
    return result;
}
std::array<float,5> coefficients(const std::string& type,double frequency) {
    // Matches rbjBiquad in the current Mac implementation (including its alpha).
    const double w=6.283185307179586*frequency/graph_rate,c=std::cos(w),a=std::sin(w)/2,d=1+a;
    if(type=="lowpass")return {float((1-c)/2/d),float((1-c)/d),float((1-c)/2/d),float(-2*c/d),float((1-a)/d)};
    if(type=="highpass")return {float((1+c)/2/d),float(-(1+c)/d),float((1+c)/2/d),float(-2*c/d),float((1-a)/d)};
    if(type!="gain")throw std::runtime_error("unknown filter type");
    return {1,0,0,0,0};
}
void meter(const float* data,size_t frames,size_t channels,std::array<float,64>& rms) noexcept {
    rms.fill(0);
    for(size_t c=0;c<channels;++c) { double sum=0;for(size_t f=0;f<frames;++f) { const auto x=data[f*channels+c];sum+=double(x)*x; }rms[c]=static_cast<float>(std::sqrt(sum/static_cast<double>(frames))); }
}
} // namespace

bool GraphNode::source() const noexcept { return kind==Kind::input || kind==Kind::application || kind==Kind::system || kind==Kind::tone || kind==Kind::soundcard || kind==Kind::player; }
bool GraphNode::sink() const noexcept { return kind==Kind::device || kind==Kind::recorder || kind==Kind::soundcard; }

AudioGraph AudioGraph::compile(const Json& profile) {
    if(!profile.is_object() || !profile.at("nodes").is_array() || !profile.at("edges").is_array())throw std::runtime_error("profile requires nodes and edges arrays");
    if(profile.at("nodes").size()>200 || profile.at("edges").size()>2000)throw std::runtime_error("profile too large");
    const auto flat=expand(profile);if(flat.at("nodes").size()>1000 || flat.at("edges").size()>10000)throw std::runtime_error("expanded graph too large");
    AudioGraph graph;graph.profile_id_=profile.value("id","");
    const std::unordered_map<std::string,GraphNode::Kind> kinds={{"input",GraphNode::Kind::input},{"application",GraphNode::Kind::application},{"system",GraphNode::Kind::system},
        {"tone",GraphNode::Kind::tone},{"mixer",GraphNode::Kind::mixer},{"filter",GraphNode::Kind::filter},{"device",GraphNode::Kind::device},{"recorder",GraphNode::Kind::recorder},
        {"soundcard",GraphNode::Kind::soundcard},{"player",GraphNode::Kind::player},{"midi",GraphNode::Kind::midi},{"midiout",GraphNode::Kind::midiout},{"seq",GraphNode::Kind::seq},{"plugin",GraphNode::Kind::plugin},{"separator",GraphNode::Kind::separator}};
    Json signature=Json::array();signature.push_back(graph.profile_id_);
    for(const auto& spec:flat.at("nodes")) {
        GraphNode n;n.id=spec.at("id").get<std::string>();n.product_kind=spec.at("kind").get<std::string>();
        if(n.id.empty() || graph.index_.contains(n.id))throw std::runtime_error("empty or duplicate node id");
        const auto kind=kinds.find(n.product_kind);if(kind==kinds.end())throw std::runtime_error("Windows DSP not implemented for node kind: "+n.product_kind);
        n.kind=kind->second;n.block_id=spec.value("blockId","");
        n.channels=count(spec,"channels",2,(n.kind==GraphNode::Kind::midi || n.kind==GraphNode::Kind::midiout || n.kind==GraphNode::Kind::seq) ? 0 : 1);n.inputs=count(spec,"inChannels",0,0);
        if(n.kind==GraphNode::Kind::device || n.kind==GraphNode::Kind::soundcard)n.inputs=n.channels;
        if(n.kind==GraphNode::Kind::mixer && n.channels!=1)throw std::runtime_error("mixer must have one output channel");
        if(n.kind==GraphNode::Kind::separator && (n.channels!=4 || n.inputs!=2))throw std::runtime_error("separator must have 2 input and 4 output channels");
        const auto p=spec.value("params",Json::object());n.reference=spec.value("ref",Json::object());
        if(n.kind==GraphNode::Kind::plugin && (n.reference.value("path",std::string()).empty() || n.reference.value("pluginId",std::string()).empty()))throw std::runtime_error("plugin requires path and pluginId");
        n.parameters=p;n.plugin_spec=Json({{"pluginParams",p.value("pluginParams",Json::object())}}).dump();
        n.muted=p.value("muted",false);n.mono=p.value("mono",false);n.on=p.value("on",false);n.loop=p.value("loop",false);
        n.gain=static_cast<float>(number(p,"volume",1,0,1));n.amplitude=static_cast<float>(number(p,"amp",.85,0,1));
        n.frequency=number(p,"freq",n.kind==GraphNode::Kind::tone ? 440 : 1000,20,20000);n.file=p.contains("file") && !p["file"].is_null() ? p["file"].get<std::string>() : "";
        n.filter_type=p.value("filterType","gain");if(n.kind==GraphNode::Kind::filter)n.biquad=coefficients(n.filter_type,n.frequency);
        n.playing=p.value("playing",false);n.bpm=number(p,"bpm",120,30,300);n.division=number(p,"division",4,1,4);n.gate=number(p,"gate",.6,.05,1);
        n.steps.fill(-1);if(n.kind==GraphNode::Kind::seq && p.contains("steps")) {
            const auto& steps=p.at("steps");if(!steps.is_array() || steps.size()!=16)throw std::runtime_error("sequencer requires 16 steps");
            for(size_t i=0;i<16;++i)if(steps[i].value("on",false))n.steps[i]=static_cast<int>(number(steps[i],"note",60,0,127));
        }
        if(n.kind==GraphNode::Kind::midi || n.kind==GraphNode::Kind::seq || n.kind==GraphNode::Kind::midiout || n.kind==GraphNode::Kind::plugin)
            signature.push_back({n.id,n.product_kind,n.reference,n.muted,n.playing});
        n.input_gains.assign(n.inputs,1);if(n.kind==GraphNode::Kind::mixer && p.contains("inputGains")) {
            const auto& gains=p.at("inputGains");if(!gains.is_array())throw std::runtime_error("inputGains must be an array");
            for(size_t i=0;i<std::min(n.inputs,gains.size());++i) { const float v=gains[i].get<float>();if(!std::isfinite(v))throw std::runtime_error("invalid input gain");n.input_gains[i]=std::clamp(v,0.0f,1.0f); }
        }
        n.previous_input_gains=n.input_gains;n.z1.assign(n.channels,0);n.z2.assign(n.channels,0);
        n.input.assign(graph_quantum*n.inputs,0);n.output.assign(graph_quantum*n.channels,0);
        graph.index_[n.id]=graph.nodes_.size();graph.nodes_.push_back(std::move(n));
    }
    std::vector<size_t> degree(graph.nodes_.size(),0);std::vector<std::vector<size_t>> next(graph.nodes_.size());
    for(const auto& edge:flat.at("edges")) {
        if(edge.value("muted",false))continue;
        const auto fi=graph.index_.find(edge.at("from").at("node").get<std::string>()),ti=graph.index_.find(edge.at("to").at("node").get<std::string>());
        if(fi==graph.index_.end() || ti==graph.index_.end())throw std::runtime_error("edge references unknown node");
        const int fc=edge.at("from").at("ch").get<int>(),tc=edge.at("to").at("ch").get<int>();
        const auto& f=graph.nodes_[fi->second];auto& t=graph.nodes_[ti->second];
        if(edge.value("midi",false)) {
            if(fi==ti || fc!=0 || tc!=0 || (f.kind!=GraphNode::Kind::midi && f.kind!=GraphNode::Kind::seq) ||
                (t.kind!=GraphNode::Kind::midiout && !(t.kind==GraphNode::Kind::plugin && t.reference.value("notes",false))))throw std::runtime_error("invalid MIDI edge");
            t.midi_sources.push_back(fi->second);++degree[ti->second];next[fi->second].push_back(ti->second);signature.push_back(edge);continue;
        }
        if(fi==ti || fc<0 || tc<0 || static_cast<size_t>(fc)>=f.channels || static_cast<size_t>(tc)>=t.inputs || f.kind==GraphNode::Kind::recorder || f.kind==GraphNode::Kind::device || t.kind==GraphNode::Kind::application)
            throw std::runtime_error("invalid audio edge ports or direction");
        t.edges.push_back({fi->second,static_cast<size_t>(fc),static_cast<size_t>(tc),{},0});++degree[ti->second];next[fi->second].push_back(ti->second);
    }
    std::vector<size_t> ready;for(size_t i=0;i<degree.size();++i)if(degree[i]==0)ready.push_back(i);
    for(size_t i=0;i<ready.size();++i) { const auto n=ready[i];graph.order_.push_back(n);for(auto d:next[n])if(--degree[d]==0)ready.push_back(d); }
    if(graph.order_.size()!=graph.nodes_.size())throw std::runtime_error("audio graph contains a feedback loop");
    graph.midi_signature_=signature.dump();return graph;
}

void AudioGraph::adopt_state(const AudioGraph& old) noexcept {
    if(profile_id_!=old.profile_id_)return;
    for(auto& n:nodes_) {
        const auto at=old.index_.find(n.id);if(at==old.index_.end())continue;const auto& was=old.nodes_[at->second];
        if(n.kind!=was.kind)continue;
        n.previous_gain=was.previous_gain;n.phase=was.phase;
        if(midi_signature_==old.midi_signature_) {
            n.pending=was.pending;n.until_step=was.until_step;n.until_off=was.until_off;n.step=was.step;n.active_note=was.active_note;
        }
        if(n.previous_input_gains.size()==was.previous_input_gains.size())std::copy(was.previous_input_gains.begin(),was.previous_input_gains.end(),n.previous_input_gains.begin());
        if(n.channels==was.channels && n.filter_type==was.filter_type) { std::copy(was.z1.begin(),was.z1.end(),n.z1.begin());std::copy(was.z2.begin(),was.z2.end(),n.z2.begin()); }
        for(auto& edge:n.edges)for(const auto& before:was.edges)if(nodes_[edge.source].id==old.nodes_[before.source].id && edge.from_channel==before.from_channel && edge.to_channel==before.to_channel && edge.delay.size()==before.delay.size()) { std::copy(before.delay.begin(),before.delay.end(),edge.delay.begin());edge.position=before.position;break; }
    }
}
void AudioGraph::compensate(const std::unordered_map<std::string,size_t>& latencies) {
    std::vector<size_t> cumulative(nodes_.size(),0);size_t allocated=0;
    for(const size_t at:order_) {
        auto& n=nodes_[at];size_t arrival=0;
        for(const auto& edge:n.edges)arrival=std::max(arrival,cumulative[edge.source]);
        const auto latency=latencies.find(n.id);const size_t own=latency==latencies.end() ? 0 : latency->second;
        if(own>480000 || arrival>480000-own)throw std::runtime_error("plugin path latency exceeds ten seconds");
        cumulative[at]=arrival+own;
        for(auto& edge:n.edges) { const size_t delay=arrival-cumulative[edge.source];allocated+=delay;if(allocated>32*1024*1024)throw std::runtime_error("plugin latency compensation exceeds 128 MiB");edge.delay.assign(delay,0);edge.position=0; }
    }
}

bool AudioGraph::process(GraphIo& io,size_t frames) noexcept {
    if(frames==0 || frames>graph_quantum)return false;
    for(size_t at:order_) {
        auto& n=nodes_[at];std::fill(n.input.begin(),n.input.end(),0.0f);std::fill(n.output.begin(),n.output.end(),0.0f);
        n.notes.clear();
        if(n.kind==GraphNode::Kind::midi) { n.notes.append(n.pending);n.pending.clear();io.midi_read(n,n.notes);if(n.muted)n.notes.clear(); }
        if(n.kind==GraphNode::Kind::seq && n.playing && !n.muted) {
            const double duration=graph_rate*60/n.bpm/n.division;
            for(size_t f=0;f<frames;++f) {
                if(n.active_note>=0 && n.until_off<=0) { n.notes.push({static_cast<uint32_t>(f),0x80,static_cast<uint8_t>(n.active_note),0});n.active_note=-1; }
                if(n.until_step<=0) {
                    if(n.active_note>=0)n.notes.push({static_cast<uint32_t>(f),0x80,static_cast<uint8_t>(n.active_note),0});
                    n.step=(n.step+1)%16;n.active_note=n.steps[static_cast<size_t>(n.step)];n.until_step+=duration;n.until_off=duration*n.gate;
                    if(n.active_note>=0)n.notes.push({static_cast<uint32_t>(f),0x90,static_cast<uint8_t>(n.active_note),100});
                }
                n.until_step-=1;n.until_off-=1;
            }
        }
        for(const auto source:n.midi_sources)n.notes.append(nodes_[source].notes);
        if(n.notes.dropped+n.pending.dropped!=n.panic_drops) { n.notes.panic();n.panic_drops=n.notes.dropped+n.pending.dropped; }
        n.notes.sort();
        if(n.kind==GraphNode::Kind::midiout) {if(n.muted)n.notes.clear();io.midi_write(n,n.notes);}
        const float end=n.muted ? 0 : n.gain,start=n.previous_gain<0 ? end : n.previous_gain;
        n.previous_gain=end;
        for(auto& edge:n.edges) {
            const auto& from=nodes_[edge.source];const float g0=n.previous_input_gains[edge.to_channel],g1=n.input_gains[edge.to_channel];
            for(size_t f=0;f<frames;++f) {
                float sample=from.output[f*from.channels+edge.from_channel];
                if(!edge.delay.empty()) { std::swap(sample,edge.delay[edge.position]);edge.position=(edge.position+1)%edge.delay.size(); }
                n.input[f*n.inputs+edge.to_channel]+=sample*(g0+(g1-g0)*float(f+1)/float(frames));
            }
        }
        std::copy(n.input_gains.begin(),n.input_gains.end(),n.previous_input_gains.begin());
        meter(n.input.data(),frames,n.inputs,n.input_rms);
        if(n.source()) {
            if(n.kind==GraphNode::Kind::tone) {
                if(n.on)for(size_t f=0;f<frames;++f) { n.phase=std::fmod(n.phase+6.283185307179586*n.frequency/graph_rate,6.283185307179586);const auto x=static_cast<float>(std::sin(n.phase))*n.amplitude;for(size_t c=0;c<n.channels;++c)n.output[f*n.channels+c]=x; }
            } else if(n.kind!=GraphNode::Kind::player || n.on)io.read(n,n.output.data(),frames);
            // Source meter measures the captured signal even while the node is muted.
            meter(n.output.data(),frames,n.channels,n.input_rms);
            for(size_t f=0;f<frames;++f) {
                const float gain=start+(end-start)*float(f+1)/float(frames);
                if(n.mono) { float sum=0;for(size_t c=0;c<n.channels;++c)sum+=n.output[f*n.channels+c];sum/=float(n.channels);for(size_t c=0;c<n.channels;++c)n.output[f*n.channels+c]=sum*gain; }
                else for(size_t c=0;c<n.channels;++c)n.output[f*n.channels+c]*=gain;
            }
        } else if(n.kind==GraphNode::Kind::plugin) {
            io.plugin(n,n.input.data(),n.output.data(),frames,n.notes);
            for(size_t f=0;f<frames;++f)for(size_t c=0;c<n.channels;++c) {
                float& x=n.output[f*n.channels+c];x=std::isfinite(x) ? x*(start+(end-start)*float(f+1)/float(frames)) : 0;
            }
        } else if(n.kind==GraphNode::Kind::separator) {
            io.separator(n,n.input.data(),n.output.data(),frames);
            for(size_t f=0;f<frames;++f)for(size_t c=0;c<n.channels;++c) {
                float& x=n.output[f*n.channels+c];x=std::isfinite(x) ? x*(start+(end-start)*float(f+1)/float(frames)) : 0;
            }
        } else if(n.kind!=GraphNode::Kind::recorder) {
            for(size_t f=0;f<frames;++f) {
                const float gain=start+(end-start)*float(f+1)/float(frames);
                if(n.kind==GraphNode::Kind::mixer) { float sum=0;for(size_t c=0;c<n.inputs;++c)sum+=n.input[f*n.inputs+c];n.output[f]=sum*gain; }
                else for(size_t c=0;c<std::min(n.inputs,n.channels);++c) {
                    float x=n.input[f*n.inputs+c]*gain;
                    if(n.kind==GraphNode::Kind::filter) { const float y=n.biquad[0]*x+n.z1[c];n.z1[c]=n.biquad[1]*x-n.biquad[3]*y+n.z2[c];n.z2[c]=n.biquad[2]*x-n.biquad[4]*y;x=y; }
                    n.output[f*n.channels+c]=std::isfinite(x) ? x : 0;
                }
            }
        }
        meter(n.output.data(),frames,n.channels,n.output_rms);
        if(n.kind==GraphNode::Kind::soundcard) {
            for(size_t f=0;f<frames;++f)for(size_t c=0;c<n.inputs;++c)n.input[f*n.inputs+c]*=start+(end-start)*float(f+1)/float(frames);
            io.write(n,n.input.data(),frames,n.inputs);
        } else if(n.kind==GraphNode::Kind::recorder)io.write(n,n.input.data(),frames,n.inputs);
        else if(n.kind==GraphNode::Kind::device)io.write(n,n.output.data(),frames,n.channels);
    }
    return true;
}
bool AudioGraph::note(const std::string& id,MidiEvent event) noexcept {
    const auto found=index_.find(id);if(found==index_.end())return false;
    auto& node=nodes_[found->second];return node.kind==GraphNode::Kind::midi && node.reference.value("virtual",false) && node.pending.push(event);
}
bool AudioGraph::sysex(const std::string& id,const uint8_t* bytes,size_t size) noexcept {
    const auto found=index_.find(id);if(found==index_.end())return false;
    auto& node=nodes_[found->second];return node.kind==GraphNode::Kind::midi && node.reference.value("virtual",false) && node.pending.push_sysex(bytes,size);
}
void AudioGraph::panic(GraphIo& io) noexcept {
    MidiBatch all;all.panic();
    for(auto& n:nodes_) {
        if(n.kind==GraphNode::Kind::midiout)io.midi_write(n,all);
        if(n.kind==GraphNode::Kind::plugin) { std::fill(n.input.begin(),n.input.end(),0.0f);io.plugin(n,n.input.data(),n.output.data(),graph_quantum,all); }
        n.pending.clear();n.active_note=-1;n.step=-1;n.until_step=0;n.until_off=-1;
    }
}
Json AudioGraph::levels() const {
    Json result=Json::object();for(const auto& n:nodes_) {
        Json in=Json::array(),out=Json::array();float max_in=0,max_out=0;
        for(size_t c=0;c<(n.source() ? n.channels : n.inputs);++c) { in.push_back(n.input_rms[c]);max_in=std::max(max_in,n.input_rms[c]); }
        for(size_t c=0;c<n.channels;++c) { out.push_back(n.output_rms[c]);max_out=std::max(max_out,n.output_rms[c]); }
        result[n.id]={{"in",max_in},{"out",max_out},{"inCh",in},{"outCh",out}};
    }
    return {{profile_id_,{{"nodes",result}}}};
}
} // namespace sonicanvas
