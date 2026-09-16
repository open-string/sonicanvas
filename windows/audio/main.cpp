// SPDX-License-Identifier: MIT
#include "wasapi.hpp"
#include "plugin_host.hpp"
#include "platform.hpp"
#include <windows.h>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cwchar>
#include <iostream>
#include <limits>
#include <stdexcept>
#include <string>

namespace sonicanvas::win { int run_native_core();int route_guardian(uint32_t,const std::wstring&); }

namespace {
std::atomic_bool cancelled{false};
BOOL WINAPI on_console(DWORD event) {
    if (event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT) {
        cancelled.store(true, std::memory_order_relaxed);
        return TRUE;
    }
    return FALSE;
}
uint32_t integer(const std::wstring& text, uint32_t maximum, const char* name) {
    if (text.empty()) throw std::runtime_error(std::string(name) + " must be an integer");
    uint64_t result = 0;
    for (wchar_t ch : text) {
        if (ch < L'0' || ch > L'9') throw std::runtime_error(std::string(name) + " must be a positive integer");
        result = result * 10 + static_cast<unsigned>(ch - L'0');
        if (result > maximum) throw std::runtime_error(std::string(name) + " is out of range");
    }
    if (result == 0) throw std::runtime_error(std::string(name) + " must be greater than zero");
    return static_cast<uint32_t>(result);
}
double number(const std::wstring& text, double minimum, double maximum, const char* name) {
    wchar_t* end = nullptr;
    errno = 0;
    const double result = std::wcstod(text.c_str(), &end);
    if (text.empty() || end != text.c_str() + text.size() || errno == ERANGE ||
        !std::isfinite(result) || result < minimum || result > maximum)
        throw std::runtime_error(std::string(name) + " is out of range");
    return result;
}
void help() {
    std::cout <<
        "Sonicanvas Windows audio core\n"
        "  sc-audio-win core  (JSON-line graph protocol on stdin/stdout)\n"
        "  sc-audio-win list\n"
        "  sc-audio-win diagnose  (OS and real process-loopback capability probe)\n"
        "  sc-audio-win capture-process --pid PID --out FILE [--seconds 10] [--exclude-tree]\n"
        "  sc-audio-win capture-input --out FILE [--endpoint ID] [--seconds 10]\n"
        "  sc-audio-win capture-output --out FILE [--endpoint ID] [--seconds 10]\n"
        "  sc-audio-win tone --endpoint ID [--seconds 10] [--frequency 440] [--gain 0.05]\n"
        "Capture is PCM16 stereo / 48000 Hz; unsupported format negotiation fails explicitly.\n"
        "IDs are opaque strings returned by list. Output files are created exclusively.\n"
        "Ctrl+C stops and finalizes the WAV. Silent or zero-frame results are reported.\n"
        "No virtual driver is installed or fabricated by this tool.\n";
}
} // namespace

int wmain(int argc, wchar_t** argv) {
    using namespace sonicanvas::win;
    try {
        if (argc == 1 || (argc == 2 && std::wstring(argv[1]) == L"--help")) { help(); return 0; }
        const std::wstring command(argv[1]);
        if(command==L"diagnose") {if(argc!=2)throw std::runtime_error("diagnose accepts no options");std::cout<<probe_process_loopback().dump()<<'\n';return 0;}
        if(command==L"plugin-worker") {if(argc!=5)throw std::runtime_error("invalid plugin worker handles");return plugin_worker(std::stoull(argv[2]),std::stoull(argv[3]),std::stoull(argv[4]));}
        if(command==L"route-guardian") {if(argc!=4)throw std::runtime_error("route-guardian requires parent PID and journal");return route_guardian(integer(argv[2],std::numeric_limits<uint32_t>::max(),"parent PID"),argv[3]);}
        if(command==L"plugin-probe") {if(argc!=3)throw std::runtime_error("plugin-probe requires a bundle path");const auto result=probe_plugin(argv[2]);std::cout<<"SONICANVAS_PLUGIN_RESULT "<<result.dump()<<std::endl;return 0;}
        if (command == L"core") { if(argc!=2)throw std::runtime_error("core accepts no options");return run_native_core(); }
        if (command == L"list") {
            if (argc != 2) throw std::runtime_error("list accepts no options");
            const auto endpoints = list_endpoints();
            std::cout << "{\"ok\":true,\"data\":" << endpoints << "}\n";
            return 0;
        }
        const bool play_tone = command == L"tone";
        CaptureOptions options;
        if (command == L"capture-process") options.kind = CaptureKind::process;
        else if (command == L"capture-input") options.kind = CaptureKind::input;
        else if (command == L"capture-output") options.kind = CaptureKind::output_loopback;
        else if (!play_tone) throw std::runtime_error("unknown command; use --help");
        double frequency = 440.0, gain = 0.05;
        bool seen_pid = false, seen_endpoint = false, seen_out = false, seen_seconds = false;
        bool seen_frequency = false, seen_gain = false;
        for (int i = 2; i < argc; ++i) {
            const std::wstring flag(argv[i]);
            if (flag == L"--exclude-tree" && !play_tone && options.kind == CaptureKind::process) {
                if (options.exclude_tree) throw std::runtime_error("duplicate --exclude-tree");
                options.exclude_tree = true;
                continue;
            }
            if (i + 1 >= argc) throw std::runtime_error("missing option value");
            const std::wstring value(argv[++i]);
            if (flag == L"--pid" && !play_tone && options.kind == CaptureKind::process && !seen_pid) {
                options.pid = integer(value, std::numeric_limits<uint32_t>::max(), "pid"); seen_pid = true;
            } else if (flag == L"--out" && !play_tone && !seen_out) {
                if (value.empty()) throw std::runtime_error("--out must not be empty");
                options.file = value; seen_out = true;
            } else if (flag == L"--seconds" && !seen_seconds) {
                options.seconds = integer(value, 3600, "seconds"); seen_seconds = true;
            } else if (flag == L"--endpoint" && (play_tone || options.kind != CaptureKind::process) && !seen_endpoint) {
                if (value.empty()) throw std::runtime_error("--endpoint must not be empty");
                options.endpoint = value; seen_endpoint = true;
            } else if (flag == L"--frequency" && play_tone && !seen_frequency) {
                frequency = number(value, 20, 20000, "frequency"); seen_frequency = true;
            } else if (flag == L"--gain" && play_tone && !seen_gain) {
                gain = number(value, 0, 0.5, "gain"); seen_gain = true;
            } else throw std::runtime_error("unknown, duplicate or inapplicable option");
        }
        if (play_tone && !seen_endpoint) throw std::runtime_error("tone requires explicit --endpoint");
        if (!play_tone && !seen_out) throw std::runtime_error("capture requires --out");
        if (!play_tone && options.kind == CaptureKind::process && !seen_pid) throw std::runtime_error("capture-process requires --pid");
        if (!SetConsoleCtrlHandler(on_console, TRUE)) throw std::runtime_error("cannot register Ctrl+C handler");
        if (play_tone) {
            tone(options.endpoint, options.seconds, frequency, gain, cancelled);
            std::cout << "{\"ok\":true,\"data\":{\"cancelled\":" << (cancelled.load() ? "true" : "false") << "}}\n";
            return 0;
        }
        const auto result = capture(options, cancelled);
        const auto output_path = json_string(options.file.wstring());
        std::cout << "{\"ok\":" << (result.frames == 0 ? "false" : "true") << ",\"data\":{\"file\":" << output_path
            << ",\"frames\":" << result.frames << ",\"packets\":" << result.packets
            << ",\"silentFrames\":" << result.silent_frames << ",\"discontinuities\":" << result.discontinuities
            << ",\"timestampErrors\":" << result.timestamp_errors << ",\"rate\":48000,\"channels\":2"
            << ",\"cancelled\":" << (cancelled.load() ? "true" : "false")
            << ",\"state\":\"" << (result.frames == 0 ? "no-data" : (result.frames == result.silent_frames ? "silent" : "captured"))
            << "\"}}\n";
        return result.frames == 0 ? 3 : 0;
    } catch (const std::exception& error) {
        // Runtime diagnostics may use UTF-8 or the Windows ANSI code page.
        // Decode before JSON encoding; byte-wise wchar_t widening corrupts text.
        std::string encoded = "\"unavailable diagnostic\"";
        try {
            const char* message = error.what();
            UINT page = CP_UTF8;
            DWORD flags = MB_ERR_INVALID_CHARS;
            int count = MultiByteToWideChar(page, flags, message, -1, nullptr, 0);
            if (!count) {
                page = CP_ACP;
                flags = 0;
                count = MultiByteToWideChar(page, flags, message, -1, nullptr, 0);
            }
            if (count > 0) {
                std::wstring wide(static_cast<size_t>(count), L'\0');
                if (MultiByteToWideChar(page, flags, message, -1, wide.data(), count)) {
                    wide.pop_back();
                    encoded = sonicanvas::win::json_string(wide);
                }
            }
        } catch (...) { /* Keep the fallback diagnostic valid JSON. */ }
        std::cerr << "{\"ok\":false,\"error\":" << encoded << "}\n";
        return 1;
    }
}
