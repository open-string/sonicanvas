// SPDX-License-Identifier: MIT
#include <sonicanvas/graph_runtime.hpp>
#include <algorithm>
#include <chrono>
#include <stdexcept>
#ifdef _WIN32
#include "win_support.hpp"
#endif

namespace sonicanvas {
struct GraphRuntime::Plan {
    explicit Plan(AudioGraph compiled):graph(std::move(compiled)) {}
    struct Binding { std::string key;std::shared_ptr<GraphStream> stream; };
    AudioGraph graph;
    std::unordered_map<std::string,Binding> sources,outputs;
    Json errors=Json::object();
};
struct GraphRuntime::Io final : GraphIo {
    Io(Plan& p,const std::unordered_map<std::string,Recording>& r):plan(p),records(r) {}
    Plan& plan;
    const std::unordered_map<std::string,Recording>& records;
    void read(const GraphNode& node,float* pcm,size_t count) noexcept override {
        const auto entry=plan.sources.find(node.id);
        if(entry!=plan.sources.end())entry->second.stream->read(pcm,count);
        else std::fill(pcm,pcm+count*node.channels,0.0f);
    }
    void write(const GraphNode& node,const float* pcm,size_t count,size_t) noexcept override {
        if(node.kind==GraphNode::Kind::recorder) {
            const auto entry=records.find(node.id);
            if(entry!=records.end())entry->second.writer->push(pcm,count);
        } else {
            const auto entry=plan.outputs.find(node.id);
            if(entry!=plan.outputs.end())entry->second.stream->write(pcm,count);
        }
    }
};
GraphRuntime::GraphRuntime(StreamFactory factory):factory_(std::move(factory)),worker_([this]{run();}) {}
GraphRuntime::~GraphRuntime() { shutdown(); }
void GraphRuntime::run() {
#ifdef _WIN32
    // MMCSS is advisory; failure does not terminate the core.
    win::AudioPriority priority;
#endif
    #ifdef _WIN32
    HANDLE timer=CreateWaitableTimerExW(nullptr,nullptr,CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,TIMER_ALL_ACCESS);
#endif
    auto next=std::chrono::steady_clock::now();
    while(!stopping_.load()) {
        {
            std::lock_guard guard(lock_);
            if(plan_) { Io io(*plan_,recordings_);plan_->graph.process(io);quanta_.fetch_add(1); }
        }
        next+=std::chrono::milliseconds(10);
        const auto now=std::chrono::steady_clock::now();
        if(now>next+std::chrono::milliseconds(10)) { late_quanta_.fetch_add(1);next=now; }
#ifdef _WIN32
        if(timer) {
            const auto remaining=std::chrono::duration_cast<std::chrono::nanoseconds>(next-std::chrono::steady_clock::now()).count();
            LARGE_INTEGER due{};due.QuadPart=-std::max<int64_t>(1,remaining/100);
            if(SetWaitableTimer(timer,&due,0,nullptr,nullptr,FALSE))WaitForSingleObject(timer,100);
            else std::this_thread::sleep_until(next);
        } else std::this_thread::sleep_until(next);
#else
        std::this_thread::sleep_until(next);
#endif
    }
#ifdef _WIN32
    if(timer)CloseHandle(timer);
#endif
}
Json GraphRuntime::set(const Json& profile) {
    // Invalid graphs fail before disturbing the running graph.
    const bool active=profile.is_object() && !profile.value("id",std::string()).empty();
    auto next=active ? std::make_shared<Plan>(AudioGraph::compile(profile)) : nullptr;
    std::shared_ptr<Plan> old;
    { std::lock_guard guard(lock_);old=plan_; }
    if(next) {
        for(const auto& node:next->graph.nodes()) {
            for(bool render:{false,true}) {
                const bool needed=render ? node.kind==GraphNode::Kind::device || node.kind==GraphNode::Kind::soundcard :
                    node.kind==GraphNode::Kind::input || node.kind==GraphNode::Kind::application || node.kind==GraphNode::Kind::system || node.kind==GraphNode::Kind::soundcard || (node.kind==GraphNode::Kind::player && node.on && !node.file.empty());
                if(!needed)continue;
                auto& bindings=render ? next->outputs : next->sources;
                const std::string key=node.product_kind+":"+node.reference.dump()+":"+std::to_string(node.channels)+":"+(render ? "render" : "capture")+":"+node.file+":"+(node.loop ? "loop" : "once");
                bool reused=false;
                if(old && old->graph.profile_id()==next->graph.profile_id()) {
                    const auto& prior=render ? old->outputs : old->sources;
                    const auto found=prior.find(node.id);
                    if(found!=prior.end() && found->second.key==key && found->second.stream->status().value("running",false)) {
                        bindings.emplace(node.id,found->second);reused=true;
                    }
                }
                if(!reused)try { bindings.emplace(node.id,Plan::Binding{key,factory_(node,render)}); }
                catch(const std::exception& e) { next->errors[node.id]=e.what(); }
            }
        }
    }
    std::vector<std::pair<std::string,Recording>> ended;
    {
        std::lock_guard guard(lock_);
        if(next && old)next->graph.adopt_state(old->graph);
        for(auto it=recordings_.begin();it!=recordings_.end();) {
            const bool keep=next && old && old->graph.profile_id()==next->graph.profile_id() && std::any_of(next->graph.nodes().begin(),next->graph.nodes().end(),[&](const GraphNode& n){return n.id==it->first && n.kind==GraphNode::Kind::recorder && n.inputs==it->second.channels;});
            if(keep)++it;
            else { ended.emplace_back(it->first,std::move(it->second));it=recordings_.erase(it); }
        }
        plan_=next;
    }
    // Device teardown and WAV finalization occur on the command thread.
    for(auto& [id,rec]:ended) { rec.writer->finish();completed_.push_back(recording_json(id,rec,true)); }
    if(completed_.size()>100)completed_.erase(completed_.begin(),completed_.end()-100);
    return {{"active",bool(next)},{"profileId",next ? next->graph.profile_id() : ""},{"sourceErrors",next ? next->errors : Json::object()}};
}
Json GraphRuntime::recording_json(const std::string& id,const Recording& rec,bool complete) const {
    auto file=rec.file.u8string();
    return {{"nodeId",id},{"file",std::string(file.begin(),file.end())},{"frames",rec.writer->frames()},{"ms",rec.writer->frames()/48},{"channels",rec.channels},{"rate",48000},{"complete",complete},{"error",rec.writer->error()}};
}
Json GraphRuntime::record_start(const std::string& id,const std::filesystem::path& file) {
    size_t channels=0;
    {
        std::lock_guard guard(lock_);
        if(recordings_.contains(id))throw std::runtime_error("recorder is already running");
        if(plan_)for(const auto& node:plan_->graph.nodes())if(node.id==id && node.kind==GraphNode::Kind::recorder)channels=node.inputs;
    }
    if(channels==0)throw std::runtime_error("recorder must belong to the active audio graph");
    Recording rec{std::make_shared<AsyncRecorder>(file,channels),file,channels};
    recording_faults_.erase(id);
    { std::lock_guard guard(lock_);recordings_.emplace(id,rec); }
    return recording_json(id,rec,false);
}
Json GraphRuntime::record_stop(const std::string& id) {
    Recording rec;
    {
        std::lock_guard guard(lock_);const auto found=recordings_.find(id);
        if(found==recordings_.end())throw std::runtime_error("recorder is not running");
        rec=std::move(found->second);recordings_.erase(found);
    }
    rec.writer->finish();auto result=recording_json(id,rec,true);completed_.push_back(result);
    if(rec.writer->failed())recording_faults_[id]=rec.writer->error()+"; valid file: "+result["file"].get<std::string>();
    if(completed_.size()>100)completed_.erase(completed_.begin(),completed_.end()-100);
    return result;
}
Json GraphRuntime::status() {
    // Detach failed writers before publishing status, so the UI never presents
    // a stopped/full-disk recording as still recording successfully.
    std::vector<std::string> failed;
    for(const auto& [id,rec]:recordings_)if(rec.writer->failed())failed.push_back(id);
    for(const auto& id:failed)record_stop(id);
    std::shared_ptr<Plan> plan;
    { std::lock_guard guard(lock_);plan=plan_; }
    struct Meter { std::array<float,64> in{},out{}; };
    std::vector<Meter> meters(plan ? plan->graph.nodes().size() : 0);
    std::unordered_map<std::string,Recording> records;
    {
        std::lock_guard guard(lock_);
        // The command thread serializes set/status; graph processing can proceed
        // while the copied fixed-size meters are encoded below.
        if(plan)for(size_t i=0;i<meters.size();++i) { meters[i].in=plan->graph.nodes()[i].input_rms;meters[i].out=plan->graph.nodes()[i].output_rms; }
        records=recordings_;
    }
    Json result={{"active",bool(plan)},{"quanta",quanta_.load()},{"lateQuanta",late_quanta_.load()},{"levels",Json::object()},{"sourceErrors",plan ? plan->errors : Json::object()},{"streams",Json::object()},{"recordings",Json::array()},{"completed",completed_}};
    if(plan) {
        auto& nodes=result["levels"][plan->graph.profile_id()]["nodes"];nodes=Json::object();
        for(size_t i=0;i<meters.size();++i) {
            const auto& node=plan->graph.nodes()[i];const auto& meter=meters[i];
            Json in=Json::array(),out=Json::array();float max_in=0,max_out=0;
            // Sources meter the signal before gain/mute even though they have
            // no graph input ports. Keep the wire-format meters consistent
            // with AudioGraph::levels() and the canvas's source meter.
            for(size_t c=0;c<(node.source() ? node.channels : node.inputs);++c){in.push_back(meter.in[c]);max_in=std::max(max_in,meter.in[c]);}
            for(size_t c=0;c<node.channels;++c){out.push_back(meter.out[c]);max_out=std::max(max_out,meter.out[c]);}
            nodes[node.id]={{"in",max_in},{"out",max_out},{"inCh",in},{"outCh",out}};
            if(!node.block_id.empty()) {
                auto& block=nodes[node.block_id];if(block.is_null())block=Json::object();
                block["in"]=std::max(block.value("in",0.0f),max_in);block["out"]=std::max(block.value("out",0.0f),max_out);
                block["inCh"]={block["in"]};block["outCh"]={block["out"]};
            }
        }
        for(bool render:{false,true})for(const auto& [id,binding]:render ? plan->outputs : plan->sources) {
            auto state=binding.stream->status();result["streams"][id][render ? "render" : "capture"]=state;
            if(!state.value("error",std::string()).empty())result["sourceErrors"][id]=state["error"];
        }
    }
    for(const auto& [id,error]:recording_faults_.items())result["sourceErrors"][id]=error;
    for(const auto& [id,rec]:records)result["recordings"].push_back(recording_json(id,rec,false));
    return result;
}
void GraphRuntime::shutdown() {
    stopping_.store(true);if(worker_.joinable())worker_.join();
    set(Json());
}
} // namespace sonicanvas
