// SPDX-License-Identifier: MIT
#include "plugin_host.hpp"
#include <charconv>
#include <clap/clap.h>
#include <clap/ext/thread-check.h>
#include <cstring>
#include <limits>
namespace sonicanvas::win {
namespace {
class Module {
  public:
    explicit Module(const std::wstring &path) {
        dll_ = LoadLibraryExW(path.c_str(), nullptr,
                              LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS);
        if (!dll_)
            throw std::runtime_error("cannot load x64 CLAP: " + std::to_string(GetLastError()));
        entry = reinterpret_cast<const clap_plugin_entry_t *>(GetProcAddress(dll_, "clap_entry"));
        if (!entry || !clap_version_is_compatible(entry->clap_version) || !entry->init(utf8(path).c_str())) {
            FreeLibrary(dll_);
            dll_ = nullptr;
            throw std::runtime_error("invalid CLAP entry");
        }
        factory = static_cast<const clap_plugin_factory_t *>(entry->get_factory(CLAP_PLUGIN_FACTORY_ID));
        if (!factory) {
            entry->deinit();
            FreeLibrary(dll_);
            dll_ = nullptr;
            throw std::runtime_error("CLAP has no plugin factory");
        }
    }
    ~Module() {
        if (dll_) {
            entry->deinit();
            FreeLibrary(dll_);
        }
    }
    const clap_plugin_entry_t *entry = nullptr;
    const clap_plugin_factory_t *factory = nullptr;

  private:
    HMODULE dll_ = nullptr;
};
class Clap final : public GraphStream {
  public:
    explicit Clap(const GraphNode &node)
        : ui_(PluginUi::instance()), path_(node.reference.at("path")), id_(node.reference.at("pluginId")) {
        host_ = {CLAP_VERSION,
                 this,
                 "Sonicanvas",
                 "Sonicanvas",
                 "https://github.com/open-string/sonicanvas",
                 "1.1.0",
                 extension,
                 restart,
                 request_process,
                 request_callback};
        ui_.invoke([&] {
            try {
                create(node);
            } catch (...) {
                destroy();
                throw;
            }
        });
    }
    ~Clap() override {
        ui_.invoke([this] { destroy(); });
    }
    void read(float *, size_t) noexcept override {}
    void write(const float *, size_t) noexcept override {}
    void process(const GraphNode &node, const float *in, float *out, size_t frames,
                 const MidiBatch &notes) noexcept override {
        audio_thread_.store(GetCurrentThreadId());
        if (!processing_) {
            if (!plugin_->start_processing(plugin_)) {
                failed_.store(true);
                return;
            }
            processing_ = true;
        }
        event_count_ = 0;
        const auto spec = node.parameters.find("pluginParams");
        if (spec != node.parameters.end() && spec->is_object())
            for (auto it = spec->begin(); it != spec->end(); ++it) {
                uint32_t id = 0;
                const auto &key = it.key();
                if (std::from_chars(key.data(), key.data() + key.size(), id).ec != std::errc() ||
                    !it.value().is_number())
                    continue;
                for (size_t i = 0; i < param_count_; ++i)
                    if (param_info_[i].id == id) {
                        const auto &info = param_info_[i];
                        if (info.flags & CLAP_PARAM_IS_READONLY)
                            break;
                        const double value =
                            std::clamp(it.value().get<double>(), info.min_value, info.max_value);
                        if (value != last_spec_[i] && event_count_ < events_.size()) {
                            last_spec_[i] = value;
                            values_[i].store(value);
                            auto &e = events_[event_count_++].param;
                            e = {};
                            e.header = {sizeof(e), 0, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_PARAM_VALUE, 0};
                            e.param_id = id;
                            e.cookie = info.cookie;
                            e.note_id = -1;
                            e.port_index = -1;
                            e.channel = -1;
                            e.key = -1;
                            e.value = value;
                            dirty_.store(true);
                        }
                        break;
                    }
            }
        for (size_t i = 0; i < notes.size && event_count_ < events_.size(); ++i) {
            const auto &note = notes.events[i];
            auto &storage = events_[event_count_++];
            if(note.sysex_size) {
                auto& e=storage.sysex;e={};e.header={sizeof(e),note.frame,CLAP_CORE_EVENT_SPACE_ID,CLAP_EVENT_MIDI_SYSEX,0};
                e.port_index=0;e.buffer=notes.sysex.data()+note.sysex_offset;e.size=note.sysex_size;
            } else if (native_notes_ && (note.status & 0xf0) == 0x90 && note.data2 > 0) {
                auto &e = storage.note;
                e = {};
                e.header = {sizeof(e), note.frame, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_NOTE_ON, 0};
                e.note_id = -1;
                e.port_index = 0;
                e.channel = note.status & 15;
                e.key = note.data1;
                e.velocity = note.data2 / 127.0;
            } else if (native_notes_ &&
                       ((note.status & 0xf0) == 0x80 || ((note.status & 0xf0) == 0x90 && note.data2 == 0))) {
                auto &e = storage.note;
                e = {};
                e.header = {sizeof(e), note.frame, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_NOTE_OFF, 0};
                e.note_id = -1;
                e.port_index = 0;
                e.channel = note.status & 15;
                e.key = note.data1;
            } else if (native_notes_ && (note.status & 0xf0) == 0xb0 &&
                       (note.data1 == 120 || note.data1 == 123)) {
                auto &e = storage.note;
                e = {};
                e.header = {sizeof(e), note.frame, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_NOTE_CHOKE, 0};
                e.note_id = -1;
                e.port_index = -1;
                e.channel = -1;
                e.key = -1;
            } else {
                auto &e = storage.midi;
                e = {};
                e.header = {sizeof(e), note.frame, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_MIDI, 0};
                e.port_index = 0;
                e.data[0] = note.status;
                e.data[1] = note.data1;
                e.data[2] = note.data2;
            }
        }
        for (size_t c = 0; c < input_count_; ++c)
            for (size_t f = 0; f < frames; ++f)
                input_[c][f] = in[f * input_count_ + c];
        for (auto &channel : output_)
            std::fill_n(channel.data(), frames, 0.0f);
        clap_input_events_t input_events{
            this,
            [](const clap_input_events_t *list) -> uint32_t {
                return static_cast<uint32_t>(static_cast<Clap *>(list->ctx)->event_count_);
            },
            [](const clap_input_events_t *list, uint32_t i) -> const clap_event_header_t * {
                const auto &self = *static_cast<Clap *>(list->ctx);
                return i < self.event_count_ ? &self.events_[i].header : nullptr;
            }};
        clap_output_events_t output_events{
            this, [](const clap_output_events_t *list, const clap_event_header_t *event) -> bool {
                auto &self = *static_cast<Clap *>(list->ctx);
                if (event->space_id == CLAP_CORE_EVENT_SPACE_ID && event->type == CLAP_EVENT_PARAM_VALUE &&
                    event->size >= sizeof(clap_event_param_value_t)) {
                    const auto &value = *reinterpret_cast<const clap_event_param_value_t *>(event);
                    for (size_t i = 0; i < self.param_count_; ++i)
                        if (self.param_info_[i].id == value.param_id && std::isfinite(value.value)) {
                            self.values_[i].store(value.value);
                            self.edited_.fetch_add(1);
                            self.dirty_.store(true);
                            break;
                        }
                }
                return true;
            }};
        clap_process_t process{};
        process.steady_time = sample_time_;
        process.frames_count = static_cast<uint32_t>(frames);
        process.audio_inputs = input_buses_.data();
        process.audio_inputs_count = static_cast<uint32_t>(input_buses_.size());
        process.audio_outputs = output_buses_.data();
        process.audio_outputs_count = static_cast<uint32_t>(output_buses_.size());
        process.in_events = &input_events;
        process.out_events = &output_events;
        const auto result = plugin_->process(plugin_, &process);
        sample_time_ += static_cast<int64_t>(frames);
        if (result == CLAP_PROCESS_ERROR) {
            failed_.store(true);
            return;
        }
        for (size_t c = 0; c < output_count_; ++c)
            for (size_t f = 0; f < frames; ++f)
                out[f * output_count_ + c] = output_[c][f];
    }
    void audio_stop() noexcept override {
        audio_thread_.store(GetCurrentThreadId());
        if (processing_) {
            plugin_->stop_processing(plugin_);
            processing_ = false;
        }
    }
    Json status() const override {
        Json values = Json::object();
        for (size_t i = 0; i < param_count_; ++i)
            values[std::to_string(param_info_[i].id)] = values_[i].load();
        return {{"running", !failed_.load() && !restart_.load()},
                {"error", failed_.load()    ? "CLAP processing failed"
                          : restart_.load() ? "plugin requested restart"
                                            : ""},
                {"latencyFrames", latency_},
                {"guiOpen", gui_open_.load()},
                {"pluginParams", values},
                {"parameterRevision", edited_.load()},
                {"stateDirty", dirty_.load()}};
    }
    Json command(const std::string &method, const Json &params) override {
        return ui_.invoke([&]() -> Json {
            if (method == "plugin.gui") {
                if (params.value("open", true))
                    open_gui();
                else
                    close_gui();
                return {{"open", gui_open_.load()}};
            }
            if (method == "plugin.state") {
                auto state = save();
                dirty_.store(false);
                return {{"state", state}, {"format", "clap"}};
            }
            if (method == "plugin.metadata")
                return metadata_;
            throw std::runtime_error("unknown CLAP command");
        });
    }

  private:
    union Event {
        clap_event_header_t header;
        clap_event_note_t note;
        clap_event_midi_t midi;
        clap_event_midi_sysex_t sysex;
        clap_event_param_value_t param;
    };
    static Clap &self(const clap_host_t *host) {
        return *static_cast<Clap *>(host->host_data);
    }
    static void CLAP_ABI restart(const clap_host_t *host) {
        self(host).restart_.store(true);
    }
    static void CLAP_ABI request_process(const clap_host_t *) {}
    static void CLAP_ABI request_callback(const clap_host_t *host) {
        self(host).callback_.store(true);
    }
    static const void *CLAP_ABI extension(const clap_host_t *, const char *id) {
        static const clap_host_thread_check_t threads{
            [](const clap_host_t *h) { return GetCurrentThreadId() == self(h).ui_.thread_id(); },
            [](const clap_host_t *h) { return GetCurrentThreadId() == self(h).audio_thread_.load(); }};
        static const clap_host_params_t params{[](const clap_host_t *h, uint32_t flags) {
                                                   self(h).dirty_.store(true);
                                                   if (flags & CLAP_PARAM_RESCAN_ALL)
                                                       self(h).restart_.store(true);
                                               },
                                               [](const clap_host_t *, clap_id, uint32_t) {},
                                               [](const clap_host_t *) {}};
        static const clap_host_state_t state{[](const clap_host_t *h) { self(h).dirty_.store(true); }};
        static const clap_host_latency_t latency{[](const clap_host_t *h) { self(h).restart_.store(true); }};
        static const clap_host_gui_t gui{
            [](const clap_host_t *) {},
            [](const clap_host_t *h, uint32_t w, uint32_t height) { return self(h).resize(w, height); },
            [](const clap_host_t *h) {
                self(h).show_.store(1);
                return true;
            },
            [](const clap_host_t *h) {
                self(h).show_.store(-1);
                return true;
            },
            [](const clap_host_t *h, bool) { self(h).show_.store(-1); }};
        static const clap_host_timer_support_t timers{
            [](const clap_host_t *h, uint32_t period, clap_id *id) {
                auto &s = self(h);
                if (!id || s.timers_.size() >= 64)
                    return false;
                *id = ++s.timer_id_;
                s.timers_[*id] = {std::max(1u, period), GetTickCount64()};
                return true;
            },
            [](const clap_host_t *h, clap_id id) { return self(h).timers_.erase(id) > 0; }};
        if (std::strcmp(id, CLAP_EXT_THREAD_CHECK) == 0)
            return &threads;
        if (std::strcmp(id, CLAP_EXT_PARAMS) == 0)
            return &params;
        if (std::strcmp(id, CLAP_EXT_STATE) == 0)
            return &state;
        if (std::strcmp(id, CLAP_EXT_LATENCY) == 0)
            return &latency;
        if (std::strcmp(id, CLAP_EXT_GUI) == 0)
            return &gui;
        if (std::strcmp(id, CLAP_EXT_TIMER_SUPPORT) == 0)
            return &timers;
        return nullptr;
    }
    template <class T> const T *ext(const char *id) {
        return static_cast<const T *>(plugin_->get_extension(plugin_, id));
    }
    void create(const GraphNode &node) {
        module_ = std::make_unique<Module>(wide(path_));
        plugin_ = module_->factory->create_plugin(module_->factory, &host_, id_.c_str());
        if (!plugin_ || !plugin_->init(plugin_))
            throw std::runtime_error("CLAP instance initialization failed");
        params_ = ext<clap_plugin_params_t>(CLAP_EXT_PARAMS);
        gui_ = ext<clap_plugin_gui_t>(CLAP_EXT_GUI);
        state_ = ext<clap_plugin_state_t>(CLAP_EXT_STATE);
        if (state_ && node.parameters.contains("pluginState") && node.parameters["pluginState"].is_string()) {
            auto data = state_decode(node.parameters["pluginState"]);
            struct Reader {
                const std::vector<uint8_t> &bytes;
                size_t offset = 0;
            } reader{data};
            clap_istream_t stream{
                &reader, [](const clap_istream_t *s, void *buffer, uint64_t bytes) -> int64_t {
                    auto &r = *static_cast<Reader *>(s->ctx);
                    const auto count = std::min<uint64_t>(bytes, r.bytes.size() - r.offset);
                    std::memcpy(buffer, r.bytes.data() + r.offset, static_cast<size_t>(count));
                    r.offset += static_cast<size_t>(count);
                    return static_cast<int64_t>(count);
                }};
            if (!data.empty() && !state_->load(plugin_, &stream))
                throw std::runtime_error("CLAP state restore failed");
        }
        const auto *ports = ext<clap_plugin_audio_ports_t>(CLAP_EXT_AUDIO_PORTS);
        if (!ports)
            throw std::runtime_error("CLAP audio ports are unavailable");
        for (bool input : {true, false}) {
            auto &buses = input ? input_buses_ : output_buses_;
            auto &storage = input ? input_ : output_;
            auto &pointers = input ? input_ptrs_ : output_ptrs_;
            auto &total = input ? input_count_ : output_count_;
            const auto count = ports->count(plugin_, input);
            if (count > 64)
                throw std::runtime_error("too many CLAP audio buses");
            for (uint32_t i = 0; i < count; ++i) {
                clap_audio_port_info_t info{};
                if (!ports->get(plugin_, i, input, &info) || info.channel_count > 64 ||
                    total + info.channel_count > 64)
                    throw std::runtime_error("invalid CLAP audio port");
                clap_audio_buffer_t bus{};
                bus.channel_count = info.channel_count;
                buses.push_back(bus);
                total += info.channel_count;
            }
            storage.resize(total);
            pointers.resize(total);
            for (size_t c = 0; c < total; ++c)
                pointers[c] = storage[c].data();
            size_t offset = 0;
            for (auto &bus : buses) {
                bus.data32 = pointers.data() + offset;
                offset += bus.channel_count;
            }
        }
        if (node.inputs != input_count_ || node.channels != output_count_)
            throw std::runtime_error("CLAP channel layout changed; rescan and add the plugin again");
        bool notes = false;
        const auto *note_ports = ext<clap_plugin_note_ports_t>(CLAP_EXT_NOTE_PORTS);
        if (note_ports && note_ports->count(plugin_, true) > 0) {
            clap_note_port_info_t info{};
            if (note_ports->get(plugin_, 0, true, &info)) {
                notes = true;
                native_notes_ = (info.supported_dialects & CLAP_NOTE_DIALECT_CLAP) != 0;
            }
        }
        Json metadata_params = Json::array();
        param_count_ = params_ ? params_->count(plugin_) : 0;
        if (param_count_ > param_info_.size())
            throw std::runtime_error("CLAP exceeds 4096 parameters");
        for (size_t i = 0; i < param_count_; ++i) {
            auto &info = param_info_[i];
            if (!params_->get_info(plugin_, static_cast<uint32_t>(i), &info))
                throw std::runtime_error("invalid CLAP parameter");
            double value = info.default_value;
            params_->get_value(plugin_, info.id, &value);
            values_[i].store(value);
            last_spec_[i] = std::numeric_limits<double>::quiet_NaN();
            metadata_params.push_back({{"id", info.id},
                                       {"name", info.name},
                                       {"module", info.module},
                                       {"min", info.min_value},
                                       {"max", info.max_value},
                                       {"default", info.default_value},
                                       {"flags", info.flags}});
        }
        if (!plugin_->activate(plugin_, 48000, 1, 480))
            throw std::runtime_error("CLAP activation failed");
        active_ = true;
        const auto *latency = ext<clap_plugin_latency_t>(CLAP_EXT_LATENCY);
        latency_ = latency ? latency->get(plugin_) : 0;
        restart_.store(false);
        const auto *desc = plugin_->desc;
        metadata_ = {{"id", id_},
                     {"path", path_},
                     {"format", "clap"},
                     {"name", desc->name},
                     {"vendor", desc->vendor ? desc->vendor : ""},
                     {"version", desc->version ? desc->version : ""},
                     {"inChannels", input_count_},
                     {"outChannels", output_count_},
                     {"notes", notes},
                     {"latency", latency_},
                     {"params", metadata_params}};
        ui_.watch(this, [this] {
            if (callback_.exchange(false))
                plugin_->on_main_thread(plugin_);
            const int show = show_.exchange(0);
            if (show < 0)
                close_gui();
            else if (show > 0 && window_)
                ShowWindow(window_, SW_SHOW);
            const auto *timer = ext<clap_plugin_timer_support_t>(CLAP_EXT_TIMER_SUPPORT);
            if (timer) {
                std::array<clap_id, 64> due{};
                size_t count = 0;
                const auto now = GetTickCount64();
                for (auto &[id, time] : timers_)
                    if (now - time.second >= time.first) {
                        time.second = now;
                        due[count++] = id;
                    }
                for (size_t i = 0; i < count; ++i)
                    if (timers_.contains(due[i]))
                        timer->on_timer(plugin_, due[i]);
            }
        });
    }
    void destroy() {
        ui_.unwatch(this);
        close_gui();
        if (plugin_) {
            if (active_)
                plugin_->deactivate(plugin_);
            plugin_->destroy(plugin_);
            plugin_ = nullptr;
        }
        module_.reset();
    }
    std::string save() {
        if (!state_)
            return "";
        std::vector<uint8_t> bytes;
        clap_ostream_t stream{&bytes,
                              [](const clap_ostream_t *s, const void *data, uint64_t size) -> int64_t {
                                  auto &bytes = *static_cast<std::vector<uint8_t> *>(s->ctx);
                                  if (size > 1024 * 1024 || bytes.size() + size > 1024 * 1024)
                                      return -1;
                                  const auto *begin = static_cast<const uint8_t *>(data);
                                  bytes.insert(bytes.end(), begin, begin + size);
                                  return static_cast<int64_t>(size);
                              }};
        if (!state_->save(plugin_, &stream))
            throw std::runtime_error("CLAP state save failed or exceeds 1 MiB");
        return state_encode(bytes);
    }
    static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM w, LPARAM l) {
        auto *self = reinterpret_cast<Clap *>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (message == WM_CLOSE && self) {
            self->close_gui();
            return 0;
        }
        return DefWindowProcW(window, message, w, l);
    }
    bool resize(uint32_t width, uint32_t height) {
        if (!window_ || width < 64 || height < 64 || width > 8192 || height > 8192)
            return false;
        RECT r{0, 0, static_cast<LONG>(width), static_cast<LONG>(height)};
        AdjustWindowRect(&r, WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX, FALSE);
        return SetWindowPos(window_, nullptr, 0, 0, r.right - r.left, r.bottom - r.top,
                            SWP_NOMOVE | SWP_NOZORDER) != FALSE;
    }
    void open_gui() {
        if (gui_open_.load()) {
            ShowWindow(window_, SW_SHOW);
            SetForegroundWindow(window_);
            return;
        }
        if (!gui_ || !gui_->is_api_supported(plugin_, CLAP_WINDOW_API_WIN32, false))
            throw std::runtime_error("plugin has no embedded Windows editor");
        WNDCLASSW wc{};
        wc.lpfnWndProc = window_proc;
        wc.hInstance = GetModuleHandleW(nullptr);
        wc.lpszClassName = L"SonicanvasClapEditor";
        wc.hCursor = LoadCursorW(nullptr, IDC_ARROW);
        RegisterClassW(&wc);
        window_ =
            CreateWindowExW(0, wc.lpszClassName, wide(metadata_.value("name", std::string("Plugin"))).c_str(),
                            WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX, CW_USEDEFAULT,
                            CW_USEDEFAULT, 640, 480, nullptr, nullptr, wc.hInstance, nullptr);
        if (!window_)
            throw std::runtime_error("cannot create plugin window");
        SetWindowLongPtrW(window_, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(this));
        if (!gui_->create(plugin_, CLAP_WINDOW_API_WIN32, false)) {
            DestroyWindow(window_);
            window_ = nullptr;
            throw std::runtime_error("plugin editor creation failed");
        }
        gui_created_ = true;
        clap_window_t parent{};
        parent.api = CLAP_WINDOW_API_WIN32;
        parent.win32 = window_;
        uint32_t w = 640, h = 480;
        if (!gui_->set_parent(plugin_, &parent) || !gui_->get_size(plugin_, &w, &h) || !resize(w, h) ||
            !gui_->show(plugin_)) {
            close_gui();
            throw std::runtime_error("plugin editor embedding failed");
        }
        gui_open_.store(true);
        ShowWindow(window_, SW_SHOW);
        SetForegroundWindow(window_);
    }
    void close_gui() {
        if (gui_created_) {
            gui_->hide(plugin_);
            gui_->destroy(plugin_);
            gui_created_ = false;
        }
        if (window_) {
            DestroyWindow(window_);
            window_ = nullptr;
        }
        gui_open_.store(false);
    }
    PluginUi &ui_;
    std::string path_, id_;
    std::unique_ptr<Module> module_;
    const clap_plugin_t *plugin_ = nullptr;
    clap_host_t host_{};
    const clap_plugin_params_t *params_ = nullptr;
    const clap_plugin_gui_t *gui_ = nullptr;
    const clap_plugin_state_t *state_ = nullptr;
    std::vector<std::array<float, graph_quantum>> input_, output_;
    std::vector<float *> input_ptrs_, output_ptrs_;
    std::vector<clap_audio_buffer_t> input_buses_, output_buses_;
    size_t input_count_ = 0, output_count_ = 0, param_count_ = 0, event_count_ = 0;
    std::array<Event, 8192> events_{};
    std::array<clap_param_info_t, 4096> param_info_{};
    std::array<std::atomic<double>, 4096> values_{};
    std::array<double, 4096> last_spec_{};
    bool active_ = false, processing_ = false, native_notes_ = false, gui_created_ = false;
    uint32_t latency_ = 0;
    int64_t sample_time_ = 0;
    Json metadata_;
    std::atomic<DWORD> audio_thread_{0};
    std::atomic_bool callback_{false}, failed_{false}, restart_{false}, dirty_{false}, gui_open_{false};
    std::atomic<int> show_{0};
    std::atomic<uint64_t> edited_{0};
    HWND window_ = nullptr;
    clap_id timer_id_ = 0;
    std::unordered_map<clap_id, std::pair<uint32_t, uint64_t>> timers_;
};
} // namespace
std::shared_ptr<GraphStream> make_clap(const GraphNode &node) {
    return std::make_shared<Clap>(node);
}
Json probe_clap(const std::wstring &path) {
    return PluginUi::instance().invoke([&] {
        Module module(path);
        Json found = Json::array();
        const auto count = module.factory->get_plugin_count(module.factory);
        if (count > 4096)
            throw std::runtime_error("too many CLAP descriptors");
        // A small discovery instance obtains port counts before the full host is
        // constructed. It never processes or shows a window during scanning.
        clap_host_t host{CLAP_VERSION,
                         nullptr,
                         "Sonicanvas",
                         "Sonicanvas",
                         "https://github.com/open-string/sonicanvas",
                         "1.1.0",
                         [](const clap_host_t *, const char *) -> const void * { return nullptr; },
                         [](const clap_host_t *) {},
                         [](const clap_host_t *) {},
                         [](const clap_host_t *) {}};
        for (uint32_t i = 0; i < count; ++i) {
            const auto *desc = module.factory->get_plugin_descriptor(module.factory, i);
            if (!desc || !desc->id)
                continue;
            const auto *plugin = module.factory->create_plugin(module.factory, &host, desc->id);
            if (!plugin)
                continue;
            size_t inputs = 0, outputs = 0;
            bool ok = plugin->init(plugin);
            if (ok) {
                const auto *ports = static_cast<const clap_plugin_audio_ports_t *>(
                    plugin->get_extension(plugin, CLAP_EXT_AUDIO_PORTS));
                if (ports)
                    for (bool input : {true, false})
                        for (uint32_t j = 0; j < ports->count(plugin, input); ++j) {
                            clap_audio_port_info_t info{};
                            if (ports->get(plugin, j, input, &info))
                                (input ? inputs : outputs) += info.channel_count;
                        }
            }
            const std::string id = desc->id;
            plugin->destroy(plugin);
            if (ok && outputs > 0 && inputs <= 64 && outputs <= 64) {
                GraphNode node{};
                node.reference = {{"path", utf8(path)}, {"pluginId", id}};
                node.parameters = Json::object();
                node.inputs = inputs;
                node.channels = outputs;
                auto instance = std::make_unique<Clap>(node);
                found.push_back(instance->command("plugin.metadata", Json::object()));
            }
        }
        return found;
    });
}
} // namespace sonicanvas::win
