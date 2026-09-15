// SPDX-License-Identifier: MIT
#include "plugin_host.hpp"
#include <charconv>
#include <cstring>
#include <limits>
#include <lv2/atom/atom.h>
#include <lv2/atom/util.h>
#include <lv2/buf-size/buf-size.h>
#include <lv2/core/lv2.h>
#include <lv2/data-access/data-access.h>
#include <lv2/midi/midi.h>
#include <lv2/options/options.h>
#include <lv2/parameters/parameters.h>
#include <lv2/state/state.h>
#include <lv2/ui/ui.h>
#include <lv2/urid/urid.h>
#include <lv2/worker/worker.h>
#include <sonicanvas/lv2_metadata.hpp>
namespace sonicanvas::win {
namespace {
struct WorkPacket {
    uint32_t size = 0;
    std::array<uint8_t, 65536> bytes{};
};
class WorkQueue {
  public:
    bool push(uint32_t size, const void *data) noexcept {
        const auto head = head_.load(std::memory_order_relaxed);
        if (size > 65536 || head - tail_.load(std::memory_order_acquire) >= 8)
            return false;
        auto &packet = packets_[head % 8];
        packet.size = size;
        if (size)
            std::memcpy(packet.bytes.data(), data, size);
        head_.store(head + 1, std::memory_order_release);
        return true;
    }
    const WorkPacket *peek() const noexcept {
        const auto tail = tail_.load(std::memory_order_relaxed);
        return head_.load(std::memory_order_acquire) == tail ? nullptr : &packets_[tail % 8];
    }
    void pop() noexcept { tail_.fetch_add(1, std::memory_order_release); }

  private:
    std::array<WorkPacket, 8> packets_{};
    std::atomic<uint64_t> head_{0}, tail_{0};
};
class Lv2 final : public GraphStream {
  public:
    explicit Lv2(const GraphNode &node)
        : ui_(PluginUi::instance()), wake_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {
        ui_.invoke([&] {
            try {
                create(node);
            } catch (...) {
                destroy();
                throw;
            }
        });
    }
    ~Lv2() override {
        ui_.invoke([this] { destroy(); });
    }
    void read(float *, size_t) noexcept override {}
    void write(const float *, size_t) noexcept override {}
    void process(const GraphNode &node, const float *in, float *out, size_t frames,
                 const MidiBatch &notes) noexcept override {
        const auto params = node.parameters.find("pluginParams");
        if (params != node.parameters.end() && params->is_object())
            for (auto it = params->begin(); it != params->end(); ++it) {
                uint32_t id = 0;
                const auto &key = it.key();
                if (std::from_chars(key.data(), key.data() + key.size(), id).ec != std::errc() ||
                    id >= count_ || !it.value().is_number())
                    continue;
                auto &port = ports_[id];
                if (!port.definition || !port.definition->input || !port.definition->control)
                    continue;
                const float value =
                    std::clamp(it.value().get<float>(), port.definition->minimum, port.definition->maximum);
                if (value != port.last_spec) {
                    port.last_spec = value;
                    port.value.store(value);
                    dirty_.store(true);
                }
            }
        size_t input_channel = 0;
        for (const auto &definition : definition_.ports) {
            auto &port = ports_[definition.index];
            if (definition.control)
                port.control = port.value.load();
            if (definition.audio) {
                if (definition.input) {
                    for (size_t f = 0; f < frames; ++f)
                        port.audio[f] = in[f * definition_.inputs + input_channel];
                    ++input_channel;
                } else
                    std::fill_n(port.audio.data(), frames, 0.0f);
            }
            if (definition.atom) {
                auto *sequence = reinterpret_cast<LV2_Atom_Sequence *>(port.atom.data());
                std::memset(sequence, 0, sizeof(*sequence));
                sequence->atom.type = definition.input ? sequence_id_ : chunk_id_;
                sequence->atom.size = definition.input
                                          ? sizeof(LV2_Atom_Sequence_Body)
                                          : static_cast<uint32_t>(port.atom.size() * 8 - sizeof(LV2_Atom));
                if (definition.input && definition.midi)
                    for (size_t i = 0; i < notes.size; ++i) {
                        const auto &note = notes.events[i];
                        struct Event {
                            LV2_Atom_Event event;
                            uint8_t data[8];
                        } event{};
                        event.event.time.frames = note.frame;
                        event.event.body.type = midi_id_;
                        event.event.body.size =
                            (note.status & 0xf0) == 0xc0 || (note.status & 0xf0) == 0xd0 ? 2 : 3;
                        event.data[0] = note.status;
                        event.data[1] = note.data1;
                        event.data[2] = note.data2;
                        if (!lv2_atom_sequence_append_event(
                                sequence, static_cast<uint32_t>(port.atom.size() * 8), &event.event))
                            dropped_.fetch_add(1);
                    }
            }
        }
        if (worker_interface_)
            while (const auto *response = responses_.peek()) {
                worker_interface_->work_response(instance_, response->size, response->bytes.data());
                responses_.pop();
            }
        descriptor_->run(instance_, static_cast<uint32_t>(frames));
        if (worker_interface_ && worker_interface_->end_run)
            worker_interface_->end_run(instance_);
        size_t output_channel = 0;
        for (const auto &definition : definition_.ports) {
            auto &port = ports_[definition.index];
            if (definition.control && !definition.input) {
                port.value.store(port.control);
                if (definition.latency && std::isfinite(port.control) && port.control >= 0 &&
                    port.control <= 480000)
                    latency_.store(static_cast<uint32_t>(port.control));
            }
            if (definition.audio && !definition.input) {
                for (size_t f = 0; f < frames; ++f)
                    out[f * definition_.outputs + output_channel] = port.audio[f];
                ++output_channel;
            }
        }
    }
    Json status() const override {
        Json values = Json::object();
        for (const auto &port : definition_.ports)
            if (port.control)
                values[std::to_string(port.index)] = ports_[port.index].value.load();
        return {{"running", true},
                {"error", dropped_.load() ? "LV2 worker or MIDI queue overflow" : ""},
                {"latencyFrames", latency_.load()},
                {"guiOpen", gui_open_.load()},
                {"pluginParams", values},
                {"parameterRevision", edited_.load()},
                {"stateDirty", dirty_.load()}};
    }
    Json command(const std::string &method, const Json &params) override {
        return ui_.invoke([&]() -> Json {
            if (method == "plugin.metadata") {
                auto meta = definition_.metadata();
                meta["latency"] = latency_.load();
                return meta;
            }
            if (method == "plugin.state") {
                const auto state = save();
                dirty_.store(false);
                return {{"state", state}, {"format", "lv2"}};
            }
            if (method == "plugin.gui") {
                if (params.value("open", true))
                    open_gui();
                else
                    close_gui();
                return {{"open", gui_open_.load()}};
            }
            throw std::runtime_error("unknown LV2 command");
        });
    }

  private:
    struct Port {
        const Lv2Port *definition = nullptr;
        float control = 0, last_spec = std::numeric_limits<float>::quiet_NaN(),
              ui_value = std::numeric_limits<float>::quiet_NaN();
        std::atomic<float> value{0};
        std::vector<float> audio;
        std::vector<uint64_t> atom;
    };
    struct Property {
        uint32_t key = 0, type = 0, flags = 0;
        std::vector<uint8_t> bytes;
    };
    LV2_URID map(const char *uri) noexcept {
        if (!uri)
            return 0;
        const auto count = uri_count_.load(std::memory_order_acquire);
        for (uint32_t i = 0; i < count; ++i)
            if (std::strcmp(uris_[i].data(), uri) == 0)
                return i + 1;
        // New mappings happen during initialization/state/GUI on the main
        // thread. Audio-thread lookups are bounded, immutable and lock-free.
        const auto size = std::strlen(uri);
        if (GetCurrentThreadId() != ui_.thread_id() || count >= uris_.size() || size >= uris_[0].size())
            return 0;
        std::memcpy(uris_[count].data(), uri, size + 1);
        uri_count_.store(count + 1, std::memory_order_release);
        return count + 1;
    }
    const char *unmap(uint32_t id) const noexcept {
        return id && id <= uri_count_.load(std::memory_order_acquire) ? uris_[id - 1].data() : nullptr;
    }
    void create(const GraphNode &node) {
        const auto path = wide(node.reference.at("path"));
        auto definitions = lv2_definitions(path);
        const auto id = node.reference.at("pluginId").get<std::string>();
        const auto found =
            std::find_if(definitions.begin(), definitions.end(), [&](const auto &d) { return d.uri == id; });
        if (found == definitions.end())
            throw std::runtime_error("LV2 plugin URI not found in bundle");
        definition_ = *found;
        if (node.channels && (node.channels != definition_.outputs || node.inputs != definition_.inputs))
            throw std::runtime_error("LV2 channel layout changed; rescan and add it again");
        map_ = {this, [](LV2_URID_Map_Handle h, const char *uri) { return static_cast<Lv2 *>(h)->map(uri); }};
        unmap_ = {this,
                  [](LV2_URID_Unmap_Handle h, LV2_URID id) { return static_cast<Lv2 *>(h)->unmap(id); }};
        sequence_id_ = map(LV2_ATOM__Sequence);
        chunk_id_ = map(LV2_ATOM__Chunk);
        midi_id_ = map(LV2_MIDI__MidiEvent);
        schedule_ = {this, [](LV2_Worker_Schedule_Handle h, uint32_t size, const void *data) {
                         auto &self = *static_cast<Lv2 *>(h);
                         if (!self.requests_.push(size, data)) {
                             self.dropped_.fetch_add(1);
                             return LV2_WORKER_ERR_NO_SPACE;
                         }
                         SetEvent(self.wake_.get());
                         return LV2_WORKER_SUCCESS;
                     }};
        options_[0] = {LV2_OPTIONS_INSTANCE, 0,     map(LV2_PARAMETERS__sampleRate), sizeof(float),
                       map(LV2_ATOM__Float), &rate_};
        options_[1] = {LV2_OPTIONS_INSTANCE, 0,      map(LV2_BUF_SIZE__minBlockLength), sizeof(int32_t),
                       map(LV2_ATOM__Int),   &block_};
        options_[2] = {LV2_OPTIONS_INSTANCE, 0,      map(LV2_BUF_SIZE__maxBlockLength), sizeof(int32_t),
                       map(LV2_ATOM__Int),   &block_};
        options_[3] = {LV2_OPTIONS_INSTANCE, 0,      map(LV2_BUF_SIZE__nominalBlockLength), sizeof(int32_t),
                       map(LV2_ATOM__Int),   &block_};
        options_[4] = {
            LV2_OPTIONS_INSTANCE, 0, map(LV2_BUF_SIZE__sequenceSize), sizeof(int32_t), map(LV2_ATOM__Int),
            &sequence_size_};
        feature_values_ = {{{LV2_URID__map, &map_},
                            {LV2_URID__unmap, &unmap_},
                            {LV2_OPTIONS__options, options_.data()},
                            {LV2_BUF_SIZE__boundedBlockLength, nullptr},
                            {LV2_BUF_SIZE__fixedBlockLength, nullptr},
                            {LV2_WORKER__schedule, &schedule_}}};
        for (size_t i = 0; i < feature_values_.size(); ++i)
            features_[i] = &feature_values_[i];
        for (const auto &required : definition_.required)
            if (std::none_of(feature_values_.begin(), feature_values_.end(),
                             [&](const auto &f) { return required == f.URI; }))
                throw std::runtime_error("LV2 requires unsupported host feature: " + required);
        dll_ = LoadLibraryExW(definition_.binary.c_str(), nullptr,
                              LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!dll_)
            throw std::runtime_error("cannot load x64 LV2 DLL: " + std::to_string(GetLastError()));
        auto get =
            reinterpret_cast<const LV2_Descriptor *(*)(uint32_t)>(GetProcAddress(dll_, "lv2_descriptor"));
        if (!get)
            throw std::runtime_error("LV2 descriptor export missing");
        for (uint32_t i = 0; i < 4096; ++i) {
            const auto *candidate = get(i);
            if (!candidate)
                break;
            if (candidate->URI && definition_.uri == candidate->URI) {
                descriptor_ = candidate;
                break;
            }
        }
        if (!descriptor_)
            throw std::runtime_error("LV2 DLL does not export requested URI");
        bundle_ = utf8(definition_.bundle.wstring()) + "/";
        instance_ = descriptor_->instantiate(descriptor_, 48000, bundle_.c_str(), features_.data());
        if (!instance_)
            throw std::runtime_error("LV2 instantiation failed");
        for (const auto &port : definition_.ports)
            count_ = std::max(count_, static_cast<size_t>(port.index) + 1);
        ports_ = std::make_unique<Port[]>(count_);
        for (const auto &definition : definition_.ports) {
            auto &port = ports_[definition.index];
            port.definition = &definition;
            port.control = definition.value;
            port.value.store(definition.value);
            void *data = nullptr;
            if (definition.audio) {
                port.audio.resize(graph_quantum);
                data = port.audio.data();
            } else if (definition.control)
                data = &port.control;
            else if (definition.atom) {
                port.atom.resize(8192);
                data = port.atom.data();
            }
            descriptor_->connect_port(instance_, definition.index, data);
        }
        state_ =
            descriptor_->extension_data
                ? static_cast<const LV2_State_Interface *>(descriptor_->extension_data(LV2_STATE__interface))
                : nullptr;
        worker_interface_ = descriptor_->extension_data
                                ? static_cast<const LV2_Worker_Interface *>(
                                      descriptor_->extension_data(LV2_WORKER__interface))
                                : nullptr;
        if (worker_interface_)
            worker_ = std::thread([this] {
                while (!stopping_.load()) {
                    WaitForSingleObject(wake_.get(), 100);
                    while (const auto *request = requests_.peek()) {
                        worker_interface_->work(
                            instance_,
                            [](LV2_Worker_Respond_Handle h, uint32_t size, const void *data) {
                                auto &self = *static_cast<Lv2 *>(h);
                                if (!self.responses_.push(size, data)) {
                                    self.dropped_.fetch_add(1);
                                    return LV2_WORKER_ERR_NO_SPACE;
                                }
                                return LV2_WORKER_SUCCESS;
                            },
                            this, request->size, request->bytes.data());
                        requests_.pop();
                    }
                }
            });
        if (node.parameters.contains("pluginState") && node.parameters["pluginState"].is_string())
            restore(node.parameters["pluginState"]);
        if (descriptor_->activate)
            descriptor_->activate(instance_);
        active_ = true;
        ui_.watch(this, [this] {
            if (ui_instance_) {
                for (const auto &definition : definition_.ports)
                    if (definition.control) {
                        auto &port = ports_[definition.index];
                        const auto value = port.value.load();
                        if (value != port.ui_value) {
                            port.ui_value = value;
                            if (ui_descriptor_->port_event)
                                ui_descriptor_->port_event(ui_instance_, definition.index, sizeof(float), 0,
                                                           &value);
                        }
                    }
                if (ui_idle_ && ui_idle_->idle(ui_instance_) != 0)
                    close_gui();
            }
        });
    }
    std::string save() {
        Json values = Json::object(), properties = Json::array();
        for (const auto &port : definition_.ports)
            if (port.control && port.input)
                values[std::to_string(port.index)] = ports_[port.index].value.load();
        struct Store {
            Lv2 *self;
            Json *properties;
            size_t bytes = 0;
        } store{this, &properties};
        if (state_) {
            const auto result = state_->save(
                instance_,
                [](LV2_State_Handle h, uint32_t key, const void *value, size_t size, uint32_t type,
                   uint32_t flags) -> LV2_State_Status {
                    auto &s = *static_cast<Store *>(h);
                    const auto *key_uri = s.self->unmap(key);
                    const auto *type_uri = s.self->unmap(type);
                    if (!key_uri || !type_uri || !value || size == 0 || (flags & LV2_STATE_IS_POD) == 0)
                        return LV2_STATE_ERR_BAD_TYPE;
                    if (s.bytes + size > 1024 * 1024)
                        return LV2_STATE_ERR_NO_SPACE;
                    s.bytes += size;
                    const auto *first = static_cast<const uint8_t *>(value);
                    s.properties->push_back(
                        {{"key", key_uri},
                         {"type", type_uri},
                         {"flags", flags},
                         {"value", state_encode(std::vector<uint8_t>(first, first + size))}});
                    return LV2_STATE_SUCCESS;
                },
                &store, LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE, features_.data());
            if (result != LV2_STATE_SUCCESS)
                throw std::runtime_error("LV2 state save failed");
        }
        const auto text = Json({{"controls", values}, {"properties", properties}}).dump();
        return state_encode(std::vector<uint8_t>(text.begin(), text.end()));
    }
    void restore(const std::string &encoded) {
        if (encoded.empty())
            return;
        const auto bytes = state_decode(encoded);
        const auto state = Json::parse(bytes);
        std::vector<Property> properties;
        for (const auto &prop : state.value("properties", Json::array()))
            properties.push_back({map(prop.at("key").get_ref<const std::string &>().c_str()),
                                  map(prop.at("type").get_ref<const std::string &>().c_str()),
                                  prop.value("flags", 0u), state_decode(prop.at("value"))});
        if (state_) {
            const auto result = state_->restore(
                instance_,
                [](LV2_State_Handle h, uint32_t key, size_t *size, uint32_t *type,
                   uint32_t *flags) -> const void * {
                    for (const auto &property : *static_cast<std::vector<Property> *>(h))
                        if (property.key == key) {
                            if (size)
                                *size = property.bytes.size();
                            if (type)
                                *type = property.type;
                            if (flags)
                                *flags = property.flags;
                            return property.bytes.data();
                        }
                    return nullptr;
                },
                &properties, LV2_STATE_IS_POD | LV2_STATE_IS_PORTABLE, features_.data());
            if (result != LV2_STATE_SUCCESS)
                throw std::runtime_error("LV2 state restore failed");
        }
        const auto controls = state.value("controls", Json::object());
        for (const auto &definition : definition_.ports)
            if (definition.control && definition.input) {
                const auto value = controls.find(std::to_string(definition.index));
                if (value != controls.end() && value->is_number()) {
                    const auto v = std::clamp(value->get<float>(), definition.minimum, definition.maximum);
                    ports_[definition.index].value.store(v);
                    ports_[definition.index].control = v;
                }
            }
    }
    static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM w, LPARAM l) {
        auto *self = reinterpret_cast<Lv2 *>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (message == WM_CLOSE && self) {
            self->close_gui();
            return 0;
        }
        return DefWindowProcW(window, message, w, l);
    }
    bool resize(int width, int height) {
        if (!window_ || width < 64 || height < 64 || width > 8192 || height > 8192)
            return false;
        RECT rect{0, 0, width, height};
        AdjustWindowRect(&rect, WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX, FALSE);
        return SetWindowPos(window_, nullptr, 0, 0, rect.right - rect.left, rect.bottom - rect.top,
                            SWP_NOMOVE | SWP_NOZORDER) != FALSE;
    }
    void open_gui() {
        if (window_) {
            ShowWindow(window_, SW_SHOW);
            SetForegroundWindow(window_);
            return;
        }
        if (definition_.ui_binary.empty())
            throw std::runtime_error("LV2 plugin has no native Windows UI; use the parameter panel");
        ui_dll_ = LoadLibraryExW(definition_.ui_binary.c_str(), nullptr,
                                 LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!ui_dll_)
            throw std::runtime_error("cannot load LV2 UI DLL");
        auto get = reinterpret_cast<const LV2UI_Descriptor *(*)(uint32_t)>(
            GetProcAddress(ui_dll_, "lv2ui_descriptor"));
        if (get)
            for (uint32_t i = 0; i < 4096; ++i) {
                const auto *candidate = get(i);
                if (!candidate)
                    break;
                if (candidate->URI && definition_.ui_uri == candidate->URI) {
                    ui_descriptor_ = candidate;
                    break;
                }
            }
        if (!ui_descriptor_) {
            close_gui();
            throw std::runtime_error("LV2 UI descriptor missing");
        }
        WNDCLASSW wc{};
        wc.lpfnWndProc = window_proc;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpszClassName = L"SonicanvasLv2Editor";
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        RegisterClassW(&wc);
        window_ = CreateWindowExW(0, wc.lpszClassName, wide(definition_.name).c_str(),
                                  WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX, CW_USEDEFAULT,
                                  CW_USEDEFAULT, 640, 480, nullptr, nullptr, wc.hInstance, nullptr);
        if (!window_) {
            close_gui();
            throw std::runtime_error("cannot create LV2 editor window");
        }
        SetWindowLongPtrW(window_, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        resize_ = {this, [](LV2UI_Feature_Handle handle, int width, int height) {
                       return static_cast<Lv2 *>(handle)->resize(width, height) ? 0 : 1;
                   }};
        access_.data_access = descriptor_->extension_data;
        ui_feature_values_ = {{{LV2_UI__parent, window_},
                               {LV2_UI__resize, &resize_},
                               {"http://lv2plug.in/ns/ext/instance-access", instance_},
                               {LV2_DATA_ACCESS_URI, &access_}}};
        size_t offset = 0;
        for (const auto &feature : feature_values_)
            ui_features_[offset++] = &feature;
        for (const auto &feature : ui_feature_values_)
            ui_features_[offset++] = &feature;
        LV2UI_Widget widget = nullptr;
        ui_instance_ = ui_descriptor_->instantiate(
            ui_descriptor_, definition_.uri.c_str(), bundle_.c_str(),
            [](LV2UI_Controller controller, uint32_t index, uint32_t size, uint32_t format,
               const void *data) {
                auto &self = *static_cast<Lv2 *>(controller);
                if (index >= self.count_ || size != sizeof(float) || format != 0 || !data)
                    return;
                auto &port = self.ports_[index];
                if (!port.definition || !port.definition->control || !port.definition->input)
                    return;
                float value = 0;
                std::memcpy(&value, data, sizeof(value));
                if (std::isfinite(value)) {
                    port.value.store(std::clamp(value, port.definition->minimum, port.definition->maximum));
                    self.edited_.fetch_add(1);
                    self.dirty_.store(true);
                }
            },
            this, &widget, ui_features_.data());
        if (!ui_instance_ || !widget) {
            close_gui();
            throw std::runtime_error("LV2 editor initialization failed");
        }
        if (ui_descriptor_->extension_data)
            ui_idle_ = static_cast<const LV2UI_Idle_Interface *>(
                ui_descriptor_->extension_data(LV2_UI__idleInterface));
        RECT rect{};
        if (GetWindowRect(static_cast<HWND>(widget), &rect))
            resize(rect.right - rect.left, rect.bottom - rect.top);
        ShowWindow(static_cast<HWND>(widget), SW_SHOW);
        ShowWindow(window_, SW_SHOW);
        SetForegroundWindow(window_);
        gui_open_.store(true);
    }
    void close_gui() {
        if (ui_instance_)
            ui_descriptor_->cleanup(ui_instance_);
        ui_instance_ = nullptr;
        ui_idle_ = nullptr;
        ui_descriptor_ = nullptr;
        if (window_)
            DestroyWindow(window_);
        window_ = nullptr;
        if (ui_dll_)
            FreeLibrary(ui_dll_);
        ui_dll_ = nullptr;
        gui_open_.store(false);
    }
    void destroy() {
        ui_.unwatch(this);
        close_gui();
        stopping_.store(true);
        SetEvent(wake_.get());
        if (worker_.joinable())
            worker_.join();
        if (instance_) {
            if (active_ && descriptor_->deactivate)
                descriptor_->deactivate(instance_);
            descriptor_->cleanup(instance_);
            instance_ = nullptr;
        }
        if (dll_)
            FreeLibrary(dll_);
        dll_ = nullptr;
    }
    PluginUi &ui_;
    Lv2Definition definition_;
    std::string bundle_;
    std::unique_ptr<Port[]> ports_;
    size_t count_ = 0;
    HMODULE dll_ = nullptr, ui_dll_ = nullptr;
    const LV2_Descriptor *descriptor_ = nullptr;
    LV2_Handle instance_ = nullptr;
    bool active_ = false;
    std::array<std::array<char, 1024>, 1024> uris_{};
    std::atomic<uint32_t> uri_count_{0};
    LV2_URID_Map map_{};
    LV2_URID_Unmap unmap_{};
    uint32_t sequence_id_ = 0, chunk_id_ = 0, midi_id_ = 0;
    float rate_ = 48000;
    int32_t block_ = 480, sequence_size_ = 65536;
    std::array<LV2_Options_Option, 6> options_{};
    std::array<LV2_Feature, 6> feature_values_{};
    std::array<const LV2_Feature *, 7> features_{};
    const LV2_State_Interface *state_ = nullptr;
    const LV2_Worker_Interface *worker_interface_ = nullptr;
    LV2_Worker_Schedule schedule_{};
    WorkQueue requests_, responses_;
    Handle wake_;
    std::thread worker_;
    std::atomic_bool stopping_{false};
    HWND window_ = nullptr;
    const LV2UI_Descriptor *ui_descriptor_ = nullptr;
    LV2UI_Handle ui_instance_ = nullptr;
    const LV2UI_Idle_Interface *ui_idle_ = nullptr;
    LV2UI_Resize resize_{};
    LV2_Extension_Data_Feature access_{};
    std::array<LV2_Feature, 4> ui_feature_values_{};
    std::array<const LV2_Feature *, 11> ui_features_{};
    std::atomic<uint32_t> latency_{0};
    std::atomic_bool dirty_{false}, gui_open_{false};
    std::atomic<uint64_t> edited_{0}, dropped_{0};
};
} // namespace
std::shared_ptr<GraphStream> make_lv2(const GraphNode &node) { return std::make_shared<Lv2>(node); }
Json probe_lv2(const std::wstring &path) {
    Json result = Json::array();
    for (const auto &definition : lv2_definitions(path)) {
        GraphNode node{};
        node.reference = {{"path", utf8(path)}, {"pluginId", definition.uri}};
        node.parameters = Json::object();
        auto instance = make_lv2(node);
        result.push_back(instance->command("plugin.metadata", Json::object()));
    }
    return result;
}
} // namespace sonicanvas::win
