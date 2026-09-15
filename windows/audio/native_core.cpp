// SPDX-License-Identifier: MIT
#include "core_protocol.hpp"
#include "audio_stream.hpp"
#include "discovery.hpp"
#include "plugin_host.hpp"
#include <windows.h>
namespace sonicanvas::win {
Json midi_devices();
Json app_route(const std::string&,const Json&);
std::shared_ptr<GraphStream> make_midi(const GraphNode&,bool);
std::shared_ptr<GraphStream> make_media_player(const GraphNode& node);
namespace {
class Stream final : public GraphStream {
public:
    Stream(const GraphNode& node,bool render) {
        const auto& ref=node.reference;
        if(render) {
            const std::string id=ref.value("renderEndpointId",ref.value("endpointId",ref.value("id",std::string())));
            if(id.empty())throw std::runtime_error("output must bind to an explicit Windows endpoint");
            audio_=std::make_unique<AudioStream>(wide(id),node.channels);
        } else {
            CaptureOptions options;
            if(node.kind==GraphNode::Kind::application) {
                if(ref.value("muteOriginal",false) && !ref.value("takeoverReady",false))throw std::runtime_error(ref.value("takeoverError",std::string("original sound takeover is not ready")));
                options.kind=CaptureKind::process;options.pid=resolve_process(ref);identity_=process_identity(options.pid);
            } else if(node.kind==GraphNode::Kind::system) {
                // Excluding our process tree also excludes our render clients,
                // avoiding a feedback loop when monitoring system capture.
                options.kind=CaptureKind::process;options.pid=GetCurrentProcessId();options.exclude_tree=true;
            } else if(node.kind==GraphNode::Kind::input || node.kind==GraphNode::Kind::soundcard) {
                options.kind=CaptureKind::input;options.endpoint=wide(ref.value("captureEndpointId",ref.value("endpointId",ref.value("id",std::string()))));
                if(options.endpoint.empty())throw std::runtime_error("input must bind to an explicit Windows endpoint");
            } else throw std::runtime_error("stream source is not implemented in this build");
            audio_=std::make_unique<AudioStream>(options,node.channels);
        }
    }
    void read(float* data,size_t count) noexcept override { audio_->read(data,count); }
    void write(const float* data,size_t count) noexcept override { audio_->write(data,count); }
    Json status() const override {
        auto s=audio_->stats();
        if(identity_.is_object())try {
            const auto current=process_identity(identity_["pid"].get<uint32_t>());
            if(current["processCreatedAt"]!=identity_["processCreatedAt"]) { s.running=false;s.error="application process was replaced; waiting to rebind"; }
        } catch(...) { s.running=false;s.error="application exited; waiting for its audio session to return"; }
        return {{"running",s.running},{"frames",s.frames},{"underruns",s.underruns},{"overflows",s.overflows},{"discontinuities",s.discontinuities},{"error",s.error},{"clockCorrectionPpm",s.clock_ppm},{"bufferedFrames",s.buffered_frames},{"clockRecoveries",s.clock_recoveries}};
    }
private:
    std::unique_ptr<AudioStream> audio_;
    Json identity_;
};
}
int run_native_core() {
    GraphRuntime runtime([](const GraphNode& node,bool render)->std::shared_ptr<GraphStream>{if(node.kind==GraphNode::Kind::plugin)return make_plugin(node);if(node.kind==GraphNode::Kind::midi || node.kind==GraphNode::Kind::midiout)return make_midi(node,render);if(node.kind==GraphNode::Kind::player)return make_media_player(node);return std::make_shared<Stream>(node,render);});
    return core_protocol(runtime,[](const std::string& method,const Json& params)->Json {
        if(method=="core.hello")return {{"name","sc-audio-win"},{"protocol",1},{"platform","windows"},{"audioGraph",true},{"processLoopback",true},{"ownedCableSupport",true},{"rate",48000},{"quantum",480}};
        if(method.starts_with("app.route."))return app_route(method,params);
        if(method=="midi.list")return midi_devices();
        if(method=="core.devices")return physical_devices();
        if(method=="core.processes")return audio_processes();
        throw std::runtime_error("unknown native method: "+method);
    });
}
} // namespace sonicanvas::win
