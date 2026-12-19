// SPDX-License-Identifier: MIT
#include <algorithm>
#include <chrono>
#include <sonicanvas/graph_runtime.hpp>
#include <stdexcept>
#ifdef _WIN32
#include "win_support.hpp"
#endif

namespace sonicanvas {
struct GraphRuntime::Plan {
  explicit Plan(AudioGraph compiled, const Json &source)
      : graph(std::move(compiled)), profile(source) {}
  struct Binding {
    std::string key;
    std::shared_ptr<GraphStream> stream;
    std::string saved_state, model_state;
    uint64_t saved_revision=0;
  };
  AudioGraph graph;
  Json profile;
  std::unordered_map<std::string, size_t> latencies;
  std::unordered_map<std::string, Binding> sources, outputs;
  Json errors = Json::object();
};
struct GraphRuntime::Io final : GraphIo {
  Io(Plan &p, const std::unordered_map<std::string, Recording> &r)
      : plan(p), records(r) {}
  Plan &plan;
  const std::unordered_map<std::string, Recording> &records;
  void read(const GraphNode &node, float *pcm, size_t count) noexcept override {
    const auto entry = plan.sources.find(node.id);
    if (entry != plan.sources.end())
      entry->second.stream->read(pcm, count);
    else
      std::fill(pcm, pcm + count * node.channels, 0.0f);
  }
  void write(const GraphNode &node, const float *pcm, size_t count,
             size_t) noexcept override {
    if (node.kind == GraphNode::Kind::recorder) {
      const auto entry = records.find(node.id);
      if (entry != records.end())
        entry->second.writer->push(pcm, count);
    } else {
      const auto entry = plan.outputs.find(node.id);
      if (entry != plan.outputs.end())
        entry->second.stream->write(pcm, count);
    }
  }
  void midi_read(const GraphNode &node, MidiBatch &notes) noexcept override {
    const auto entry = plan.sources.find(node.id);
    if (entry != plan.sources.end())
      entry->second.stream->midi_read(notes);
  }
  void midi_write(const GraphNode &node,
                  const MidiBatch &notes) noexcept override {
    const auto entry = plan.outputs.find(node.id);
    if (entry != plan.outputs.end())
      entry->second.stream->midi_write(notes);
  }
  void plugin(const GraphNode &node, const float *in, float *out, size_t frames,
              const MidiBatch &notes) noexcept override {
    const auto entry = plan.sources.find(node.id);
    if (entry != plan.sources.end())
      entry->second.stream->process(node, in, out, frames, notes);
  }
  void separator(const GraphNode &node, const float *in, float *out,
                 size_t frames) noexcept override {
    const auto entry = plan.sources.find(node.id);
    if (entry != plan.sources.end())
      entry->second.stream->separator(node, in, out, frames);
  }
};
GraphRuntime::GraphRuntime(StreamFactory factory)
    : factory_(std::move(factory)), worker_([this] { run(); }) {}
GraphRuntime::~GraphRuntime() { shutdown(); }
void GraphRuntime::run() {
#ifdef _WIN32
  // MMCSS is advisory; failure does not terminate the core.
  win::AudioPriority priority;
#endif
#ifdef _WIN32
  HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr,
                                        CREATE_WAITABLE_TIMER_HIGH_RESOLUTION,
                                        TIMER_ALL_ACCESS);
#endif
  auto next = std::chrono::steady_clock::now();
  while (!stopping_.load()) {
    {
      std::lock_guard guard(lock_);
      if (audio_action_) {
        (*audio_action_)();
        audio_action_ = nullptr;
        audio_done_.notify_one();
      }
      if (plan_) {
        Io io(*plan_, recordings_);
        plan_->graph.process(io);
        quanta_.fetch_add(1);
      }
    }
    next += std::chrono::milliseconds(10);
    const auto now = std::chrono::steady_clock::now();
    if (now > next + std::chrono::milliseconds(10)) {
      late_quanta_.fetch_add(1);
      next = now;
    }
#ifdef _WIN32
    if (timer) {
      const auto remaining =
          std::chrono::duration_cast<std::chrono::nanoseconds>(
              next - std::chrono::steady_clock::now())
              .count();
      LARGE_INTEGER due{};
      due.QuadPart = -std::max<int64_t>(1, remaining / 100);
      if (SetWaitableTimer(timer, &due, 0, nullptr, nullptr, FALSE))
        WaitForSingleObject(timer, 100);
      else
        std::this_thread::sleep_until(next);
    } else
      std::this_thread::sleep_until(next);
#else
    std::this_thread::sleep_until(next);
#endif
  }
#ifdef _WIN32
  if (timer)
    CloseHandle(timer);
#endif
}
void GraphRuntime::on_audio(std::function<void()> action) {
  std::unique_lock guard(lock_);
  if (stopping_.load()) {
    action();
    return;
  }
  audio_action_ = &action;
  audio_done_.wait(guard, [this] { return audio_action_ == nullptr; });
}
Json GraphRuntime::set(const Json &profile) {
  // Invalid graphs fail before disturbing the running graph.
  const bool active =
      profile.is_object() && !profile.value("id", std::string()).empty();
  auto next =
      active ? std::make_shared<Plan>(AudioGraph::compile(profile), profile)
             : nullptr;
  std::shared_ptr<Plan> old;
  {
    std::lock_guard guard(lock_);
    old = plan_;
  }
  if (next) {
    for (const auto &node : next->graph.nodes()) {
      for (bool render : {false, true}) {
        const bool needed =
            render ? node.kind == GraphNode::Kind::device ||
                         node.kind == GraphNode::Kind::soundcard ||
                         node.kind == GraphNode::Kind::midiout
                  : node.kind == GraphNode::Kind::input ||
                        node.kind == GraphNode::Kind::application ||
                        node.kind == GraphNode::Kind::system ||
                        node.kind == GraphNode::Kind::soundcard ||
                        node.kind == GraphNode::Kind::plugin ||
                        node.kind == GraphNode::Kind::separator ||
                        (node.kind == GraphNode::Kind::midi &&
                         !node.reference.value("virtual", false)) ||
                        (node.kind == GraphNode::Kind::player && node.on &&
                         !node.file.empty());
        if (!needed)
          continue;
        auto &bindings = render ? next->outputs : next->sources;
        const std::string sep_suffix =
            node.kind == GraphNode::Kind::separator
                ? ":" + node.parameters.value("sepPreset", std::string("balanced"))
                : std::string();
        const std::string key = node.product_kind + ":" +
                                node.reference.dump() + ":" +
                                std::to_string(node.channels) + ":" +
                                (render ? "render" : "capture") + ":" +
                                node.file + ":" + (node.loop ? "loop" : "once") +
                                sep_suffix;
        bool reused = false;
        if (old && old->graph.profile_id() == next->graph.profile_id()) {
          const auto &prior = render ? old->outputs : old->sources;
          const auto found = prior.find(node.id);
          if (found != prior.end() && found->second.key == key &&
              (node.kind == GraphNode::Kind::separator ||
               ((node.kind != GraphNode::Kind::plugin &&
                 found->second.stream->status().value("running", false)) ||
                (node.kind == GraphNode::Kind::plugin &&
                 ((found->second.saved_state == node.parameters.value("pluginState", std::string()) &&
                   found->second.saved_revision == found->second.stream->status().value("parameterRevision",uint64_t{0})) ||
                  found->second.model_state ==
                      node.parameters.value("pluginState", std::string())))))) {
            auto binding = found->second;
            binding.model_state =
                node.parameters.value("pluginState", std::string());
            bindings.emplace(node.id, std::move(binding));
            reused = true;
          }
        }
        if (!reused)
          try {
            bindings.emplace(
                node.id,
                Plan::Binding{
                    key, factory_(node, render),
                    node.parameters.value("pluginState", std::string()),
                    node.parameters.value("pluginState", std::string())});
          } catch (const std::exception &e) {
            next->errors[node.id] = e.what();
          }
      }
    }
  }
  if (next) {
    std::unordered_map<std::string, size_t> latencies;
    for (const auto &[id, binding] : next->sources)
      latencies[id] =
          binding.stream->status().value("latencyFrames", size_t{0});
    next->graph.compensate(latencies);
    next->latencies = std::move(latencies);
  }
  std::vector<std::pair<std::string, Recording>> ended;
  ended.reserve(recordings_.size());
  on_audio([&] {
    if (old && (!next ||
                next->graph.midi_signature() != old->graph.midi_signature())) {
      Io io(*old, recordings_);
      old->graph.panic(io);
    }
    if (old)
      for (const auto &[id, binding] : old->sources) {
        const auto match = next ? next->sources.find(id) : old->sources.end();
        if (!next || match == next->sources.end() ||
            match->second.stream != binding.stream)
          binding.stream->audio_stop();
      }
    if (next && old)
      next->graph.adopt_state(old->graph);
    for (auto it = recordings_.begin(); it != recordings_.end();) {
      const bool keep =
          next && old && old->graph.profile_id() == next->graph.profile_id() &&
          std::any_of(next->graph.nodes().begin(), next->graph.nodes().end(),
                      [&](const GraphNode &n) {
                        return n.id == it->first &&
                               n.kind == GraphNode::Kind::recorder &&
                               n.inputs == it->second.channels;
                      });
      if (keep)
        ++it;
      else {
        ended.emplace_back(it->first, std::move(it->second));
        it = recordings_.erase(it);
      }
    }
    plan_ = next;
  });
  // Device teardown and WAV finalization occur on the command thread.
  for (auto &[id, rec] : ended) {
    rec.writer->finish();
    completed_.push_back(recording_json(id, rec, true));
  }
  if (completed_.size() > 100)
    completed_.erase(completed_.begin(), completed_.end() - 100);
  return {{"active", bool(next)},
          {"profileId", next ? next->graph.profile_id() : ""},
          {"sourceErrors", next ? next->errors : Json::object()}};
}
Json GraphRuntime::recording_json(const std::string &id, const Recording &rec,
                                  bool complete) const {
  auto file = rec.file.u8string();
  Json files=Json::array();
  for(const auto& segment:rec.writer->files()) {auto path=segment.u8string();files.push_back(std::string(path.begin(),path.end()));}
  return {{"nodeId", id},
          {"file", std::string(file.begin(), file.end())},
          {"files", files},
          {"frames", rec.writer->frames()},
          {"ms", rec.writer->frames() / 48},
          {"channels", rec.channels},
          {"rate", 48000},
          {"complete", complete},
          {"error", rec.writer->error()}};
}
Json GraphRuntime::midi_send(const Json& params) {
  const auto& data=params.at("bytes");
  if(!data.is_array() || data.empty() || data.size()>65536)throw std::runtime_error("MIDI bytes must contain 1..65536 bytes");
  std::vector<uint8_t> bytes;bytes.reserve(data.size());
  for(const auto& value:data) {if(!value.is_number_integer() || value.get<int64_t>()<0 || value.get<int64_t>()>255)throw std::runtime_error("invalid MIDI byte");bytes.push_back(value.get<uint8_t>());}
  const auto status=bytes[0];
  if(status==0xf0) {
    if(bytes.size()<2 || bytes.back()!=0xf7)throw std::runtime_error("SysEx requires F0 ... F7 framing");
    for(size_t i=1;i+1<bytes.size();++i)if(bytes[i]>=128)throw std::runtime_error("SysEx payload must be 7-bit");
  }else {
    const size_t count=status<0x80 || status==0xf4 || status==0xf5 || status==0xf7 || status==0xf9 || status==0xfd ? 0 : status<0xc0 ? 3 : status<0xe0 ? 2 : status<0xf0 ? 3 : status==0xf1 || status==0xf3 ? 2 : status==0xf2 ? 3 : 1;
    if(bytes.size()!=count)throw std::runtime_error("invalid short MIDI message length/status");
    for(size_t i=1;i<bytes.size();++i)if(bytes[i]>=128)throw std::runtime_error("MIDI data must be 7-bit");
  }
  const auto id=params.at("nodeId").get<std::string>();std::lock_guard guard(lock_);
  const bool accepted=plan_ && (status==0xf0 ? plan_->graph.sysex(id,bytes.data(),bytes.size()) : plan_->graph.note(id,{0,status,bytes.size()>1 ? bytes[1] : uint8_t{0},bytes.size()>2 ? bytes[2] : uint8_t{0}}));
  if(!accepted)throw std::runtime_error("MIDI keyboard is not active or its queue is full");
  return {{"accepted",true},{"bytes",bytes.size()}};
}
Json GraphRuntime::midi_note(const Json &params) {
  const int note = params.value("note", 60),
            velocity = params.value("velocity", 100);
  if (note < 0 || note > 127 || velocity < 0 || velocity > 127)
    throw std::runtime_error("MIDI note and velocity must be 0..127");
  const auto id = params.at("nodeId").get<std::string>();
  std::lock_guard guard(lock_);
  if (!plan_ ||
      !plan_->graph.note(
          id, {0, static_cast<uint8_t>(params.value("on", true) ? 0x90 : 0x80),
               static_cast<uint8_t>(note), static_cast<uint8_t>(velocity)}))
    throw std::runtime_error(
        "MIDI keyboard is not active or its queue is full");
  return {{"accepted", true}};
}
Json GraphRuntime::plugin_command(const std::string &id,
                                  const std::string &method,
                                  const Json &params) {
  std::lock_guard guard(lock_);
  if (plan_) {
    const auto entry = plan_->sources.find(id);
    if (entry != plan_->sources.end()) {
      auto result = entry->second.stream->command(method, params);
      if (method == "plugin.state") {
        entry->second.saved_state = result.value("state", std::string());
        entry->second.saved_revision = entry->second.stream->status().value("parameterRevision",uint64_t{0});
      }
      return result;
    }
  }
  throw std::runtime_error("plugin must belong to the active graph");
}
Json GraphRuntime::record_start(const std::string &id,
                                const std::filesystem::path &file) {
  size_t channels = 0;
  {
    std::lock_guard guard(lock_);
    if (recordings_.contains(id))
      throw std::runtime_error("recorder is already running");
    if (plan_)
      for (const auto &node : plan_->graph.nodes())
        if (node.id == id && node.kind == GraphNode::Kind::recorder)
          channels = node.inputs;
  }
  if (channels == 0)
    throw std::runtime_error("recorder must belong to the active audio graph");
  Recording rec{std::make_shared<AsyncRecorder>(file, channels), file,
                channels};
  recording_faults_.erase(id);
  {
    std::lock_guard guard(lock_);
    recordings_.emplace(id, rec);
  }
  return recording_json(id, rec, false);
}
Json GraphRuntime::record_stop(const std::string &id) {
  Recording rec;
  {
    std::lock_guard guard(lock_);
    const auto found = recordings_.find(id);
    if (found == recordings_.end())
      throw std::runtime_error("recorder is not running");
    rec = std::move(found->second);
    recordings_.erase(found);
  }
  rec.writer->finish();
  auto result = recording_json(id, rec, true);
  completed_.push_back(result);
  if (rec.writer->failed())
    recording_faults_[id] = rec.writer->error() + "; valid file: " +
                            result["file"].get<std::string>();
  if (completed_.size() > 100)
    completed_.erase(completed_.begin(), completed_.end() - 100);
  return result;
}
Json GraphRuntime::status() {
  // Detach failed writers before publishing status, so the UI never presents
  // a stopped/full-disk recording as still recording successfully.
  std::vector<std::string> failed;
  for (const auto &[id, rec] : recordings_)
    if (rec.writer->failed())
      failed.push_back(id);
  for (const auto &id : failed)
    record_stop(id);
  std::shared_ptr<Plan> plan;
  {
    std::lock_guard guard(lock_);
    plan = plan_;
  }
  if (plan) {
    bool changed = false;
    for (const auto &[id, binding] : plan->sources)
      if (binding.stream->status().value("latencyFrames", size_t{0}) !=
          plan->latencies[id])
        changed = true;
    if (changed) {
      set(plan->profile);
      std::lock_guard guard(lock_);
      plan = plan_;
    }
  }
  struct Meter {
    std::array<float, 64> in{}, out{};
    int step = -1;
    bool playing = false;
    uint64_t midi_dropped = 0;
  };
  std::vector<Meter> meters(plan ? plan->graph.nodes().size() : 0);
  std::unordered_map<std::string, Recording> records;
  {
    std::lock_guard guard(lock_);
    // The command thread serializes set/status; graph processing can proceed
    // while the copied fixed-size meters are encoded below.
    if (plan)
      for (size_t i = 0; i < meters.size(); ++i) {
        const auto &n = plan->graph.nodes()[i];
        meters[i].in = n.input_rms;
        meters[i].out = n.output_rms;
        meters[i].step = n.step;
        meters[i].playing = n.playing && !n.muted;
        meters[i].midi_dropped = n.notes.dropped + n.pending.dropped;
      }
    records = recordings_;
  }
  Json result = {{"active", bool(plan)},
                 {"quanta", quanta_.load()},
                 {"lateQuanta", late_quanta_.load()},
                 {"levels", Json::object()},
                 {"sourceErrors", plan ? plan->errors : Json::object()},
                 {"streams", Json::object()},
                 {"recordings", Json::array()},
                 {"completed", completed_}};
  if (plan) {
    auto &nodes = result["levels"][plan->graph.profile_id()]["nodes"];
    nodes = Json::object();
    for (size_t i = 0; i < meters.size(); ++i) {
      const auto &node = plan->graph.nodes()[i];
      const auto &meter = meters[i];
      Json in = Json::array(), out = Json::array();
      float max_in = 0, max_out = 0;
      // Sources meter the signal before gain/mute even though they have
      // no graph input ports. Keep the wire-format meters consistent
      // with AudioGraph::levels() and the canvas's source meter.
      for (size_t c = 0; c < (node.source() ? node.channels : node.inputs);
           ++c) {
        in.push_back(meter.in[c]);
        max_in = std::max(max_in, meter.in[c]);
      }
      for (size_t c = 0; c < node.channels; ++c) {
        out.push_back(meter.out[c]);
        max_out = std::max(max_out, meter.out[c]);
      }
      nodes[node.id] = {
          {"in", max_in}, {"out", max_out}, {"inCh", in}, {"outCh", out}};
      if (node.kind == GraphNode::Kind::seq)
        result["levels"]["__seq"][node.id] = {{"step", meter.step},
                                              {"playing", meter.playing}};
      if (meter.midi_dropped)
        result["sourceErrors"][node.id] =
            "MIDI queue overflow: " + std::to_string(meter.midi_dropped);
      if (!node.block_id.empty()) {
        auto &block = nodes[node.block_id];
        if (block.is_null())
          block = Json::object();
        block["in"] = std::max(block.value("in", 0.0f), max_in);
        block["out"] = std::max(block.value("out", 0.0f), max_out);
        block["inCh"] = {block["in"]};
        block["outCh"] = {block["out"]};
      }
    }
    for (bool render : {false, true})
      for (const auto &[id, binding] : render ? plan->outputs : plan->sources) {
        auto state = binding.stream->status();
        result["streams"][id][render ? "render" : "capture"] = state;
        if (!state.value("error", std::string()).empty())
          result["sourceErrors"][id] = state["error"];
      }
  }
  for (const auto &[id, error] : recording_faults_.items())
    result["sourceErrors"][id] = error;
  for (const auto &[id, rec] : records)
    result["recordings"].push_back(recording_json(id, rec, false));
  return result;
}
void GraphRuntime::shutdown() {
  if (!stopping_.load())
    set(Json());
  stopping_.store(true);
  if (worker_.joinable())
    worker_.join();
}
} // namespace sonicanvas
