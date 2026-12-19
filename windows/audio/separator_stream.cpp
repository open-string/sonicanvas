// SPDX-License-Identifier: MIT
#include "separator_stream.hpp"
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <mutex>
#include <stdexcept>
#include <string>
#include <utility>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#endif

#ifdef SONICANVAS_HAVE_SPRIME
#include "srf_stream.h"
#ifdef _WIN32
#include <mmsystem.h>
#endif
#endif

namespace sonicanvas::win {
namespace {

bool env_nonempty(const char* name, std::string& out) {
  const char* v = std::getenv(name);
  if (!v || !*v) return false;
  out = v;
  return true;
}

std::filesystem::path exe_dir() {
#ifdef _WIN32
  std::wstring buf(32768, L'\0');
  const DWORD len = GetModuleFileNameW(nullptr, buf.data(), static_cast<DWORD>(buf.size()));
  if (len > 0 && len < buf.size()) {
    buf.resize(len);
    return std::filesystem::path(buf).parent_path();
  }
#endif
  std::error_code ec;
  const auto cwd = std::filesystem::current_path(ec);
  return ec ? std::filesystem::path(".") : cwd;
}

bool valid_weight_file(const std::filesystem::path& p) {
  std::error_code ec;
  if (!std::filesystem::is_regular_file(p, ec) || ec) return false;
  const auto sz = std::filesystem::file_size(p, ec);
  // Skip Git LFS pointer stubs (e.g. 130-byte text placeholders in native/models/).
  return !ec && sz >= 1024;
}

std::filesystem::path locate_weights(const std::string& filename) {
  const char* env_key = "SONICANVAS_SPRIME_GGUF";
  if (filename == "subroformer-perceptual-q8_0.gguf")
    env_key = "SONICANVAS_SUBROB_GGUF";
  else if (filename == "scnet_plain_t80_f32.gguf")
    env_key = "SONICANVAS_SCNET_GGUF";

  std::string from_env;
  if (env_nonempty(env_key, from_env)) {
    std::filesystem::path p(from_env);
    if (valid_weight_file(p)) return p;
  }

  const auto base = exe_dir();
  std::vector<std::filesystem::path> candidates = {
      base / "models" / filename,
      base / ".." / "Resources" / "models" / filename,
      base / "native" / "models" / filename,
  };
  auto dir = base;
  for (int depth = 0; depth < 6; ++depth) {
    candidates.push_back(dir / "native" / "models" / filename);
    candidates.push_back(dir / "models" / filename);
    candidates.push_back(dir / "separatit" / "models" / filename);
    const auto parent = dir.parent_path();
    if (parent.empty() || parent == dir) break;
    dir = parent;
  }
  candidates.emplace_back(std::filesystem::path("C:/Users/Yihui/lab/separatit/models") / filename);

  for (const auto& c : candidates) {
    if (valid_weight_file(c)) return c.lexically_normal();
  }
  return {};
}

struct PresetSpec {
  std::string name;
  std::string weights;
  int s = 2, a = 1, r = 7;
  bool original_base = false;
  bool scnet = false;
};

PresetSpec resolve_preset(const std::string& raw) {
  if (raw == "lowlat") return {"lowlat", "sprime_v2_f16.gguf", 1, 1, 7, false, false};
  if (raw == "eco") return {"eco", "sprime_v2_f16.gguf", 6, 1, 9, false, false};
  if (raw == "saver") return {"saver", "sprime_v2_f16.gguf", 10, 1, 11, false, false};
  if (raw == "quality") return {"quality", "sprime_v2_f16.gguf", 3, 2, 7, false, false};
  if (raw == "b-balanced") return {"b-balanced", "subroformer-perceptual-q8_0.gguf", 2, 1, 7, false, false};
  if (raw == "b-quality") return {"b-quality", "subroformer-perceptual-q8_0.gguf", 3, 2, 7, false, false};
  if (raw == "b-hiq") return {"b-hiq", "subroformer-perceptual-q8_0.gguf", 6, 2, 8, true, false};
  if (raw == "scnet") return {"scnet", "scnet_plain_t80_f32.gguf", 6, 1, 9, false, true};
  return {"balanced", "sprime_v2_f16.gguf", 2, 1, 7, false, false};
}

#ifdef SONICANVAS_HAVE_SPRIME
srf_stream* open_with_backend(const PresetSpec& spec, const std::string& weights_utf8,
                              const char* backend, char* err, size_t err_len) {
  if (spec.scnet) {
    return srf_stream_open_scnet(weights_utf8.c_str(), 0, err, err_len);
  }
  if (spec.original_base) {
    return srf_stream_open_original_base(weights_utf8.c_str(), backend, err, err_len);
  }
  if (spec.name == "balanced") {
    return srf_stream_open_sprime_tier(weights_utf8.c_str(), SRF_TIER_LOW_LATENCY,
                                       backend, err, err_len);
  }
  return srf_stream_open(weights_utf8.c_str(), spec.s, spec.a, spec.r, 50, 12,
                         62.0, 16.0, backend, 0, err, err_len);
}
#endif

class SeparatorStream final : public GraphStream {
public:
  explicit SeparatorStream(const GraphNode& node)
      : preset_(resolve_preset(node.parameters.value("sepPreset", std::string("balanced")))) {
#ifdef SONICANVAS_HAVE_SPRIME
    disable_power_throttling();
    static std::once_flag timer_once;
    std::call_once(timer_once, [] { timeBeginPeriod(1); });

    const auto weights = locate_weights(preset_.weights);
    if (weights.empty()) {
      startup_error_ = "separator weights missing: " + preset_.weights;
      std::fprintf(stderr, "sc-audio-win: %s\n", startup_error_.c_str());
      return;
    }
    const std::u8string u8 = weights.u8string();
    const std::string weights_utf8(u8.begin(), u8.end());

    std::string forced_backend;
    const bool has_forced = env_nonempty("SRF_SEPARATOR_BACKEND", forced_backend);
    std::string primary = forced_backend;
    if (!has_forced) {
      char gpu_name[256] = {0};
      if (srf_stream_discrete_gpu(gpu_name, sizeof gpu_name) == 1) {
        primary = "gpu";
      } else {
        std::string vk_dev;
        if (env_nonempty("GGML_VK_DEVICE", vk_dev))
          primary = "dev:" + vk_dev;
        else
          primary = "dev:Vulkan0";
      }
    }

    char err[512] = {0};
    srf_stream* handle = open_with_backend(preset_, weights_utf8, primary.c_str(), err, sizeof err);
    if (!handle && !has_forced && primary != "cpu") {
      std::fprintf(stderr, "sc-audio-win: separator backend '%s' unavailable (%s); falling back to cpu\n",
                   primary.c_str(), err);
      err[0] = '\0';
      primary = "cpu";
      handle = open_with_backend(preset_, weights_utf8, primary.c_str(), err, sizeof err);
    }

    if (!handle) {
      startup_error_ = std::string("separator open failed: ") + err;
      std::fprintf(stderr, "sc-audio-win: %s\n", startup_error_.c_str());
      return;
    }

    handle_ = handle;
    backend_ = primary;
    delay_frames_ = std::max(0, srf_stream_delay_samples(handle_));
    if (const char* dev = srf_stream_device(handle_)) device_ = dev;
    peak_bytes_ = srf_stream_peak_model_bytes(handle_);
    stage_l_.assign(graph_quantum, 0.0f);
    stage_r_.assign(graph_quantum, 0.0f);
    stage_out_.assign(static_cast<size_t>(8) * graph_quantum, 0.0f);
    std::fprintf(stderr,
                 "sc-audio-win: separator opened preset=%s backend=%s device='%s' delay=%dms (%d samples)\n",
                 preset_.name.c_str(), backend_.c_str(), device_.c_str(),
                 delay_frames_ * 1000 / 48000, delay_frames_);
#else
    startup_error_ = "separator runtime is not compiled into this build";
#endif
  }

  ~SeparatorStream() override { close_handle(); }

  void read(float*, size_t) noexcept override {}
  void write(const float*, size_t) noexcept override {}

  void separator(const GraphNode& node, const float* in, float* out,
                 size_t frames) noexcept override {
    if (frames == 0 || !out) return;
    const size_t in_ch = std::max<size_t>(1, node.inputs);
    const size_t out_ch = std::max<size_t>(1, node.channels);
    const size_t stems = std::min<size_t>(out_ch, 4);

#ifdef SONICANVAS_HAVE_SPRIME
    std::lock_guard<std::mutex> lock(mu_);
    if (handle_ && !failed_ && frames <= stage_l_.size()) {
      for (size_t f = 0; f < frames; ++f) {
        const float l = in ? in[f * in_ch] : 0.0f;
        const float r = (in && in_ch >= 2) ? in[f * in_ch + 1] : l;
        stage_l_[f] = l;
        stage_r_[f] = r;
      }
      if (srf_stream_process(handle_, stage_l_.data(), stage_r_.data(),
                             static_cast<int>(frames), stage_out_.data()) == 0) {
        for (size_t f = 0; f < frames; ++f) {
          const size_t base = f * out_ch;
          for (size_t st = 0; st < stems; ++st) {
            const float l = stage_out_[(st * 2) * frames + f];
            const float r = stage_out_[(st * 2 + 1) * frames + f];
            const float y = (l + r) * 0.5f;
            out[base + st] = std::isfinite(y) ? y : 0.0f;
          }
          for (size_t st = stems; st < out_ch; ++st) out[base + st] = 0.0f;
        }
        return;
      }
      failed_ = true;
    }
#endif

    // Fallback passthrough (matches macOS sc-audio.swift): stem 0 = 0.5*(L+R), other stems silent.
    for (size_t f = 0; f < frames; ++f) {
      const size_t base = f * out_ch;
      for (size_t st = 0; st < out_ch; ++st) out[base + st] = 0.0f;
      if (in) {
        const float l = in[f * in_ch];
        const float r = in_ch >= 2 ? in[f * in_ch + 1] : l;
        const float y = (l + r) * 0.5f;
        out[base] = std::isfinite(y) ? y : 0.0f;
      }
    }
  }

  void audio_stop() noexcept override { close_handle(); }

  Json status() const override {
    Json info = {
        {"running", !failed_.load()},
        {"latencyFrames", handle_ ? delay_frames_ : 0},
        {"preset", preset_.name},
        {"backend", backend_},
        {"device", device_},
        {"peakModelBytes", peak_bytes_},
    };
#ifdef SONICANVAS_HAVE_SPRIME
    srf_stream* h = nullptr;
    {
      std::lock_guard<std::mutex> lock(mu_);
      h = handle_;
    }
    if (h) {
      if (const char* err = srf_stream_error(h); err && *err)
        info["error"] = std::string(err);
      else if (!startup_error_.empty())
        info["error"] = startup_error_;
      info["starved"] = srf_stream_starved(h);
      info["stepMsP95"] = srf_stream_step_ms_p95(h);
      info["steps"] = srf_stream_steps(h);
      srf_step_profile prof{};
      if (srf_stream_p95_profile(h, &prof)) {
        info["p95Profile"] = {
            {"analysisMs", prof.analysis_ms},
            {"prepareMs", prof.prepare_ms},
            {"graphMs", prof.compute_ms},
            {"readbackMs", prof.readback_ms},
            {"masksMs", prof.masks_ms},
            {"synthesisMs", prof.synthesis_ms},
        };
      }
    } else if (failed_.load()) {
      info["error"] = "separator stream failed";
    } else {
      info["error"] = startup_error_;
    }
#else
    info["error"] = startup_error_;
#endif
    return info;
  }

private:
#ifdef _WIN32
  static void disable_power_throttling() noexcept {
    using SetProcInfoFn = BOOL(WINAPI*)(HANDLE, PROCESS_INFORMATION_CLASS, LPVOID, DWORD);
    if (HMODULE k32 = GetModuleHandleW(L"kernel32.dll")) {
      if (auto fn = reinterpret_cast<SetProcInfoFn>(
              GetProcAddress(k32, "SetProcessInformation"))) {
        PROCESS_POWER_THROTTLING_STATE state{};
        state.Version = PROCESS_POWER_THROTTLING_CURRENT_VERSION;
        state.ControlMask = PROCESS_POWER_THROTTLING_EXECUTION_SPEED;
        state.StateMask = 0;
        fn(GetCurrentProcess(), ProcessPowerThrottling, &state, sizeof state);
      }
    }
  }
#endif

  void close_handle() noexcept {
#ifdef SONICANVAS_HAVE_SPRIME
    srf_stream* h = nullptr;
    {
      std::lock_guard<std::mutex> lock(mu_);
      h = std::exchange(handle_, nullptr);
    }
    if (h) srf_stream_close(h);
#endif
  }

  PresetSpec preset_;
  std::string backend_ = "none";
  std::string device_;
  std::string startup_error_;
  int delay_frames_ = 0;
  unsigned long long peak_bytes_ = 0;
  std::atomic<bool> failed_{false};
#ifdef SONICANVAS_HAVE_SPRIME
  mutable std::mutex mu_;
  srf_stream* handle_ = nullptr;
  std::vector<float> stage_l_, stage_r_, stage_out_;
#endif
};

} // namespace

std::shared_ptr<GraphStream> make_separator(const GraphNode& node) {
  return std::make_shared<SeparatorStream>(node);
}

} // namespace sonicanvas::win
