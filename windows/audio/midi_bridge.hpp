// SPDX-License-Identifier: MIT
#pragma once
#include "platform.hpp"
#include "discovery.hpp"
#include "win_support.hpp"
#include <chrono>
#include <sonicanvas/audio_graph.hpp>
#include <thread>
namespace sonicanvas::win {
class MidiBridge final {
public:
  explicit MidiBridge(const std::string &name, bool probe = false) {
    wchar_t executable[32768]{};
    check_win(GetModuleFileNameW(nullptr, executable, 32768) != 0,
              "find MIDI helper");
    const auto directory = std::filesystem::path(executable).parent_path();
    auto path = directory / L"sc-midi-service.exe";
    // Release packages share one self-contained runtime. Keep the separate
    // publish directory supported for native development builds.
    if (!std::filesystem::is_regular_file(path))
      path = directory / L"midi-service" / L"sc-midi-service.exe";
    if (!std::filesystem::is_regular_file(path))
      throw std::runtime_error(
          "Windows MIDI Services helper is missing from this package");
    SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
    HANDLE child_in, parent_in, parent_out, child_out;
    check_win(CreatePipe(&child_in, &parent_in, &sa, 0), "MIDI input pipe");
    Handle input(child_in);
    write_ = std::make_unique<Handle>(parent_in);
    check_win(CreatePipe(&parent_out, &child_out, &sa, 0), "MIDI output pipe");
    Handle output(child_out);
    read_ = std::make_unique<Handle>(parent_out);
    check_win(SetHandleInformation(write_->get(), HANDLE_FLAG_INHERIT, 0),
              "MIDI write ownership");
    check_win(SetHandleInformation(read_->get(), HANDLE_FLAG_INHERIT, 0),
              "MIDI read ownership");
    // Names come from our node UUID, never an arbitrary command fragment.
    for (char c : name)
      if (!isalnum(static_cast<unsigned char>(c)) && c != '-' && c != ' ')
        throw std::runtime_error("invalid internal virtual MIDI name");
    std::wstring command =
        L"\"" + path.wstring() + L"\" " +
        (probe ? L"--probe" : L"--name \"" + wide(name) + L"\"");
    HANDLE inherited[] = {child_in, child_out};
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &size);
    std::vector<uint8_t> storage(size);
    auto *attributes =
        reinterpret_cast<PPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    check_win(InitializeProcThreadAttributeList(attributes, 1, 0, &size),
              "MIDI process attributes");
    struct Cleanup {
      PPROC_THREAD_ATTRIBUTE_LIST p;
      ~Cleanup() { DeleteProcThreadAttributeList(p); }
    } cleanup{attributes};
    check_win(UpdateProcThreadAttribute(
                  attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
                  sizeof(inherited), nullptr, nullptr),
              "MIDI handle allowlist");
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.lpAttributeList = attributes;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = child_in;
    startup.StartupInfo.hStdOutput = child_out;
    startup.StartupInfo.hStdError = child_out;
    PROCESS_INFORMATION info{};
    check_win(
        CreateProcessW(
            path.c_str(), command.data(), nullptr, nullptr, TRUE,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW | CREATE_SUSPENDED,
            nullptr, path.parent_path().c_str(), &startup.StartupInfo, &info),
        "start MIDI Services helper");
    process_ = std::make_unique<Handle>(info.hProcess);
    Handle thread(info.hThread);
    job_ = std::make_unique<Handle>(CreateJobObjectW(nullptr, nullptr));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job_->get(), JobObjectExtendedLimitInformation,
                                 &limits, sizeof(limits)) ||
        !AssignProcessToJobObject(job_->get(), process_->get())) {
      TerminateProcess(process_->get(), 1);
      check_win(FALSE, "MIDI helper lifetime");
    }
    check_win(ResumeThread(thread.get()) != static_cast<DWORD>(-1),
              "resume MIDI helper");
    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::seconds(12);
    std::string line;
    while (std::chrono::steady_clock::now() < deadline) {
      DWORD available = 0;
      if (!PeekNamedPipe(read_->get(), nullptr, 0, nullptr, &available,
                         nullptr))
        break;
      if (available) {
        char c = 0;
        DWORD count = 0;
        if (!ReadFile(read_->get(), &c, 1, &count, nullptr) || !count)
          break;
        if (c == '\n') {
          constexpr const char *prefix = "SONICANVAS_MIDI_RESULT ";
          if (line.starts_with(prefix)) {
            info_ = Json::parse(line.substr(std::strlen(prefix)));
            if (!probe && !info_.value("available", false))
              throw std::runtime_error(info_.value(
                  "error", std::string("Windows MIDI Services virtual "
                                       "transport is unavailable")));
            return;
          }
          line.clear();
        } else if (line.size() < 65536)
          line += c;
      } else if (WaitForSingleObject(process_->get(), 10) == WAIT_OBJECT_0)
        break;
    }
    throw std::runtime_error(
        "Windows MIDI Services helper did not become ready");
  }
  ~MidiBridge() { stop(); }
  void stop() noexcept {
    if (process_) {
      TerminateProcess(process_->get(), 0);
      WaitForSingleObject(process_->get(), 1000);
    }
  }
  bool running() const noexcept {
    return process_ && WaitForSingleObject(process_->get(), 0) == WAIT_TIMEOUT;
  }
  const Json &info() const { return info_; }
  bool send(const uint8_t *bytes, size_t size) noexcept {
    try {
      if (!running())
        return false;
      Json data = Json::array();
      for (size_t i = 0; i < size; ++i)
        data.push_back(bytes[i]);
      const auto line = data.dump() + "\n";
      size_t at = 0;
      while (at < line.size()) {
        DWORD wrote = 0;
        if (!WriteFile(write_->get(), line.data() + at,
                       static_cast<DWORD>(line.size() - at), &wrote, nullptr) ||
            !wrote)
          return false;
        at += wrote;
      }
      return true;
    } catch (...) {
      return false;
    }
  }

private:
  std::unique_ptr<Handle> write_, read_, process_, job_;
  Json info_ = Json::object();
};
inline Json midi_service_capability() {
  if(platform_info().value("build",0u)<26100u)return {{"available",false},{"reason","Windows MIDI Services requires Windows 11 24H2 or later; WinMM hardware MIDI remains available"}};
  static Json cached = {{"available", false}};
  static auto next = std::chrono::steady_clock::time_point{};
  if (std::chrono::steady_clock::now() >= next) {
    next = std::chrono::steady_clock::now() + std::chrono::seconds(30);
    try {
      MidiBridge probe("", true);
      cached = probe.info();
    } catch (const std::exception &e) {
      cached = {{"available", false}, {"error", e.what()}};
    }
  }
  return cached;
}
} // namespace sonicanvas::win
