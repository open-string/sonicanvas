// SPDX-License-Identifier: MIT
// A real loadable test plugin. This fixture is never distributed as a product
// plugin; it checks host ABI, thread contracts, notes, latency, state and GUI.
#include <array>
#include <atomic>
#include <clap/clap.h>
#include <clap/ext/thread-check.h>
#include <cmath>
#include <cstring>
#include <string>
#include <windows.h>
namespace {
constexpr const char *features[] = {CLAP_PLUGIN_FEATURE_INSTRUMENT, CLAP_PLUGIN_FEATURE_AUDIO_EFFECT,
                                    nullptr};
const clap_plugin_descriptor_t descriptor = {CLAP_VERSION,
                                             "org.sonicanvas.test.clap",
                                             "Sonicanvas CLAP Test",
                                             "Sonicanvas",
                                             "",
                                             "",
                                             "",
                                             "1.0",
                                             "Host acceptance fixture",
                                             features};
struct Fixture {
    clap_plugin_t plugin{};
    const clap_host_t *host;
    std::atomic<double> gain{.5};
    std::atomic_bool edited{false};
    bool note = false;
    double phase = 0;
    int pitch = 60;
    std::array<std::array<float, 37>, 2> delay{};
    size_t cursor = 0;
    HWND window = nullptr;
    bool thread(bool main) {
        const auto *ext =
            static_cast<const clap_host_thread_check_t *>(host->get_extension(host, CLAP_EXT_THREAD_CHECK));
        return !ext || (main ? ext->is_main_thread(host) : ext->is_audio_thread(host));
    }
    static Fixture &get(const clap_plugin_t *p) {
        return *static_cast<Fixture *>(p->plugin_data);
    }
    static LRESULT CALLBACK procedure(HWND window, UINT message, WPARAM w, LPARAM l) {
        auto *self = reinterpret_cast<Fixture *>(GetWindowLongPtrW(window, GWLP_USERDATA));
        if (message == WM_LBUTTONDOWN && self) {
            self->gain.store(self->gain.load() < .7 ? .75 : .25);
            self->edited.store(true);
            SetWindowTextW(window, L"Fixture gain changed");
            return 0;
        }
        return DefWindowProcW(window, message, w, l);
    }
    explicit Fixture(const clap_host_t *h) : host(h) {
        plugin = {&descriptor,
                  this,
                  [](const clap_plugin_t *p) { return get(p).thread(true); },
                  [](const clap_plugin_t *p) { delete &get(p); },
                  [](const clap_plugin_t *p, double rate, uint32_t, uint32_t max) {
                      return get(p).thread(true) && rate == 48000 && max <= 480;
                  },
                  [](const clap_plugin_t *) {},
                  [](const clap_plugin_t *p) { return get(p).thread(false); },
                  [](const clap_plugin_t *) {},
                  [](const clap_plugin_t *p) {
                      auto &s = get(p);
                      s.note = false;
                      s.delay = {};
                  },
                  [](const clap_plugin_t *p, const clap_process_t *process) -> clap_process_status {
                      auto &s = get(p);
                      if (!s.thread(false))
                          return CLAP_PROCESS_ERROR;
                      uint32_t event = 0;
                      for (uint32_t f = 0; f < process->frames_count; ++f) {
                          while (event < process->in_events->size(process->in_events)) {
                              const auto *e = process->in_events->get(process->in_events, event);
                              if (e->time > f)
                                  break;
                              ++event;
                              if(e->type==CLAP_EVENT_MIDI_SYSEX) {
                                  const auto* msg=reinterpret_cast<const clap_event_midi_sysex_t*>(e);
                                  if(msg->size==5 && msg->buffer[0]==0xf0 && msg->buffer[1]==0x7d && msg->buffer[2]==0x7e) {if(msg->buffer[3]==1)TerminateProcess(GetCurrentProcess(),77);if(msg->buffer[3]==2)Sleep(INFINITE);}
                                  if(msg->size==5 && msg->buffer[0]==0xf0 && msg->buffer[1]==0x7d && msg->buffer[2]==1 && msg->buffer[4]==0xf7) {s.note=msg->buffer[3]!=0;s.pitch=69;}
                              }
                              if (e->type == CLAP_EVENT_PARAM_VALUE)
                                  s.gain.store(reinterpret_cast<const clap_event_param_value_t *>(e)->value);
                              if (e->type == CLAP_EVENT_NOTE_ON) {
                                  s.note = true;
                                  s.pitch = reinterpret_cast<const clap_event_note_t *>(e)->key;
                              }
                              if (e->type == CLAP_EVENT_NOTE_OFF || e->type == CLAP_EVENT_NOTE_CHOKE)
                                  s.note = false;
                          }
                          s.phase += 6.283185307179586 * 440 * std::pow(2, (s.pitch - 69) / 12.0) / 48000;
                          const auto synth = s.note ? static_cast<float>(.2 * std::sin(s.phase)) : 0.0f;
                          for (size_t c = 0; c < 2; ++c) {
                              const auto input =
                                  process->audio_inputs_count ? process->audio_inputs[0].data32[c][f] : 0.0f;
                              process->audio_outputs[0].data32[c][f] = s.delay[c][s.cursor];
                              s.delay[c][s.cursor] = (input + synth) * static_cast<float>(s.gain.load());
                          }
                          s.cursor = (s.cursor + 1) % 37;
                      }
                      if (s.edited.exchange(false)) {
                          clap_event_param_value_t e{};
                          e.header = {sizeof(e), 0, CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_PARAM_VALUE, 0};
                          e.param_id = 7;
                          e.note_id = -1;
                          e.port_index = -1;
                          e.channel = -1;
                          e.key = -1;
                          e.value = s.gain.load();
                          process->out_events->try_push(process->out_events, &e.header);
                      }
                      return CLAP_PROCESS_CONTINUE;
                  },
                  extension,
                  [](const clap_plugin_t *) {}};
    }
    static const void *extension(const clap_plugin_t *, const char *id) {
        static const clap_plugin_audio_ports_t audio{
            [](const clap_plugin_t *, bool) -> uint32_t { return 1; },
            [](const clap_plugin_t *, uint32_t index, bool, clap_audio_port_info_t *info) {
                if (index)
                    return false;
                *info = {};
                info->id = 0;
                std::strcpy(info->name, "Stereo");
                info->flags = CLAP_AUDIO_PORT_IS_MAIN;
                info->channel_count = 2;
                info->port_type = CLAP_PORT_STEREO;
                info->in_place_pair = CLAP_INVALID_ID;
                return true;
            }};
        static const clap_plugin_note_ports_t notes{
            [](const clap_plugin_t *, bool input) -> uint32_t { return input ? 1u : 0u; },
            [](const clap_plugin_t *, uint32_t i, bool input, clap_note_port_info_t *info) {
                if (i || !input)
                    return false;
                *info = {};
                info->id = 0;
                info->supported_dialects = CLAP_NOTE_DIALECT_CLAP | CLAP_NOTE_DIALECT_MIDI;
                info->preferred_dialect = CLAP_NOTE_DIALECT_CLAP;
                return true;
            }};
        static const clap_plugin_latency_t latency{[](const clap_plugin_t *) -> uint32_t { return 37; }};
        static const clap_plugin_params_t params{
            [](const clap_plugin_t *) -> uint32_t { return 1; },
            [](const clap_plugin_t *, uint32_t index, clap_param_info_t *info) {
                if (index)
                    return false;
                *info = {};
                info->id = 7;
                info->flags = CLAP_PARAM_IS_AUTOMATABLE;
                std::strcpy(info->name, "Gain");
                info->min_value = 0;
                info->max_value = 1;
                info->default_value = .5;
                return true;
            },
            [](const clap_plugin_t *p, clap_id id, double *value) {
                if (id != 7)
                    return false;
                *value = get(p).gain.load();
                return true;
            },
            [](const clap_plugin_t *, clap_id, double, char *, uint32_t) { return false; },
            [](const clap_plugin_t *, clap_id, const char *, double *) { return false; },
            [](const clap_plugin_t *, const clap_input_events_t *, const clap_output_events_t *) {}};
        static const clap_plugin_state_t state{
            [](const clap_plugin_t *p, const clap_ostream_t *stream) {
                const double value = get(p).gain.load();
                return get(p).thread(true) && stream->write(stream, &value, sizeof(value)) == sizeof(value);
            },
            [](const clap_plugin_t *p, const clap_istream_t *stream) {
                double value = 0;
                if (!get(p).thread(true) || stream->read(stream, &value, sizeof(value)) != sizeof(value))
                    return false;
                get(p).gain.store(value);
                return true;
            }};
        static const clap_plugin_gui_t gui{
            [](const clap_plugin_t *, const char *api, bool floating) {
                return !floating && std::strcmp(api, CLAP_WINDOW_API_WIN32) == 0;
            },
            [](const clap_plugin_t *, const char **api, bool *floating) {
                *api = CLAP_WINDOW_API_WIN32;
                *floating = false;
                return true;
            },
            [](const clap_plugin_t *p, const char *, bool) {
                if (!get(p).thread(true))
                    return false;
                WNDCLASSW wc{};
                wc.lpfnWndProc = procedure;
                wc.hInstance = GetModuleHandleW(nullptr);
                wc.lpszClassName = L"SonicanvasFixture";
                RegisterClassW(&wc);
                return true;
            },
            [](const clap_plugin_t *p) {
                if (get(p).window)
                    DestroyWindow(get(p).window);
                get(p).window = nullptr;
            },
            [](const clap_plugin_t *, double) { return true; },
            [](const clap_plugin_t *, uint32_t *w, uint32_t *h) {
                *w = 320;
                *h = 160;
                return true;
            },
            [](const clap_plugin_t *) { return false; },
            [](const clap_plugin_t *, clap_gui_resize_hints_t *) { return false; },
            [](const clap_plugin_t *, uint32_t *, uint32_t *) { return true; },
            [](const clap_plugin_t *, uint32_t, uint32_t) { return true; },
            [](const clap_plugin_t *p, const clap_window_t *parent) {
                auto &s = get(p);
                s.window = CreateWindowExW(
                    0, L"SonicanvasFixture", L"Click to change gain", WS_CHILD | WS_VISIBLE, 0, 0, 320, 160,
                    static_cast<HWND>(parent->win32), nullptr, GetModuleHandleW(nullptr), nullptr);
                if (s.window)
                    SetWindowLongPtrW(s.window, GWLP_USERDATA, reinterpret_cast<LONG_PTR>(&s));
                return s.window != nullptr;
            },
            [](const clap_plugin_t *, const clap_window_t *) { return false; },
            [](const clap_plugin_t *, const char *) {},
            [](const clap_plugin_t *p) {
                ShowWindow(get(p).window, SW_SHOW);
                return true;
            },
            [](const clap_plugin_t *p) {
                ShowWindow(get(p).window, SW_HIDE);
                return true;
            }};
        if (std::strcmp(id, CLAP_EXT_AUDIO_PORTS) == 0)
            return &audio;
        if (std::strcmp(id, CLAP_EXT_NOTE_PORTS) == 0)
            return &notes;
        if (std::strcmp(id, CLAP_EXT_LATENCY) == 0)
            return &latency;
        if (std::strcmp(id, CLAP_EXT_PARAMS) == 0)
            return &params;
        if (std::strcmp(id, CLAP_EXT_STATE) == 0)
            return &state;
        if (std::strcmp(id, CLAP_EXT_GUI) == 0)
            return &gui;
        return nullptr;
    }
};
const clap_plugin_factory_t factory{
    [](const clap_plugin_factory_t *) -> uint32_t { return 1; },
    [](const clap_plugin_factory_t *, uint32_t i) -> const clap_plugin_descriptor_t * {
        return i ? nullptr : &descriptor;
    },
    [](const clap_plugin_factory_t *, const clap_host_t *host, const char *id) -> const clap_plugin_t * {
        return std::strcmp(id, descriptor.id) == 0 ? &(new Fixture(host))->plugin : nullptr;
    }};
} // namespace
extern "C" __declspec(dllexport) const clap_plugin_entry_t clap_entry = {
    CLAP_VERSION, [](const char *) { return true; }, [] {},
    [](const char *id) -> const void * {
        return std::strcmp(id, CLAP_PLUGIN_FACTORY_ID) == 0 ? &factory : nullptr;
    }};
