// SPDX-License-Identifier: MIT
// Default policy ABI reference: EarTrumpet (MIT),
// c37a4ae0024ee4a1adeb9f5eb62e61e951ee929d. Endpoint gain/mute and meters use
// the public Windows Core Audio interfaces.
#include "discovery.hpp"
#include "win_support.hpp"
#include <chrono>
#include <cmath>
#include <endpointvolume.h>
#include <mmdeviceapi.h>
namespace sonicanvas::win {
namespace {
constexpr GUID meter_iid = {0xc02216f6,
                            0x8c67,
                            0x4b5b,
                            {0x9d, 0x00, 0xd0, 0x08, 0xe7, 0x3e, 0x00, 0x64}};
struct EndpointMeter : IUnknown {
  virtual HRESULT STDMETHODCALLTYPE GetPeakValue(float *) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetMeteringChannelCount(UINT *) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetChannelsPeakValues(UINT, float *) = 0;
  virtual HRESULT STDMETHODCALLTYPE QueryHardwareSupport(DWORD *) = 0;
};
struct DefaultPolicy : IUnknown {
#define RESERVED(n) virtual HRESULT STDMETHODCALLTYPE Reserved##n() = 0;
  RESERVED(0)
  RESERVED(1)
  RESERVED(2) RESERVED(3) RESERVED(4) RESERVED(5) RESERVED(6) RESERVED(7)
      RESERVED(8) RESERVED(9)
#undef RESERVED
          virtual HRESULT STDMETHODCALLTYPE
      SetDefaultEndpoint(PCWSTR, ERole) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetEndpointVisibility(PCWSTR, BOOL) = 0;
};
ComPtr<DefaultPolicy> policy() {
  constexpr GUID clsid = {0x870af99c,
                          0x171d,
                          0x4f9e,
                          {0xaf, 0x0d, 0xe6, 0x3d, 0xf4, 0x0c, 0x2b, 0xc9}};
  constexpr GUID iid = {0xf8679f50,
                        0x850a,
                        0x41cf,
                        {0x9c, 0x72, 0x43, 0x0f, 0x29, 0x02, 0x90, 0xc8}};
  ComPtr<DefaultPolicy> result;
  check(CoCreateInstance(clsid, nullptr, CLSCTX_ALL, iid,
                         reinterpret_cast<void **>(result.put())),
        "system default selection is unavailable");
  return result;
}
ComPtr<IMMDeviceEnumerator> devices() {
  ComPtr<IMMDeviceEnumerator> result;
  check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                         __uuidof(IMMDeviceEnumerator),
                         reinterpret_cast<void **>(result.put())),
        "open endpoint enumerator");
  return result;
}
Json defaults(IMMDeviceEnumerator *enumerator, EDataFlow flow) {
  Json result = Json::array();
  for (int i = 0; i < 3; ++i) {
    ComPtr<IMMDevice> device;
    std::string id;
    if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(
            flow, static_cast<ERole>(i), device.put()))) {
      LPWSTR value = nullptr;
      check(device->GetId(&value), "read default endpoint ID");
      id = utf8(value);
      CoTaskMemFree(value);
    }
    result.push_back(id);
  }
  return result;
}
} // namespace
bool default_selection_available() noexcept {
  try {
    auto p = policy();
    return true;
  } catch (...) {
    return false;
  }
}
Json endpoint_control(IMMDevice *device) {
  ComPtr<IAudioEndpointVolume> volume;
  Json result = {{"volume", nullptr}, {"mute", nullptr}, {"canControl", false}};
  if (SUCCEEDED(device->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL,
                                 nullptr,
                                 reinterpret_cast<void **>(volume.put())))) {
    float level = 0;
    BOOL muted = FALSE;
    if (SUCCEEDED(volume->GetMasterVolumeLevelScalar(&level)))
      result["volume"] = level;
    if (SUCCEEDED(volume->GetMute(&muted)))
      result["mute"] = muted != FALSE;
    result["canControl"] = true;
  }
  return result;
}
Json ambient_levels() {
  struct Monitor {
    Apartment apartment;
    std::map<std::string, ComPtr<EndpointMeter>> meters;
    std::chrono::steady_clock::time_point refresh{};
  };
  static Monitor monitor;
  if (std::chrono::steady_clock::now() >= monitor.refresh) {
    monitor.refresh =
        std::chrono::steady_clock::now() + std::chrono::seconds(5);
    monitor.meters.clear();
    auto enumerator = devices();
    ComPtr<IMMDeviceCollection> endpoints;
    check(enumerator->EnumAudioEndpoints(eAll, DEVICE_STATE_ACTIVE,
                                         endpoints.put()),
          "enumerate passive meters");
    UINT count = 0;
    check(endpoints->GetCount(&count), "count passive meters");
    for (UINT i = 0; i < count; ++i) {
      ComPtr<IMMDevice> device;
      ComPtr<EndpointMeter> meter;
      if (FAILED(endpoints->Item(i, device.put())) ||
          FAILED(device->Activate(meter_iid, CLSCTX_ALL, nullptr,
                                  reinterpret_cast<void **>(meter.put()))))
        continue;
      LPWSTR value = nullptr;
      if (FAILED(device->GetId(&value)))
        continue;
      auto id = utf8(value);
      CoTaskMemFree(value);
      monitor.meters.emplace(id, std::move(meter));
    }
  }
  Json result = Json::object();
  for (auto &[id, meter] : monitor.meters) {
    float peak = 0;
    UINT channels = 0;
    if (FAILED(meter->GetPeakValue(&peak)) ||
        FAILED(meter->GetMeteringChannelCount(&channels)) || channels > 64)
      continue;
    std::vector<float> values(channels);
    if (channels &&
        FAILED(meter->GetChannelsPeakValues(channels, values.data())))
      continue;
    // rms is the existing canvas meter key. Declare the actual measurement
    // so diagnostics never mistake Windows' passive peak for computed RMS.
    result[id] = {
        {"rms", peak}, {"peak", peak}, {"ch", values}, {"measurement", "peak"}};
  }
  return result;
}
Json device_control(const std::string &method, const Json &params) {
  Apartment apartment;
  auto enumerator = devices();
  const auto scope = params.at("scope").get<std::string>();
  if (scope != "input" && scope != "output")
    throw std::runtime_error("scope must be input or output");
  const EDataFlow flow = scope == "input" ? eCapture : eRender;
  if (method == "system.defaults")
    return {{"endpoints", defaults(enumerator.get(), flow)}};
  const auto id = params.at("hwId").get<std::string>();
  ComPtr<IMMDevice> device;
  check(enumerator->GetDevice(wide(id).c_str(), device.put()),
        "find selected endpoint");
  ComPtr<IMMEndpoint> endpoint;
  EDataFlow actual = eAll;
  DWORD state = 0;
  check(device->QueryInterface(__uuidof(IMMEndpoint),
                               reinterpret_cast<void **>(endpoint.put())),
        "inspect endpoint direction");
  check(endpoint->GetDataFlow(&actual), "read endpoint direction");
  check(device->GetState(&state), "read endpoint state");
  if (actual != flow || state != DEVICE_STATE_ACTIVE)
    throw std::runtime_error(
        "selected endpoint is inactive or has the wrong direction");
  if (method == "system.setDefault") {
    auto api = policy();
    const auto before = defaults(enumerator.get(), flow);
    // Windows 11 24H2+ 的 SetDefaultEndpoint 会把 Console 角色级联到
    // Multimedia（实测 build 26200）。CAS 只防御并发的第三方改动：
    // 某角色已等于目标（我们前一次 Set 的级联结果）视为预期，跳过重设。
    try {
      for (size_t role = 0; role < 3; ++role) {
        if (defaults(enumerator.get(), flow)[role] == id) continue;
        if (defaults(enumerator.get(), flow)[role] != before[role])
          throw std::runtime_error("system default changed during selection");
        check(api->SetDefaultEndpoint(wide(id).c_str(),
                                      static_cast<ERole>(role)),
              "set system default endpoint");
      }
      if (defaults(enumerator.get(), flow) != Json::array({id, id, id}))
        throw std::runtime_error(
            "Windows did not retain the selected default endpoint");
    } catch (...) {
      for (size_t i = 0; i < 3; ++i)
        if (!before[i].get<std::string>().empty() &&
            before[i].get<std::string>() != id &&
            defaults(enumerator.get(), flow)[i] == id)
          api->SetDefaultEndpoint(wide(before[i]).c_str(),
                                  static_cast<ERole>(i));
      throw;
    }
    return {{"hwId", id},
            {"scope", scope},
            {"endpoints", defaults(enumerator.get(), flow)}};
  }
  if (method != "device.control")
    throw std::runtime_error("unknown endpoint control method");
  if (!params.contains("volume") && !params.contains("mute"))
    throw std::runtime_error("volume or mute is required");
  if (params.contains("mute") && !params["mute"].is_boolean())
    throw std::runtime_error("mute must be boolean");
  ComPtr<IAudioEndpointVolume> volume;
  check(device->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr,
                         reinterpret_cast<void **>(volume.put())),
        "endpoint volume control");
  if (params.contains("volume")) {
    const double value = params["volume"].get<double>();
    if (!std::isfinite(value) || value < 0 || value > 1)
      throw std::runtime_error("volume must be 0..1");
    check(
        volume->SetMasterVolumeLevelScalar(static_cast<float>(value), nullptr),
        "set endpoint volume");
  }
  if (params.contains("mute"))
    check(volume->SetMute(params["mute"].get<bool>(), nullptr),
          "set endpoint mute");
  auto result = endpoint_control(device.get());
  result["hwId"] = id;
  result["scope"] = scope;
  return result;
}
} // namespace sonicanvas::win
