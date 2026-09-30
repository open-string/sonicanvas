// SPDX-License-Identifier: MIT
#include "plugin_host.hpp"
#include <wincrypt.h>
namespace sonicanvas::win {
PluginUi &PluginUi::instance() {
  static PluginUi instance;
  return instance;
}
PluginUi::PluginUi() : wake_(CreateEventW(nullptr, FALSE, FALSE, nullptr)) {
  std::promise<void> ready;
  auto future = ready.get_future();
  thread_ = std::thread([this, ready = std::move(ready)]() mutable {
    const auto initialized = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    thread_id_ = GetCurrentThreadId();
    MSG message{};
    PeekMessageW(&message, nullptr, 0, 0, PM_NOREMOVE);
    ready.set_value();
    while (!stopping_.load()) {
      HANDLE wake = wake_.get();
      MsgWaitForMultipleObjects(1, &wake, FALSE, 10, QS_ALLINPUT);
      std::deque<std::function<void()>> tasks;
      {
        std::lock_guard guard(lock_);
        tasks.swap(tasks_);
      }
      for (auto &task : tasks)
        task();
      while (PeekMessageW(&message, nullptr, 0, 0, PM_REMOVE)) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
      }
      for (auto &[key, tick] : ticks_) {
        (void)key;
        tick();
      }
    }
    if (SUCCEEDED(initialized))
      CoUninitialize();
  });
  future.get();
}
PluginUi::~PluginUi() {
  stopping_.store(true);
  SetEvent(wake_.get());
  thread_.join();
}
std::string state_encode(const std::vector<uint8_t> &bytes) {
  if(bytes.size()>1536*1024)throw std::runtime_error("encoded plugin state exceeds 2 MiB");
  if (bytes.empty())
    return "";
  DWORD size = 0;
  check_win(CryptBinaryToStringA(bytes.data(), static_cast<DWORD>(bytes.size()),
                                 CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF,
                                 nullptr, &size),
            "size plugin state");
  std::string text(size, '\0');
  check_win(CryptBinaryToStringA(bytes.data(), static_cast<DWORD>(bytes.size()),
                                 CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF,
                                 text.data(), &size),
            "encode plugin state");
  text.resize(size);
  while (!text.empty() && text.back() == '\0')
    text.pop_back();
  return text;
}
std::vector<uint8_t> state_decode(const std::string &text) {
  if (text.size() > 2 * 1024 * 1024)
    throw std::runtime_error("plugin state exceeds 2 MiB");
  if (text.empty())
    return {};
  DWORD size = 0;
  check_win(CryptStringToBinaryA(text.data(), static_cast<DWORD>(text.size()),
                                 CRYPT_STRING_BASE64, nullptr, &size, nullptr,
                                 nullptr),
            "size decoded plugin state");
  std::vector<uint8_t> bytes(size);
  check_win(CryptStringToBinaryA(text.data(), static_cast<DWORD>(text.size()),
                                 CRYPT_STRING_BASE64, bytes.data(), &size,
                                 nullptr, nullptr),
            "decode plugin state");
  return bytes;
}
std::shared_ptr<GraphStream> make_plugin_direct(const GraphNode &node) {
  const auto format = node.reference.value("format", std::string());
  if (format == "lv2")
    return make_lv2(node);
  if (format == "clap")
    return make_clap(node);
  if (format == "vst3")
    return make_vst3(node);
  throw std::runtime_error("unsupported Windows plugin format: " + format);
}
Json probe_plugin(const std::wstring &path) {
  auto extension = std::filesystem::path(path).extension().wstring();
  std::transform(extension.begin(), extension.end(), extension.begin(),
                 [](wchar_t c) { return static_cast<wchar_t>(towlower(c)); });
  if (extension == L".lv2")
    return probe_lv2(path);
  if (extension == L".clap")
    return probe_clap(path);
  if (extension == L".vst3")
    return probe_vst3(path);
  throw std::runtime_error("unsupported plugin bundle");
}
} // namespace sonicanvas::win
