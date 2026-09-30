// SPDX-License-Identifier: MIT
// Independent VST3 ABI fixture: no host implementation code is included.
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstring>
#include <pluginterfaces/base/ibstream.h>
#include <pluginterfaces/gui/iplugview.h>
#include <pluginterfaces/vst/ivstaudioprocessor.h>
#include <pluginterfaces/vst/ivsteditcontroller.h>
#include <pluginterfaces/vst/ivstevents.h>
#include <pluginterfaces/vst/ivstparameterchanges.h>
#include <windows.h>
using namespace Steinberg;
using namespace Steinberg::Vst;
const TUID fixture_id =
    INLINE_UID(0x50965A36, 0x94644E37, 0x84E3B398, 0xAB46B91F);
bool matches(const char *a, const char *b) {
  return a && b && std::memcmp(a, b, 16) == 0;
}
class Fixture;
class Editor final : public IPlugView {
public:
  explicit Editor(Fixture *owner) : owner_(owner) {}
  tresult PLUGIN_API queryInterface(const TUID id, void **result) override {
    if (!result)
      return kInvalidArgument;
    *result = nullptr;
    if (matches(id, IPlugView_iid) || matches(id, FUnknown_iid)) {
      *result = static_cast<IPlugView *>(this);
      addRef();
      return kResultOk;
    }
    return kNoInterface;
  }
  uint32 PLUGIN_API addRef() override { return ++refs_; }
  uint32 PLUGIN_API release() override {
    auto n = --refs_;
    if (!n)
      delete this;
    return n;
  }
  tresult PLUGIN_API isPlatformTypeSupported(FIDString type) override {
    return type && std::strcmp(type, kPlatformTypeHWND) == 0 ? kResultOk
                                                             : kResultFalse;
  }
  tresult PLUGIN_API attached(void *parent, FIDString type) override;
  tresult PLUGIN_API removed() override {
    if (window_)
      DestroyWindow(window_);
    window_ = nullptr;
    return kResultOk;
  }
  tresult PLUGIN_API onWheel(float) override { return kResultFalse; }
  tresult PLUGIN_API onKeyDown(char16, int16, int16) override {
    return kResultFalse;
  }
  tresult PLUGIN_API onKeyUp(char16, int16, int16) override {
    return kResultFalse;
  }
  tresult PLUGIN_API getSize(ViewRect *size) override {
    if (!size)
      return kInvalidArgument;
    *size = {0, 0, 400, 200};
    return kResultOk;
  }
  tresult PLUGIN_API onSize(ViewRect *) override { return kResultOk; }
  tresult PLUGIN_API onFocus(TBool) override { return kResultOk; }
  tresult PLUGIN_API setFrame(IPlugFrame *) override { return kResultOk; }
  tresult PLUGIN_API canResize() override { return kResultFalse; }
  tresult PLUGIN_API checkSizeConstraint(ViewRect *) override {
    return kResultOk;
  }

private:
  static LRESULT CALLBACK proc(HWND, UINT, WPARAM, LPARAM);
  std::atomic<uint32> refs_{1};
  Fixture *owner_;
  HWND window_ = nullptr;
};
class Fixture final : public IComponent,
                      public IAudioProcessor,
                      public IEditController {
public:
  tresult PLUGIN_API queryInterface(const TUID id, void **result) override {
    if (!result)
      return kInvalidArgument;
    *result = nullptr;
    if (matches(id, IComponent_iid) || matches(id, FUnknown_iid))
      *result = static_cast<IComponent *>(this);
    else if (matches(id, IAudioProcessor_iid))
      *result = static_cast<IAudioProcessor *>(this);
    else if (matches(id, IEditController_iid))
      *result = static_cast<IEditController *>(this);
    else
      return kNoInterface;
    addRef();
    return kResultOk;
  }
  uint32 PLUGIN_API addRef() override { return ++refs_; }
  uint32 PLUGIN_API release() override {
    auto n = --refs_;
    if (!n)
      delete this;
    return n;
  }
  tresult PLUGIN_API initialize(FUnknown *) override {
    ui_thread_ = GetCurrentThreadId();
    std::puts("VST3 fixture diagnostic stdout");
    std::fflush(stdout);
    return kResultOk;
  }
  tresult PLUGIN_API terminate() override {
    return GetCurrentThreadId() == ui_thread_ ? kResultOk : kResultFalse;
  }
  tresult PLUGIN_API getControllerClassId(TUID) override {
    return kResultFalse;
  }
  tresult PLUGIN_API setIoMode(IoMode) override { return kResultOk; }
  int32 PLUGIN_API getBusCount(MediaType type, BusDirection dir) override {
    return type == kAudio || dir == kInput ? 1 : 0;
  }
  tresult PLUGIN_API getBusInfo(MediaType type, BusDirection dir, int32 index,
                                BusInfo &info) override {
    if (index != 0 || (type == kEvent && dir != kInput))
      return kInvalidArgument;
    info = {};
    info.mediaType = type;
    info.direction = dir;
    info.channelCount = type == kAudio ? 2 : 16;
    info.busType = kMain;
    info.flags = BusInfo::kDefaultActive;
    return kResultOk;
  }
  tresult PLUGIN_API getRoutingInfo(RoutingInfo &, RoutingInfo &) override {
    return kResultFalse;
  }
  tresult PLUGIN_API activateBus(MediaType, BusDirection, int32,
                                 TBool) override {
    return kResultOk;
  }
  tresult PLUGIN_API setActive(TBool) override {
    return GetCurrentThreadId() == ui_thread_ ? kResultOk : kResultFalse;
  }
  tresult PLUGIN_API setState(IBStream *state) override {
    double gain = 0;
    int32 done = 0;
    if (!state || state->read(&gain, sizeof(gain), &done) != kResultOk ||
        done != sizeof(gain) || GetCurrentThreadId() != ui_thread_)
      return kResultFalse;
    gain_ = gain;
    return kResultOk;
  }
  tresult PLUGIN_API getState(IBStream *state) override {
    double gain = gain_;
    int32 done = 0;
    if (!state || GetCurrentThreadId() != ui_thread_)
      return kResultFalse;
    return state->write(&gain, sizeof(gain), &done);
  }
  tresult PLUGIN_API setBusArrangements(SpeakerArrangement *in, int32 nin,
                                        SpeakerArrangement *out,
                                        int32 nout) override {
    return nin == 1 && nout == 1 && in[0] == 3 && out[0] == 3 ? kResultOk
                                                              : kResultFalse;
  }
  tresult PLUGIN_API getBusArrangement(BusDirection, int32 index,
                                       SpeakerArrangement &arr) override {
    arr = 3;
    return index == 0 ? kResultOk : kResultFalse;
  }
  tresult PLUGIN_API canProcessSampleSize(int32 size) override {
    return size == kSample32 ? kResultOk : kResultFalse;
  }
  uint32 PLUGIN_API getLatencySamples() override { return 37; }
  tresult PLUGIN_API setupProcessing(ProcessSetup &setup) override {
    return setup.sampleRate == 48000 && setup.maxSamplesPerBlock <= 480 &&
                   setup.symbolicSampleSize == kSample32
               ? kResultOk
               : kResultFalse;
  }
  tresult PLUGIN_API setProcessing(TBool state) override {
    if (GetCurrentThreadId() == ui_thread_)
      return kResultFalse;
    processing_ = state != 0;
    return kResultOk;
  }
  tresult PLUGIN_API process(ProcessData &data) override {
    if (GetCurrentThreadId() == ui_thread_ || !processing_ ||
        data.numInputs != 1 || data.numOutputs != 1)
      return kResultFalse;
    if (data.inputParameterChanges)
      for (int32 i = 0; i < data.inputParameterChanges->getParameterCount();
           ++i) {
        auto *queue = data.inputParameterChanges->getParameterData(i);
        int32 sample = 0;
        double value = 0;
        if (queue && queue->getParameterId() == 7 &&
            queue->getPoint(queue->getPointCount() - 1, sample, value) ==
                kResultOk)
          gain_ = value;
      }
    int32 cursor = 0;
    const auto count = data.inputEvents ? data.inputEvents->getEventCount() : 0;
    for (int32 f = 0; f < data.numSamples; ++f) {
      while (cursor < count) {
        Event event{};
        data.inputEvents->getEvent(cursor, event);
        if (event.sampleOffset > f)
          break;
        ++cursor;
        if (event.type == Event::kNoteOnEvent)
          on_ = true;
        else if (event.type == Event::kNoteOffEvent)
          on_ = false;
      }
      const auto tone = on_ ? .2f * static_cast<float>(std::sin(phase_)) : 0.0f;
      phase_ += 6.283185307179586 * 440 / 48000;
      if (phase_ > 6.283185307179586)
        phase_ -= 6.283185307179586;
      for (size_t c = 0; c < 2; ++c) {
        data.outputs[0].channelBuffers32[c][f] = delay_[position_][c];
        delay_[position_][c] = (data.inputs[0].channelBuffers32[c][f] + tone) *
                               static_cast<float>(gain_.load());
      }
      position_ = (position_ + 1) % 37;
    }
    return kResultOk;
  }
  uint32 PLUGIN_API getTailSamples() override { return 37; }
  tresult PLUGIN_API setComponentState(IBStream *state) override {
    return setState(state);
  }
  int32 PLUGIN_API getParameterCount() override { return 1; }
  tresult PLUGIN_API getParameterInfo(int32 index,
                                      ParameterInfo &info) override {
    if (index)
      return kInvalidArgument;
    info = {};
    info.id = 7;
    const char16_t name[] = u"Gain";
    std::copy(std::begin(name), std::end(name), info.title);
    info.defaultNormalizedValue = .5;
    info.flags = ParameterInfo::kCanAutomate;
    return kResultOk;
  }
  tresult PLUGIN_API getParamStringByValue(ParamID, ParamValue,
                                           String128) override {
    return kResultFalse;
  }
  tresult PLUGIN_API getParamValueByString(ParamID, TChar *,
                                           ParamValue &) override {
    return kResultFalse;
  }
  ParamValue PLUGIN_API normalizedParamToPlain(ParamID,
                                               ParamValue value) override {
    return value;
  }
  ParamValue PLUGIN_API plainParamToNormalized(ParamID,
                                               ParamValue value) override {
    return value;
  }
  ParamValue PLUGIN_API getParamNormalized(ParamID) override {
    return gain_.load();
  }
  tresult PLUGIN_API setParamNormalized(ParamID, ParamValue value) override {
    gain_ = value;
    return kResultOk;
  }
  tresult PLUGIN_API setComponentHandler(IComponentHandler *handler) override {
    handler_ = handler;
    return kResultOk;
  }
  IPlugView *PLUGIN_API createView(FIDString type) override {
    return type && std::strcmp(type, ViewType::kEditor) == 0 ? new Editor(this)
                                                             : nullptr;
  }
  void edit() {
    gain_ = .75;
    if (handler_) {
      handler_->beginEdit(7);
      handler_->performEdit(7, .75);
      handler_->endEdit(7);
    }
  }

private:
  std::atomic<uint32> refs_{1};
  std::atomic<double> gain_{.5};
  IComponentHandler *handler_ = nullptr;
  DWORD ui_thread_ = 0;
  bool processing_ = false, on_ = false;
  double phase_ = 0;
  size_t position_ = 0;
  std::array<std::array<float, 2>, 37> delay_{};
};
LRESULT CALLBACK Editor::proc(HWND window, UINT message, WPARAM w, LPARAM l) {
  auto *self =
      reinterpret_cast<Editor *>(GetWindowLongPtrW(window, GWLP_USERDATA));
  if (self && message == WM_LBUTTONDOWN) {
    self->owner_->edit();
    return 0;
  }
  return DefWindowProcW(window, message, w, l);
}
tresult Editor::attached(void *parent, FIDString type) {
  if (isPlatformTypeSupported(type) != kResultOk)
    return kResultFalse;
  WNDCLASSW wc{};
  wc.lpfnWndProc = proc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.lpszClassName = L"SonicanvasFixture";
  RegisterClassW(&wc);
  window_ = CreateWindowExW(
      0, wc.lpszClassName, L"VST3 test gain", WS_CHILD | WS_VISIBLE, 0, 0, 400,
      200, static_cast<HWND>(parent), nullptr, wc.hInstance, nullptr);
  if (!window_)
    return kResultFalse;
  SetWindowLongPtrW(window_, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
  return kResultOk;
}
class Factory final : public IPluginFactory {
public:
  tresult PLUGIN_API queryInterface(const TUID id, void **result) override {
    if (!result)
      return kInvalidArgument;
    *result = nullptr;
    if (matches(id, IPluginFactory_iid) || matches(id, FUnknown_iid)) {
      *result = this;
      return kResultOk;
    }
    return kNoInterface;
  }
  uint32 PLUGIN_API addRef() override { return 1; }
  uint32 PLUGIN_API release() override { return 1; }
  tresult PLUGIN_API getFactoryInfo(PFactoryInfo *info) override {
    if (!info)
      return kInvalidArgument;
    *info = {};
    std::strcpy(info->vendor, "Sonicanvas ABI test");
    return kResultOk;
  }
  int32 PLUGIN_API countClasses() override { return 1; }
  tresult PLUGIN_API getClassInfo(int32 index, PClassInfo *info) override {
    if (index || !info)
      return kInvalidArgument;
    *info = {};
    std::memcpy(info->cid, fixture_id, 16);
    std::strcpy(info->category, kVstAudioEffectClass);
    std::strcpy(info->name, "Sonicanvas VST3 ABI fixture");
    info->cardinality = PClassInfo::kManyInstances;
    return kResultOk;
  }
  tresult PLUGIN_API createInstance(FIDString cid, FIDString id,
                                    void **result) override {
    if (!result)
      return kInvalidArgument;
    *result = nullptr;
    if (!matches(cid, fixture_id))
      return kInvalidArgument;
    auto *plugin = new Fixture();
    const auto status = plugin->queryInterface(id, result);
    plugin->release();
    return status;
  }
};
extern "C" __declspec(dllexport) bool InitDll() { return true; }
extern "C" __declspec(dllexport) bool ExitDll() { return true; }
extern "C" __declspec(dllexport) IPluginFactory *PLUGIN_API GetPluginFactory() {
  static Factory factory;
  return &factory;
}
