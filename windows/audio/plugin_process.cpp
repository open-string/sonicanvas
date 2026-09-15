// SPDX-License-Identifier: MIT
// Fault isolation, not a security sandbox. Only these anonymous IPC handles are
// inherited; a job object terminates workers if the owning audio core exits.
#include "plugin_host.hpp"
#include <cstring>
#include <map>
namespace sonicanvas::win {
namespace {
constexpr size_t json_capacity = 4 * 1024 * 1024;
struct Shared {
  uint32_t operation = 0, request_size = 0, response_size = 0, status_size = 0,
           frames = 0, parameter_size = 0;
  std::array<char, json_capacity> request{}, response{};
  std::array<char, 256 * 1024> status{};
  std::array<float, 64 * graph_quantum> input{}, output{};
  MidiBatch midi;
};
class View {
public:
  explicit View(HANDLE mapping)
      : data(static_cast<Shared *>(MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS,
                                                 0, 0, sizeof(Shared)))) {
    if (!data)
      check_win(FALSE, "map plugin IPC");
  }
  ~View() { UnmapViewOfFile(data); }
  Shared *data;
};
std::mutex faults_lock;
std::map<std::string, std::string> faults;
void put_json(const Json &json, char *target, size_t capacity, uint32_t &size) {
  const auto text = json.dump();
  if (text.size() > capacity)
    throw std::runtime_error("plugin IPC JSON capacity exceeded");
  std::memcpy(target, text.data(), text.size());
  size = static_cast<uint32_t>(text.size());
}
Json get_json(const char *text, uint32_t size, size_t capacity) {
  if (size > capacity)
    throw std::runtime_error("invalid plugin IPC response length");
  return Json::parse(text, text + size);
}
class ProcessPlugin final : public GraphStream {
public:
  explicit ProcessPlugin(const GraphNode &node) : node_(node) {
    {
      std::lock_guard fault_guard(faults_lock);
      if (auto found = faults.find(node.id); found != faults.end()) {
        error_ = found->second;
        return;
      }
    }
    try {
      start();
    } catch (const std::exception &e) {
      fail(e.what());
    }
  }
  ~ProcessPlugin() override { stop(); }
  void read(float *, size_t) noexcept override {}
  void write(const float *, size_t) noexcept override {}
  void process(const GraphNode &node, const float *input, float *output,
               size_t frames, const MidiBatch &midi) noexcept override {
    std::lock_guard guard(ipc_lock_);
    if (!error_.empty() || !view_)
      return;
    if (frames > graph_quantum || node.inputs > 64 || node.channels > 64) {
      fail("plugin IPC channel/frame limit");
      return;
    }
    auto &data = *view_->data;
    data.frames = static_cast<uint32_t>(frames);
    data.midi = midi;
    std::copy_n(input, node.inputs * frames, data.input.begin());
    data.parameter_size = 0;
    if (parameters_ != node.plugin_spec) {
      if (node.plugin_spec.size() > data.request.size()) {
        fail("plugin parameters exceed IPC limit");
        return;
      }
      std::memcpy(data.request.data(), node.plugin_spec.data(),
                  node.plugin_spec.size());
      data.parameter_size = static_cast<uint32_t>(node.plugin_spec.size());
      // No JSON serialization in the graph callback. The string capacity
      // is reserved up front; larger edits recreate this binding.
      if (node.plugin_spec.size() > parameters_.capacity()) {
        fail("plugin parameter capacity exceeded");
        return;
      }
      parameters_.assign(node.plugin_spec);
    }
    data.operation = 1;
    if (!exchange(100))
      return;
    std::copy_n(data.output.begin(), node.channels * frames, output);
  }
  void audio_stop() noexcept override {
    std::lock_guard guard(ipc_lock_);
    if (view_ && error_.empty()) {
      view_->data->operation = 3;
      exchange(100);
    }
  }
  Json status() const override {
    std::lock_guard guard(ipc_lock_);
    Json result = Json::object();
    if (view_ && view_->data->status_size)
      try {
        result = get_json(view_->data->status.data(), view_->data->status_size,
                          view_->data->status.size());
      } catch (...) {
      }
    result["isolated"] = true;
    result["workerPid"] = pid_;
    if (!error_.empty()) {
      result["running"] = false;
      result["quarantined"] = true;
      result["error"] = error_;
    }
    return result;
  }
  Json command(const std::string &method, const Json &params) override {
    std::lock_guard guard(ipc_lock_);
    if (method == "plugin.retry") {
      stop();
      error_.clear();
      if (params.contains("parameters"))
        node_.parameters = params.at("parameters");
      {
        std::lock_guard fault_guard(faults_lock);
        faults.erase(node_.id);
      }
      try {
        start();
      } catch (const std::exception &e) {
        fail(e.what());
      }
      if (!error_.empty())
        throw std::runtime_error(error_);
      return status();
    }
    if (!error_.empty())
      throw std::runtime_error(error_ + "; retry this plugin explicitly");
    auto &data = *view_->data;
    put_json({{"method", method}, {"params", params}}, data.request.data(),
             data.request.size(), data.request_size);
    data.operation = 2;
    if (!exchange(6000))
      throw std::runtime_error(error_);
    auto response = get_json(data.response.data(), data.response_size,
                             data.response.size());
    if (response.contains("error"))
      throw std::runtime_error(response["error"].get<std::string>());
    return response.at("result");
  }

private:
  void fail(const std::string &reason) noexcept {
    try {
      error_ = reason;
      std::lock_guard fault_guard(faults_lock);
      faults[node_.id] = reason;
    } catch (...) {
    }
    if (process_)
      TerminateProcess(process_->get(), 1);
  }
  bool exchange(DWORD timeout) noexcept {
    SetEvent(request_->get());
    HANDLE wait[] = {response_->get(), process_->get()};
    const auto result = WaitForMultipleObjects(2, wait, FALSE, timeout);
    if (result == WAIT_OBJECT_0)
      return true;
    fail(result == WAIT_TIMEOUT
             ? "Plugin exceeded its response deadline and was stopped"
             : "Plugin process exited unexpectedly");
    return false;
  }
  void stop() noexcept {
    if (process_) {
      if (error_.empty() && view_) {
        view_->data->operation = 4;
        exchange(1000);
      }
      if (WaitForSingleObject(process_->get(), 100) != WAIT_OBJECT_0)
        TerminateProcess(process_->get(), 0);
      WaitForSingleObject(process_->get(), 1000);
    }
    process_.reset();
    job_.reset();
    view_.reset();
    mapping_.reset();
    request_.reset();
    response_.reset();
  }
  void start() {
    SECURITY_ATTRIBUTES sa{sizeof(sa), nullptr, TRUE};
    mapping_ = std::make_unique<Handle>(CreateFileMappingW(
        INVALID_HANDLE_VALUE, &sa, PAGE_READWRITE, 0, sizeof(Shared), nullptr));
    request_ =
        std::make_unique<Handle>(CreateEventW(&sa, FALSE, FALSE, nullptr));
    response_ =
        std::make_unique<Handle>(CreateEventW(&sa, FALSE, FALSE, nullptr));
    view_ = std::make_unique<View>(mapping_->get());
    new (view_->data) Shared{};
    auto &data = *view_->data;
    put_json({{"id", node_.id},
              {"ref", node_.reference},
              {"params", node_.parameters},
              {"channels", node_.channels},
              {"inChannels", node_.inputs}},
             data.request.data(), data.request.size(), data.request_size);
    parameters_.clear();
    parameters_.reserve(256 * 1024);
    wchar_t executable[32768]{};
    check_win(GetModuleFileNameW(nullptr, executable, 32768) != 0,
              "plugin worker executable");
    std::wstring command =
        L"\"" + std::wstring(executable) + L"\" plugin-worker";
    HANDLE inherited[] = {mapping_->get(), request_->get(), response_->get()};
    for (auto handle : inherited)
      command += L" " + std::to_wstring(reinterpret_cast<uintptr_t>(handle));
    SIZE_T bytes = 0;
    InitializeProcThreadAttributeList(nullptr, 1, 0, &bytes);
    std::vector<uint8_t> storage(bytes);
    auto *attributes =
        reinterpret_cast<PPROC_THREAD_ATTRIBUTE_LIST>(storage.data());
    check_win(InitializeProcThreadAttributeList(attributes, 1, 0, &bytes),
              "plugin worker attributes");
    struct Cleanup {
      PPROC_THREAD_ATTRIBUTE_LIST list;
      ~Cleanup() { DeleteProcThreadAttributeList(list); }
    } cleanup{attributes};
    check_win(UpdateProcThreadAttribute(
                  attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited,
                  sizeof(inherited), nullptr, nullptr),
              "plugin worker handle allowlist");
    STARTUPINFOEXW startup{};
    startup.StartupInfo.cb = sizeof(startup);
    startup.lpAttributeList = attributes;
    PROCESS_INFORMATION info{};
    check_win(CreateProcessW(executable, command.data(), nullptr, nullptr, TRUE,
                             EXTENDED_STARTUPINFO_PRESENT | CREATE_NO_WINDOW |
                                 CREATE_SUSPENDED,
                             nullptr, nullptr, &startup.StartupInfo, &info),
              "start plugin worker");
    process_ = std::make_unique<Handle>(info.hProcess);
    Handle thread(info.hThread);
    pid_ = info.dwProcessId;
    job_ = std::make_unique<Handle>(CreateJobObjectW(nullptr, nullptr));
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags =
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    check_win(SetInformationJobObject(job_->get(),
                                      JobObjectExtendedLimitInformation,
                                      &limits, sizeof(limits)),
              "plugin job lifetime");
    check_win(AssignProcessToJobObject(job_->get(), process_->get()),
              "assign plugin worker job");
    check_win(ResumeThread(thread.get()) != static_cast<DWORD>(-1),
              "resume plugin worker");
    HANDLE wait[] = {response_->get(), process_->get()};
    const auto result = WaitForMultipleObjects(2, wait, FALSE, 15000);
    if (result != WAIT_OBJECT_0)
      throw std::runtime_error("plugin initialization failed or timed out");
    const auto response = get_json(data.response.data(), data.response_size,
                                   data.response.size());
    if (response.contains("error"))
      throw std::runtime_error(response["error"].get<std::string>());
  }
  mutable std::recursive_mutex ipc_lock_;
  GraphNode node_;
  std::string error_, parameters_;
  DWORD pid_ = 0;
  std::unique_ptr<Handle> mapping_, request_, response_, process_, job_;
  std::unique_ptr<View> view_;
};
} // namespace
std::shared_ptr<GraphStream> make_plugin(const GraphNode &node) {
  return std::make_shared<ProcessPlugin>(node);
}
int plugin_worker(uintptr_t mapping, uintptr_t request, uintptr_t response) {
  SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
  Handle mapped(reinterpret_cast<HANDLE>(mapping)),
      wake(reinterpret_cast<HANDLE>(request)),
      done(reinterpret_cast<HANDLE>(response));
  View view(mapped.get());
  auto &data = *view.data;
  std::shared_ptr<GraphStream> plugin;
  try {
    const auto spec =
        get_json(data.request.data(), data.request_size, data.request.size());
    auto node = std::make_unique<GraphNode>();
    node->kind = GraphNode::Kind::plugin;
    node->id = spec.at("id");
    node->reference = spec.at("ref");
    node->parameters = spec.at("params");
    node->channels = spec.at("channels");
    node->inputs = spec.at("inChannels");
    if (node->channels > 64 || node->inputs > 64)
      throw std::runtime_error("plugin worker channel limit");
    plugin = make_plugin_direct(*node);
    auto update = [&] {
      put_json(plugin->status(), data.status.data(), data.status.size(),
               data.status_size);
    };
    update();
    put_json({{"ready", true}}, data.response.data(), data.response.size(),
             data.response_size);
    SetEvent(done.get());
    AudioPriority priority;
    for (;;) {
      if (WaitForSingleObject(wake.get(), INFINITE) != WAIT_OBJECT_0)
        break;
      const auto operation = data.operation;
      try {
        if (operation == 1) {
          if (data.frames > graph_quantum ||
              data.midi.size > data.midi.events.size() ||
              data.midi.sysex_used > data.midi.sysex.size())
            throw std::runtime_error("invalid plugin audio request");
          if (data.parameter_size)
            node->parameters = get_json(
                data.request.data(), data.parameter_size, data.request.size());
          std::fill(data.output.begin(), data.output.end(), 0.0f);
          plugin->process(*node, data.input.data(), data.output.data(),
                          data.frames, data.midi);
        } else if (operation == 2) {
          const auto q = get_json(data.request.data(), data.request_size,
                                  data.request.size());
          put_json(
              {{"result", plugin->command(q.at("method"), q.at("params"))}},
              data.response.data(), data.response.size(), data.response_size);
        } else if (operation == 3 || operation == 4)
          plugin->audio_stop();
        else
          throw std::runtime_error("unknown plugin IPC operation");
        update();
      } catch (const std::exception &e) {
        if (operation == 1)
          throw;
        put_json({{"error", e.what()}}, data.response.data(),
                 data.response.size(), data.response_size);
      }
      SetEvent(done.get());
      if (operation == 4)
        break;
    }
    plugin.reset();
    return 0;
  } catch (const std::exception &e) {
    put_json({{"error", e.what()}}, data.response.data(), data.response.size(),
             data.response_size);
    SetEvent(done.get());
    // Avoid entering possibly hung plugin destructors after a failed call.
    ExitProcess(1);
  }
}
} // namespace sonicanvas::win
