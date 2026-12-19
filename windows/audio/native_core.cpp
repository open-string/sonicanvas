// SPDX-License-Identifier: MIT
#include "audio_stream.hpp"
#include "core_protocol.hpp"
#include "discovery.hpp"
#include "plugin_host.hpp"
#include "platform.hpp"
#include "separator_stream.hpp"
#include <cstdio>
#include <io.h>
#include <windows.h>
#ifdef SONICANVAS_HAVE_SPRIME
#include "srf_stream.h"
#endif
namespace sonicanvas::win {
Json midi_devices();
Json app_route(const std::string &, const Json &);
Json device_control(const std::string &, const Json &);
Json ambient_levels();
Json app_icon(const Json&);
std::shared_ptr<GraphStream> make_midi(const GraphNode &, bool);
std::shared_ptr<GraphStream> make_media_player(const GraphNode &node);
namespace {
class Stream final : public GraphStream {
public:
  Stream(const GraphNode &node, bool render) {
    const auto &ref = node.reference;
    if (render) {
      const std::string id =
          ref.value("renderEndpointId",
                    ref.value("endpointId", ref.value("id", std::string())));
      if (id.empty())
        throw std::runtime_error(
            "output must bind to an explicit Windows endpoint");
      audio_ = std::make_unique<AudioStream>(wide(id), node.channels);
    } else {
      CaptureOptions options;
      if (node.kind == GraphNode::Kind::application) {
        if (ref.value("muteOriginal", false) &&
            !ref.value("takeoverReady", false))
          throw std::runtime_error(
              ref.value("takeoverError",
                        std::string("original sound takeover is not ready")));
        options.kind = CaptureKind::process;
        options.pid = resolve_process(ref);
        identity_ = process_identity(options.pid);
      } else if (node.kind == GraphNode::Kind::system) {
        // Excluding our process tree also excludes our render clients,
        // avoiding a feedback loop when monitoring system capture.
        options.kind = CaptureKind::process;
        options.pid = GetCurrentProcessId();
        options.exclude_tree = true;
      } else if (node.kind == GraphNode::Kind::input ||
                 node.kind == GraphNode::Kind::soundcard) {
        options.kind = CaptureKind::input;
        options.endpoint = wide(
            ref.value("captureEndpointId",
                      ref.value("endpointId", ref.value("id", std::string()))));
        if (options.endpoint.empty())
          throw std::runtime_error(
              "input must bind to an explicit Windows endpoint");
      } else
        throw std::runtime_error(
            "stream source is not implemented in this build");
      audio_ = std::make_unique<AudioStream>(options, node.channels);
    }
  }
  void read(float *data, size_t count) noexcept override {
    audio_->read(data, count);
  }
  void write(const float *data, size_t count) noexcept override {
    audio_->write(data, count);
  }
  Json status() const override {
    auto s = audio_->stats();
    if (identity_.is_object())
      try {
        const auto current = process_identity(identity_["pid"].get<uint32_t>());
        if (current["processCreatedAt"] != identity_["processCreatedAt"]) {
          s.running = false;
          s.error = "application process was replaced; waiting to rebind";
        }
      } catch (...) {
        s.running = false;
        s.error = "application exited; waiting for its audio session to return";
      }
    return {{"running", s.running},
            {"frames", s.frames},
            {"underruns", s.underruns},
            {"overflows", s.overflows},
            {"discontinuities", s.discontinuities},
            {"error", s.error},
            {"clockCorrectionPpm", s.clock_ppm},
            {"bufferedFrames", s.buffered_frames},
            {"clockRecoveries", s.clock_recoveries}};
  }

private:
  std::unique_ptr<AudioStream> audio_;
  Json identity_;
};
} // namespace
int run_native_core() {
  // Reserve the protocol pipe before loading plugins. C/C++/Win32 stdout
  // from a plugin becomes diagnostic stderr and cannot corrupt JSON replies.
  HANDLE duplicate = nullptr;
  check_win(DuplicateHandle(GetCurrentProcess(),
                            GetStdHandle(STD_OUTPUT_HANDLE),
                            GetCurrentProcess(), &duplicate, 0, FALSE,
                            DUPLICATE_SAME_ACCESS),
            "reserve native protocol pipe");
  Handle protocol(duplicate);
  if (_dup2(_fileno(stderr), _fileno(stdout)) != 0)
    throw std::runtime_error("cannot redirect plugin stdout");
  check_win(SetStdHandle(STD_OUTPUT_HANDLE, GetStdHandle(STD_ERROR_HANDLE)),
            "redirect plugin standard output");
  GraphRuntime runtime(
      [](const GraphNode &node, bool render) -> std::shared_ptr<GraphStream> {
        if (node.kind == GraphNode::Kind::plugin)
          return make_plugin(node);
        if (node.kind == GraphNode::Kind::midi ||
            node.kind == GraphNode::Kind::midiout)
          return make_midi(node, render);
        if (node.kind == GraphNode::Kind::player)
          return make_media_player(node);
        if (node.kind == GraphNode::Kind::separator)
          return make_separator(node);
        return std::make_shared<Stream>(node, render);
      });
  return core_protocol(
      runtime,
      [](const std::string &method, const Json &params) -> Json {
        if(method=="core.compatibility")return probe_process_loopback();
        if (method == "core.hello") {
          Json sep = {{"presets", {"balanced", "lowlat", "eco", "saver", "quality",
                                   "b-balanced", "b-quality", "b-hiq", "scnet"}},
                      {"default", "balanced"}};
#ifdef SONICANVAS_HAVE_SPRIME
          char gpu_name[256] = {0};
          if (srf_stream_discrete_gpu(gpu_name, sizeof gpu_name) != 1) {
            sep = {{"presets", {"saver", "eco"}},
                   {"default", "saver"}};
          }
#endif
          return {{"name", "sc-audio-win"},  {"protocol", 1},
                  {"platform", "windows"},   {"audioGraph", true},
                  {"processLoopback", true}, {"ownedCableSupport", true},
                  {"operatingSystem", platform_info()},
                  {"separator", sep},
                  {"rate", 48000},           {"quantum", 480}};
        }
        if (method.starts_with("app.route."))
          return app_route(method, params);
        if(method=="device.control" || method=="system.defaults" || method=="system.setDefault")return device_control(method,params);
        if (method == "midi.list")
          return midi_devices();
        if (method == "core.devices")
          return physical_devices();
        if (method == "core.processes")
          return audio_processes();
        if(method=="core.ambient")return ambient_levels();
        if(method=="app.icon")return app_icon(params);
        throw std::runtime_error("unknown native method: " + method);
      },
      [&](const std::string &text) {
        size_t offset = 0;
        while (offset < text.size()) {
          DWORD written = 0;
          check_win(WriteFile(protocol.get(), text.data() + offset,
                              static_cast<DWORD>(text.size() - offset),
                              &written, nullptr),
                    "write native response");
          if (!written)
            throw std::runtime_error("native response pipe closed");
          offset += written;
        }
      });
}
} // namespace sonicanvas::win
