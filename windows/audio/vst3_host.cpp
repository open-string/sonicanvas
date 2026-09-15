// SPDX-License-Identifier: MIT
#include "plugin_host.hpp"
#include <bitset>
#include <charconv>
#include <cstring>
#include <limits>
#include <pluginterfaces/base/ibstream.h>
#include <pluginterfaces/base/ipluginbase.h>
#include <pluginterfaces/gui/iplugview.h>
#include <pluginterfaces/vst/ivstaudioprocessor.h>
#include <pluginterfaces/vst/ivsteditcontroller.h>
#include <pluginterfaces/vst/ivstevents.h>
#include <pluginterfaces/vst/ivsthostapplication.h>
#include <pluginterfaces/vst/ivstmessage.h>
#include <pluginterfaces/vst/ivstparameterchanges.h>
#include <variant>
namespace sonicanvas::win {
namespace {
using namespace Steinberg;
using namespace Steinberg::Vst;
bool same(const TUID a, const TUID b) {
    return std::memcmp(a, b, 16) == 0;
}
#define SC_UNKNOWN(Type)                                                                                     \
    tresult PLUGIN_API queryInterface(const TUID requested_id, void **object) override {                              \
        if (!object)                                                                                         \
            return kInvalidArgument;                                                                         \
        *object = nullptr;                                                                                   \
        if (same(requested_id, Type##_iid) || same(requested_id, FUnknown_iid)) {                                              \
            *object = static_cast<Type *>(this);                                                             \
            addRef();                                                                                        \
            return kResultOk;                                                                                \
        }                                                                                                    \
        return kNoInterface;                                                                                 \
    }                                                                                                        \
    uint32 PLUGIN_API addRef() override {                                                                    \
        return 1;                                                                                            \
    }                                                                                                        \
    uint32 PLUGIN_API release() override {                                                                   \
        return 1;                                                                                            \
    }
void vstcheck(tresult result, const char *action) {
    if (result != kResultOk)
        throw std::runtime_error(std::string(action) + " (VST3 " + std::to_string(result) + ")");
}
std::string from_utf16(const TChar *text) {
    return utf8(reinterpret_cast<const wchar_t *>(text));
}
class Memory final : public IBStream {
  public:
    std::vector<uint8_t> bytes;
    int64 offset = 0;
    SC_UNKNOWN(IBStream)
    tresult PLUGIN_API read(void *buffer, int32 count, int32 *done) override {
        if (count < 0 || !buffer)
            return kInvalidArgument;
        const auto size =
            std::min<size_t>(static_cast<size_t>(count), bytes.size() - static_cast<size_t>(offset));
        std::memcpy(buffer, bytes.data() + offset, size);
        offset += static_cast<int64>(size);
        if (done)
            *done = static_cast<int32>(size);
        return size ? kResultOk : kResultFalse;
    }
    tresult PLUGIN_API write(void *buffer, int32 count, int32 *done) override {
        if (count < 0 || !buffer || offset + count > 1024 * 1024)
            return kInvalidArgument;
        bytes.resize(std::max(bytes.size(), static_cast<size_t>(offset + count)));
        std::memcpy(bytes.data() + offset, buffer, static_cast<size_t>(count));
        offset += count;
        if (done)
            *done = count;
        return kResultOk;
    }
    tresult PLUGIN_API seek(int64 pos, int32 mode, int64 *result) override {
        const auto next = pos + (mode == kIBSeekCur   ? offset
                                 : mode == kIBSeekEnd ? static_cast<int64>(bytes.size())
                                                      : 0);
        if (next < 0 || next > static_cast<int64>(bytes.size()))
            return kInvalidArgument;
        offset = next;
        if (result)
            *result = offset;
        return kResultOk;
    }
    tresult PLUGIN_API tell(int64 *result) override {
        if (!result)
            return kInvalidArgument;
        *result = offset;
        return kResultOk;
    }
};
class Values final : public IParamValueQueue {
  public:
    ParamID id = 0;
    std::array<std::pair<int32, double>, 32> points{};
    int32 count = 0;
    SC_UNKNOWN(IParamValueQueue)
    ParamID PLUGIN_API getParameterId() override {
        return id;
    }
    int32 PLUGIN_API getPointCount() override {
        return count;
    }
    tresult PLUGIN_API getPoint(int32 i, int32 &sample, ParamValue &value) override {
        if (i < 0 || i >= count)
            return kInvalidArgument;
        sample = points[static_cast<size_t>(i)].first;
        value = points[static_cast<size_t>(i)].second;
        return kResultOk;
    }
    tresult PLUGIN_API addPoint(int32 sample, ParamValue value, int32 &index) override {
        if (count >= static_cast<int32>(points.size()))
            return kOutOfMemory;
        index = count;
        points[static_cast<size_t>(count++)] = {sample, value};
        return kResultOk;
    }
};
class Changes final : public IParameterChanges {
  public:
    std::vector<Values> queues;
    int32 count = 0;
    Changes() : queues(4096) {}
    SC_UNKNOWN(IParameterChanges)
    int32 PLUGIN_API getParameterCount() override {
        return count;
    }
    IParamValueQueue *PLUGIN_API getParameterData(int32 i) override {
        return i >= 0 && i < count ? &queues[static_cast<size_t>(i)] : nullptr;
    }
    IParamValueQueue *PLUGIN_API addParameterData(const ParamID &id, int32 &index) override {
        for (int32 i = 0; i < count; ++i)
            if (queues[static_cast<size_t>(i)].id == id) {
                index = i;
                return &queues[static_cast<size_t>(i)];
            }
        if (count >= static_cast<int32>(queues.size()))
            return nullptr;
        index = count++;
        auto &q = queues[static_cast<size_t>(index)];
        q.id = id;
        q.count = 0;
        return &q;
    }
    void push(ParamID id, int32 sample, double value) noexcept {
        int32 index = 0;
        if (auto *queue = addParameterData(id, index))
            queue->addPoint(sample, value, index);
    }
};
class Events final : public IEventList {
  public:
    std::array<Event, 4096> events{};
    int32 count = 0;
    SC_UNKNOWN(IEventList)
    int32 PLUGIN_API getEventCount() override {
        return count;
    }
    tresult PLUGIN_API getEvent(int32 i, Event &e) override {
        if (i < 0 || i >= count)
            return kInvalidArgument;
        e = events[static_cast<size_t>(i)];
        return kResultOk;
    }
    tresult PLUGIN_API addEvent(Event &e) override {
        if (count >= static_cast<int32>(events.size()))
            return kOutOfMemory;
        events[static_cast<size_t>(count++)] = e;
        return kResultOk;
    }
};
#define SC_ALLOCATED(Type)                                                                                   \
    std::atomic<uint32> refs_{1};                                                                            \
    tresult PLUGIN_API queryInterface(const TUID requested_id, void **object) override {                              \
        if (!object)                                                                                         \
            return kInvalidArgument;                                                                         \
        *object = nullptr;                                                                                   \
        if (same(requested_id, Type##_iid) || same(requested_id, FUnknown_iid)) {                                              \
            *object = static_cast<Type *>(this);                                                             \
            addRef();                                                                                        \
            return kResultOk;                                                                                \
        }                                                                                                    \
        return kNoInterface;                                                                                 \
    }                                                                                                        \
    uint32 PLUGIN_API addRef() override {                                                                    \
        return ++refs_;                                                                                      \
    }                                                                                                        \
    uint32 PLUGIN_API release() override {                                                                   \
        const auto count = --refs_;                                                                          \
        if (!count)                                                                                          \
            delete this;                                                                                     \
        return count;                                                                                        \
    }
class Attributes final : public IAttributeList {
    using Value = std::variant<int64, double, std::u16string, std::vector<uint8_t>>;
    std::unordered_map<std::string, Value> values_;

  public:
    SC_ALLOCATED(IAttributeList)
    tresult PLUGIN_API setInt(AttrID id, int64 value) override {
        if (!id)
            return kInvalidArgument;
        values_[id] = value;
        return kResultOk;
    }
    tresult PLUGIN_API getInt(AttrID id, int64 &value) override {
        if (!id || !values_.contains(id))
            return kResultFalse;
        if (auto *v = std::get_if<int64>(&values_[id])) {
            value = *v;
            return kResultOk;
        }
        return kResultFalse;
    }
    tresult PLUGIN_API setFloat(AttrID id, double value) override {
        if (!id)
            return kInvalidArgument;
        values_[id] = value;
        return kResultOk;
    }
    tresult PLUGIN_API getFloat(AttrID id, double &value) override {
        if (!id || !values_.contains(id))
            return kResultFalse;
        if (auto *v = std::get_if<double>(&values_[id])) {
            value = *v;
            return kResultOk;
        }
        return kResultFalse;
    }
    tresult PLUGIN_API setString(AttrID id, const TChar *text) override {
        if (!id || !text)
            return kInvalidArgument;
        values_[id] = std::u16string(text);
        return kResultOk;
    }
    tresult PLUGIN_API getString(AttrID id, TChar *text, uint32 bytes) override {
        if (!id || !text || bytes < 2 || !values_.contains(id))
            return kResultFalse;
        if (auto *value = std::get_if<std::u16string>(&values_[id])) {
            const size_t count = std::min(value->size(), static_cast<size_t>(bytes / 2 - 1));
            std::copy_n(value->data(), count, text);
            text[count] = 0;
            return kResultOk;
        }
        return kResultFalse;
    }
    tresult PLUGIN_API setBinary(AttrID id, const void *data, uint32 size) override {
        if (!id || (!data && size) || size > 4 * 1024 * 1024)
            return kInvalidArgument;
        const auto *bytes = static_cast<const uint8_t *>(data);
        values_[id] = size ? std::vector<uint8_t>(bytes, bytes + size) : std::vector<uint8_t>();
        return kResultOk;
    }
    tresult PLUGIN_API getBinary(AttrID id, const void *&data, uint32 &size) override {
        if (!id || !values_.contains(id))
            return kResultFalse;
        if (auto *bytes = std::get_if<std::vector<uint8_t>>(&values_[id])) {
            data = bytes->data();
            size = static_cast<uint32>(bytes->size());
            return kResultOk;
        }
        return kResultFalse;
    }
};
class Message final : public IMessage {
    std::string id_;
    Attributes *attributes_ = new Attributes();

  public:
    ~Message() {
        attributes_->release();
    }
    SC_ALLOCATED(IMessage)
    FIDString PLUGIN_API getMessageID() override {
        return id_.c_str();
    }
    void PLUGIN_API setMessageID(FIDString id) override {
        id_ = id ? id : "";
    }
    IAttributeList *PLUGIN_API getAttributes() override {
        return attributes_;
    }
};
class Vst;
class Host final : public IHostApplication, public IComponentHandler, public IPlugFrame {
  public:
    Vst *owner = nullptr;
    tresult PLUGIN_API queryInterface(const TUID requested_id, void **object) override {
        if (!object)
            return kInvalidArgument;
        *object = nullptr;
        if (same(requested_id, IHostApplication_iid) || same(requested_id, FUnknown_iid))
            *object = static_cast<IHostApplication *>(this);
        else if (same(requested_id, IComponentHandler_iid))
            *object = static_cast<IComponentHandler *>(this);
        else if (same(requested_id, IPlugFrame_iid))
            *object = static_cast<IPlugFrame *>(this);
        else
            return kNoInterface;
        return kResultOk;
    }
    uint32 PLUGIN_API addRef() override {
        return 1;
    }
    uint32 PLUGIN_API release() override {
        return 1;
    }
    tresult PLUGIN_API getName(String128 name) override {
        const char16_t text[] = u"Sonicanvas";
        std::copy(std::begin(text), std::end(text), name);
        return kResultOk;
    }
    tresult PLUGIN_API createInstance(TUID cid, TUID requested_id, void **object) override {
        if (!object)
            return kInvalidArgument;
        *object = nullptr;
        if (!same(cid, requested_id))
            return kNoInterface;
        if (same(requested_id, IMessage_iid))
            *object = static_cast<IMessage *>(new Message());
        else if (same(requested_id, IAttributeList_iid))
            *object = static_cast<IAttributeList *>(new Attributes());
        else
            return kNoInterface;
        return kResultOk;
    }
    tresult PLUGIN_API beginEdit(ParamID) override {
        return kResultOk;
    }
    tresult PLUGIN_API performEdit(ParamID id, ParamValue value) override;
    tresult PLUGIN_API endEdit(ParamID) override {
        return kResultOk;
    }
    tresult PLUGIN_API restartComponent(int32 flags) override;
    tresult PLUGIN_API resizeView(IPlugView *, ViewRect *) override;
};
class Library {
  public:
    explicit Library(const std::wstring &path) {
        std::filesystem::path binary(path);
        if (std::filesystem::is_directory(binary))
            binary = binary / L"Contents" / L"x86_64-win" / (binary.stem().wstring() + L".vst3");
        dll_ = LoadLibraryExW(binary.c_str(), nullptr,
                              LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!dll_)
            throw std::runtime_error("cannot load x64 VST3 module: " + std::to_string(GetLastError()));
        auto init = reinterpret_cast<bool (*)()>(GetProcAddress(dll_, "InitDll"));
        exit_ = reinterpret_cast<bool (*)()>(GetProcAddress(dll_, "ExitDll"));
        if (init && !init()) {
            FreeLibrary(dll_);
            dll_ = nullptr;
            throw std::runtime_error("VST3 InitDll failed");
        }
        auto get =
            reinterpret_cast<IPluginFactory *(PLUGIN_API *)()>(GetProcAddress(dll_, "GetPluginFactory"));
        factory = get ? get() : nullptr;
        if (!factory) {
            if (exit_)
                exit_();
            FreeLibrary(dll_);
            dll_ = nullptr;
            throw std::runtime_error("VST3 factory missing");
        }
    }
    ~Library() {
        if (factory)
            factory->release();
        if (dll_) {
            if (exit_)
                exit_();
            FreeLibrary(dll_);
        }
    }
    IPluginFactory *factory = nullptr;

  private:
    HMODULE dll_ = nullptr;
    bool (*exit_)() = nullptr;
};
std::string class_id(const TUID uid) {
    FUID id = FUID::fromTUID(uid);
    char text[33]{};
    id.toString(text);
    return text;
}
class Vst final : public GraphStream {
  public:
    explicit Vst(const GraphNode &node)
        : ui_(PluginUi::instance()), path_(node.reference.at("path")), id_(node.reference.at("pluginId")) {
        host_.owner = this;
        ui_.invoke([&] {
            try {
                create(node);
            } catch (...) {
                destroy();
                throw;
            }
        });
    }
    ~Vst() override {
        ui_.invoke([this] { destroy(); });
    }
    void read(float *, size_t) noexcept override {}
    void write(const float *, size_t) noexcept override {}
    void audio_stop() noexcept override {
        if (processing_) {
            processor_->setProcessing(false);
            processing_ = false;
        }
    }
    void process(const GraphNode &node, const float *in, float *out, size_t frames,
                 const MidiBatch &notes) noexcept override {
        if (!processing_) {
            if (processor_->setProcessing(true) != kResultOk) {
                failed_.store(true);
                return;
            }
            processing_ = true;
        }
        changes_.count = 0;
        returned_.count = 0;
        notes_.count = 0;
        output_notes_.count = 0;
        const auto spec = node.parameters.find("pluginParams");
        if (spec != node.parameters.end() && spec->is_object())
            for (auto it = spec->begin(); it != spec->end(); ++it) {
                uint32_t id = 0;
                const auto &key = it.key();
                if (std::from_chars(key.data(), key.data() + key.size(), id).ec != std::errc() ||
                    !it.value().is_number())
                    continue;
                for (size_t i = 0; i < param_count_; ++i)
                    if (parameters_[i].id == id) {
                        const double value = std::clamp(it.value().get<double>(), 0.0, 1.0);
                        if (value != last_spec_[i]) {
                            last_spec_[i] = value;
                            values_[i].store(value);
                            changes_.push(id, 0, value);
                            dirty_.store(true);
                            controller_sync_[i].store(true);
                        }
                        break;
                    }
            }
        for (size_t i = 0; i < param_count_; ++i)
            if (gui_changed_[i].exchange(false))
                changes_.push(parameters_[i].id, 0, values_[i].load());
        for (size_t i = 0; i < notes.size; ++i) {
            const auto &n = notes.events[i];
            const auto kind = n.status & 0xf0;
            const auto channel = n.status & 15;
            Event event{};
            event.busIndex = 0;
            event.sampleOffset = static_cast<int32>(n.frame);
            event.flags = Event::kIsLive;
            if (kind == 0x90 && n.data2 > 0) {
                event.type = Event::kNoteOnEvent;
                event.noteOn = {static_cast<int16>(channel), n.data1, 0, n.data2 / 127.0f, 0, -1};
                notes_.addEvent(event);
                held_[static_cast<size_t>(channel)].set(n.data1);
            } else if (kind == 0x80 || kind == 0x90) {
                event.type = Event::kNoteOffEvent;
                event.noteOff = {static_cast<int16>(channel), n.data1, n.data2 / 127.0f, -1, 0};
                notes_.addEvent(event);
                held_[static_cast<size_t>(channel)].reset(n.data1);
            } else if (kind == 0xb0 && (n.data1 == 120 || n.data1 == 123)) {
                for (size_t key = 0; key < 128; ++key)
                    if (held_[static_cast<size_t>(channel)].test(key)) {
                        event.type = Event::kNoteOffEvent;
                        event.noteOff = {static_cast<int16>(channel), static_cast<int16>(key), 0, -1, 0};
                        notes_.addEvent(event);
                    }
                held_[static_cast<size_t>(channel)].reset();
            } else {
                const size_t cc = kind == 0xb0 ? n.data1 : kind == 0xd0 ? 128 : kind == 0xe0 ? 129 : 130;
                if (cc < 130) {
                    const auto id = midi_map_[static_cast<size_t>(channel)][cc];
                    if (id != kNoParamId)
                        changes_.push(id, event.sampleOffset,
                                      cc == 129 ? (n.data1 + n.data2 * 128) / 16383.0
                                                : (cc == 128 ? n.data1 : n.data2) / 127.0);
                }
            }
        }
        for (size_t c = 0; c < input_count_; ++c)
            for (size_t f = 0; f < frames; ++f)
                input_[c][f] = in[f * input_count_ + c];
        for (auto &c : output_)
            std::fill_n(c.data(), frames, 0.0f);
        ProcessContext context{};
        context.sampleRate = 48000;
        context.projectTimeSamples = sample_time_;
        context.continousTimeSamples = sample_time_;
        context.state = ProcessContext::kContTimeValid;
        ProcessData data{};
        data.processMode = kRealtime;
        data.symbolicSampleSize = kSample32;
        data.numSamples = static_cast<int32>(frames);
        data.numInputs = static_cast<int32>(input_buses_.size());
        data.numOutputs = static_cast<int32>(output_buses_.size());
        data.inputs = input_buses_.data();
        data.outputs = output_buses_.data();
        data.inputParameterChanges = &changes_;
        data.outputParameterChanges = &returned_;
        data.inputEvents = &notes_;
        data.outputEvents = &output_notes_;
        data.processContext = &context;
        if (processor_->process(data) != kResultOk) {
            failed_.store(true);
            return;
        }
        sample_time_ += static_cast<int64>(frames);
        for (int32 i = 0; i < returned_.count; ++i) {
            auto &q = returned_.queues[static_cast<size_t>(i)];
            if (q.count)
                edit(q.id, q.points[static_cast<size_t>(q.count - 1)].second, false);
        }
        for (size_t c = 0; c < output_count_; ++c)
            for (size_t f = 0; f < frames; ++f)
                out[f * output_count_ + c] = output_[c][f];
    }
    void edit(ParamID id, double value, bool from_gui) noexcept {
        if (!std::isfinite(value))
            return;
        for (size_t i = 0; i < param_count_; ++i)
            if (parameters_[i].id == id) {
                values_[i].store(std::clamp(value, 0.0, 1.0));
                if (from_gui)
                    gui_changed_[i].store(true);
                else
                    controller_sync_[i].store(true);
                edited_.fetch_add(1);
                dirty_.store(true);
                break;
            }
    }
    void restart(int32 flags) {
        if (flags & (kIoChanged | kLatencyChanged | kReloadComponent))
            restart_.store(true);
        else if (controller_)
            for (size_t i = 0; i < param_count_; ++i)
                edit(parameters_[i].id, controller_->getParamNormalized(parameters_[i].id), true);
    }
    bool resize(ViewRect *size) {
        if (!size || !window_ || size->getWidth() < 64 || size->getHeight() < 64 || size->getWidth() > 8192 ||
            size->getHeight() > 8192)
            return false;
        RECT r{0, 0, size->getWidth(), size->getHeight()};
        AdjustWindowRect(&r, WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX, FALSE);
        SetWindowPos(window_, nullptr, 0, 0, r.right - r.left, r.bottom - r.top, SWP_NOMOVE | SWP_NOZORDER);
        return view_->onSize(size) == kResultOk;
    }
    Json status() const override {
        Json params = Json::object();
        for (size_t i = 0; i < param_count_; ++i)
            params[std::to_string(parameters_[i].id)] = values_[i].load();
        return {{"running", !failed_.load() && !restart_.load()},
                {"error", failed_.load()    ? "VST3 processing failed"
                          : restart_.load() ? "plugin requested restart"
                                            : ""},
                {"latencyFrames", latency_},
                {"guiOpen", gui_open_.load()},
                {"pluginParams", params},
                {"parameterRevision", edited_.load()},
                {"stateDirty", dirty_.load()}};
    }
    Json command(const std::string &method, const Json &params) override {
        return ui_.invoke([&]() -> Json {
            if (method == "plugin.metadata")
                return metadata_;
            if (method == "plugin.gui") {
                if (params.value("open", true))
                    open_gui();
                else
                    close_gui();
                return {{"open", gui_open_.load()}};
            }
            if (method == "plugin.state") {
                Memory component, controller;
                vstcheck(component_->getState(&component), "save VST3 processor state");
                if (controller_)
                    controller_->getState(&controller);
                Json data = {{"component", state_encode(component.bytes)},
                             {"controller", state_encode(controller.bytes)}};
                const auto text = data.dump();
                dirty_.store(false);
                return {{"state", state_encode(std::vector<uint8_t>(text.begin(), text.end()))},
                        {"format", "vst3"}};
            }
            throw std::runtime_error("unknown VST3 command");
        });
    }

  private:
    void create(const GraphNode &node) {
        library_ = std::make_unique<Library>(wide(path_));
        FUID class_uid;
        if (!class_uid.fromString(id_.c_str()))
            throw std::runtime_error("invalid VST3 class id");
        vstcheck(library_->factory->createInstance(class_uid, IComponent_iid,
                                                   reinterpret_cast<void **>(&component_)),
                 "create VST3 component");
        vstcheck(component_->initialize(static_cast<IHostApplication *>(&host_)),
                 "initialize VST3 component");
        initialized_ = true;
        vstcheck(component_->queryInterface(IAudioProcessor_iid, reinterpret_cast<void **>(&processor_)),
                 "VST3 audio processor");
        if (component_->queryInterface(IEditController_iid, reinterpret_cast<void **>(&controller_)) !=
            kResultOk) {
            TUID controller_id{};
            if (component_->getControllerClassId(controller_id) == kResultOk &&
                library_->factory->createInstance(controller_id, IEditController_iid,
                                                  reinterpret_cast<void **>(&controller_)) == kResultOk) {
                vstcheck(controller_->initialize(static_cast<IHostApplication *>(&host_)),
                         "initialize VST3 controller");
                separate_controller_ = true;
            }
        }
        if (controller_) {
            controller_->setComponentHandler(&host_);
            component_->queryInterface(IConnectionPoint_iid,
                                       reinterpret_cast<void **>(&component_connection_));
            controller_->queryInterface(IConnectionPoint_iid,
                                        reinterpret_cast<void **>(&controller_connection_));
            if (component_connection_ && controller_connection_) {
                component_connection_->connect(controller_connection_);
                controller_connection_->connect(component_connection_);
            }
        }
        Memory component_state, controller_state;
        if (node.parameters.contains("pluginState") && node.parameters["pluginState"].is_string() &&
            !node.parameters["pluginState"].get<std::string>().empty()) {
            auto bytes = state_decode(node.parameters["pluginState"]);
            const auto state = Json::parse(bytes);
            component_state.bytes = state_decode(state.value("component", std::string()));
            controller_state.bytes = state_decode(state.value("controller", std::string()));
            vstcheck(component_->setState(&component_state), "restore VST3 component");
            component_state.offset = 0;
        } else
            component_->getState(&component_state);
        if (controller_) {
            component_state.offset = 0;
            controller_->setComponentState(&component_state);
            if (!controller_state.bytes.empty())
                controller_->setState(&controller_state);
        }
        for (bool input : {true, false}) {
            const auto direction = input ? kInput : kOutput;
            auto &buses = input ? input_buses_ : output_buses_;
            auto &storage = input ? input_ : output_;
            auto &pointers = input ? input_ptrs_ : output_ptrs_;
            auto &total = input ? input_count_ : output_count_;
            const int32 count = component_->getBusCount(kAudio, direction);
            if (count < 0 || count > 64)
                throw std::runtime_error("invalid VST3 bus count");
            for (int32 i = 0; i < count; ++i) {
                BusInfo info{};
                vstcheck(component_->getBusInfo(kAudio, direction, i, info), "VST3 bus info");
                if (info.channelCount < 0 || total + static_cast<size_t>(info.channelCount) > 64)
                    throw std::runtime_error("invalid VST3 channels");
                AudioBusBuffers bus{};
                bus.numChannels = info.channelCount;
                buses.push_back(bus);
                total += static_cast<size_t>(info.channelCount);
                vstcheck(component_->activateBus(kAudio, direction, i, true), "activate VST3 audio bus");
            }
            storage.resize(total);
            pointers.resize(total);
            for (size_t c = 0; c < total; ++c)
                pointers[c] = storage[c].data();
            size_t offset = 0;
            for (auto &bus : buses) {
                bus.channelBuffers32 = pointers.data() + offset;
                offset += static_cast<size_t>(bus.numChannels);
            }
        }
        if (node.channels != 0 && (node.inputs != input_count_ || node.channels != output_count_))
            throw std::runtime_error("VST3 channel layout changed; rescan and add the plugin again");
        const auto note_count = component_->getBusCount(kEvent, kInput);
        for (int32 i = 0; i < note_count; ++i)
            component_->activateBus(kEvent, kInput, i, true);
        for (auto &channel : midi_map_)
            channel.fill(kNoParamId);
        IMidiMapping *mapping = nullptr;
        if (controller_ &&
            controller_->queryInterface(IMidiMapping_iid, reinterpret_cast<void **>(&mapping)) == kResultOk) {
            for (int16 channel = 0; channel < 16; ++channel)
                for (int16 cc = 0; cc < 130; ++cc)
                    mapping->getMidiControllerAssignment(
                        0, channel, cc, midi_map_[static_cast<size_t>(channel)][static_cast<size_t>(cc)]);
            mapping->release();
        }
        param_count_ = controller_ ? static_cast<size_t>(std::max(0, controller_->getParameterCount())) : 0;
        if (param_count_ > parameters_.size())
            throw std::runtime_error("VST3 exceeds 4096 parameters");
        Json params = Json::array();
        for (size_t i = 0; i < param_count_; ++i) {
            auto &info = parameters_[i];
            vstcheck(controller_->getParameterInfo(static_cast<int32>(i), info), "VST3 parameter info");
            values_[i].store(controller_->getParamNormalized(info.id));
            last_spec_[i] = std::numeric_limits<double>::quiet_NaN();
            params.push_back({{"id", info.id},
                              {"name", from_utf16(info.title)},
                              {"unit", from_utf16(info.units)},
                              {"min", 0},
                              {"max", 1},
                              {"default", info.defaultNormalizedValue},
                              {"flags", (info.flags & ParameterInfo::kIsReadOnly) ? 8 : 0}});
        }
        vstcheck(processor_->canProcessSampleSize(kSample32), "VST3 float32 support");
        ProcessSetup setup{kRealtime, kSample32, 480, 48000};
        vstcheck(processor_->setupProcessing(setup), "VST3 setup processing");
        vstcheck(component_->setActive(true), "VST3 activate");
        active_ = true;
        latency_ = processor_->getLatencySamples();
        std::string name = id_, vendor;
        PFactoryInfo info{};
        if (library_->factory->getFactoryInfo(&info) == kResultOk)
            vendor = info.vendor;
        for (int32 i = 0; i < library_->factory->countClasses(); ++i) {
            PClassInfo desc{};
            if (library_->factory->getClassInfo(i, &desc) == kResultOk && class_id(desc.cid) == id_)
                name = desc.name;
        }
        metadata_ = {{"id", id_},
                     {"path", path_},
                     {"format", "vst3"},
                     {"name", name},
                     {"vendor", vendor},
                     {"version", ""},
                     {"inChannels", input_count_},
                     {"outChannels", output_count_},
                     {"notes", note_count > 0},
                     {"latency", latency_},
                     {"params", params}};
        ui_.watch(this, [this] {
            if (controller_)
                for (size_t i = 0; i < param_count_; ++i)
                    if (controller_sync_[i].exchange(false))
                        controller_->setParamNormalized(parameters_[i].id, values_[i].load());
        });
    }
    static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM w, LPARAM l) {
        auto *self = reinterpret_cast<Vst *>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (message == WM_CLOSE && self) {
            self->close_gui();
            return 0;
        }
        return DefWindowProcW(window, message, w, l);
    }
    void open_gui() {
        if (window_) {
            ShowWindow(window_, SW_SHOW);
            SetForegroundWindow(window_);
            return;
        }
        if (!controller_ || !(view_ = controller_->createView(ViewType::kEditor)))
            throw std::runtime_error("VST3 has no editor");
        if (view_->isPlatformTypeSupported(kPlatformTypeHWND) != kResultOk) {
            view_->release();
            view_ = nullptr;
            throw std::runtime_error("VST3 editor does not support Windows");
        }
        WNDCLASSW wc{};
        wc.lpfnWndProc = window_proc;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpszClassName = L"SonicanvasVstEditor";
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        RegisterClassW(&wc);
        window_ =
            CreateWindowExW(0, wc.lpszClassName, wide(metadata_.value("name", std::string("Plugin"))).c_str(),
                            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX, CW_USEDEFAULT,
                            CW_USEDEFAULT, 640, 480, nullptr, nullptr, wc.hInstance, nullptr);
        if (!window_) {
            view_->release();
            view_ = nullptr;
            throw std::runtime_error("cannot create VST3 editor window");
        }
        SetWindowLongPtrW(window_, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        view_->setFrame(&host_);
        ViewRect size{};
        if (view_->attached(window_, kPlatformTypeHWND) != kResultOk || view_->getSize(&size) != kResultOk ||
            !resize(&size)) {
            close_gui();
            throw std::runtime_error("cannot embed VST3 editor");
        }
        gui_open_.store(true);
        ShowWindow(window_, SW_SHOW);
        SetForegroundWindow(window_);
    }
    void close_gui() {
        if (view_) {
            view_->removed();
            view_->setFrame(nullptr);
            view_->release();
            view_ = nullptr;
        }
        if (window_) {
            DestroyWindow(window_);
            window_ = nullptr;
        }
        gui_open_.store(false);
    }
    void destroy() {
        ui_.unwatch(this);
        close_gui();
        if (active_)
            component_->setActive(false);
        if (component_connection_ && controller_connection_) {
            component_connection_->disconnect(controller_connection_);
            controller_connection_->disconnect(component_connection_);
        }
        if (component_connection_)
            component_connection_->release();
        if (controller_connection_)
            controller_connection_->release();
        if (controller_) {
            controller_->setComponentHandler(nullptr);
            if (separate_controller_)
                controller_->terminate();
            controller_->release();
        }
        if (processor_)
            processor_->release();
        if (component_) {
            if (initialized_)
                component_->terminate();
            component_->release();
        }
        library_.reset();
    }
    PluginUi &ui_;
    std::string path_, id_;
    Host host_;
    std::unique_ptr<Library> library_;
    IComponent *component_ = nullptr;
    IAudioProcessor *processor_ = nullptr;
    IEditController *controller_ = nullptr;
    IConnectionPoint *component_connection_ = nullptr, *controller_connection_ = nullptr;
    IPlugView *view_ = nullptr;
    HWND window_ = nullptr;
    bool initialized_ = false, separate_controller_ = false, active_ = false, processing_ = false;
    size_t input_count_ = 0, output_count_ = 0, param_count_ = 0;
    uint32 latency_ = 0;
    int64 sample_time_ = 0;
    Changes changes_, returned_;
    Events notes_, output_notes_;
    std::array<std::bitset<128>, 16> held_{};
    std::array<std::array<ParamID, 130>, 16> midi_map_{};
    std::vector<std::array<float, graph_quantum>> input_, output_;
    std::vector<float *> input_ptrs_, output_ptrs_;
    std::vector<AudioBusBuffers> input_buses_, output_buses_;
    std::array<ParameterInfo, 4096> parameters_{};
    std::array<std::atomic<double>, 4096> values_{};
    std::array<double, 4096> last_spec_{};
    std::array<std::atomic_bool, 4096> gui_changed_{}, controller_sync_{};
    std::atomic_bool failed_{false}, restart_{false}, gui_open_{false}, dirty_{false};
    std::atomic<uint64_t> edited_{0};
    Json metadata_;
};
tresult Host::performEdit(ParamID id, ParamValue value) {
    if (owner)
        owner->edit(id, value, true);
    return kResultOk;
}
tresult Host::restartComponent(int32 flags) {
    if (owner)
        owner->restart(flags);
    return kResultOk;
}
tresult Host::resizeView(IPlugView *, ViewRect *size) {
    return owner && owner->resize(size) ? kResultOk : kResultFalse;
}
} // namespace
std::shared_ptr<GraphStream> make_vst3(const GraphNode &node) {
    return std::make_shared<Vst>(node);
}
Json probe_vst3(const std::wstring &path) {
    return PluginUi::instance().invoke([&] {
        Library library(path);
        Json found = Json::array();
        const auto count = library.factory->countClasses();
        if (count > 4096)
            throw std::runtime_error("too many VST3 classes");
        for (int32 i = 0; i < count; ++i) {
            PClassInfo info{};
            if (library.factory->getClassInfo(i, &info) != kResultOk ||
                std::strcmp(info.category, kVstAudioEffectClass) != 0)
                continue;
            GraphNode node{};
            node.reference = {{"path", utf8(path)}, {"pluginId", class_id(info.cid)}};
            node.parameters = Json::object();
            node.inputs = 0;
            node.channels = 0;
            Vst plugin(node);
            found.push_back(plugin.command("plugin.metadata", Json::object()));
        }
        return found;
    });
}
} // namespace sonicanvas::win
