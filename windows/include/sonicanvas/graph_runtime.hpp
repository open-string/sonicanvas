// SPDX-License-Identifier: MIT
#pragma once
#include <sonicanvas/audio_graph.hpp>
#include <sonicanvas/async_recorder.hpp>
#include <atomic>
#include <functional>
#include <memory>
#include <mutex>
#include <thread>
#include <condition_variable>

namespace sonicanvas {
class GraphStream {
public:
    virtual ~GraphStream()=default;
    virtual void read(float* data,size_t frames) noexcept=0;
    virtual void write(const float* data,size_t frames) noexcept=0;
    virtual Json status() const=0;
    virtual void midi_read(MidiBatch&) noexcept {}
    virtual void midi_write(const MidiBatch&) noexcept {}
    virtual void process(const GraphNode&,const float*,float*,size_t,const MidiBatch&) noexcept {}
    virtual void separator(const GraphNode&,const float*,float*,size_t) noexcept {}
    virtual void audio_stop() noexcept {}
    virtual Json command(const std::string&,const Json&) { throw std::runtime_error("unsupported stream command"); }
};
using StreamFactory=std::function<std::shared_ptr<GraphStream>(const GraphNode&,bool)>;

// Commands are serialized by the control thread. One processing thread owns
// the graph buffers; graph/recorder swaps occur between complete quanta.
class GraphRuntime final {
public:
    explicit GraphRuntime(StreamFactory factory);
    ~GraphRuntime();
    Json set(const Json& profile);
    Json status();
    Json midi_note(const Json& params);
    Json midi_send(const Json& params);
    Json plugin_command(const std::string& id,const std::string& method,const Json& params);
    Json record_start(const std::string& node,const std::filesystem::path& file);
    Json record_stop(const std::string& node);
    void shutdown();
private:
    struct Plan;
    struct Recording {
        std::shared_ptr<AsyncRecorder> writer;
        std::filesystem::path file;
        size_t channels;
    };
    struct Io;
    StreamFactory factory_;
    std::shared_ptr<Plan> plan_;
    std::unordered_map<std::string,Recording> recordings_;
    Json completed_=Json::array();
    Json recording_faults_=Json::object();
    std::mutex lock_;
    std::atomic_bool stopping_{false};
    std::atomic<uint64_t> quanta_{0},late_quanta_{0};
    std::condition_variable audio_done_;
    std::function<void()>* audio_action_=nullptr;
    std::thread worker_; // Start only after every field accessed by run() exists.
    void on_audio(std::function<void()> action);
    void run();
    Json recording_json(const std::string& id,const Recording& record,bool complete) const;
};
} // namespace sonicanvas
