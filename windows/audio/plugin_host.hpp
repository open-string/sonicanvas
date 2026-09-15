// SPDX-License-Identifier: MIT
#pragma once
#include "discovery.hpp"
#include "win_support.hpp"
#include <deque>
#include <future>
#include <sonicanvas/graph_runtime.hpp>

namespace sonicanvas::win {
// One real Windows GUI/COM thread owns plugin creation, editors and main-thread
// callbacks. Audio callbacks execute only on GraphRuntime's processing thread.
class PluginUi final {
  public:
    static PluginUi &instance();
    template <class F> auto invoke(F action) -> decltype(action()) {
        if (GetCurrentThreadId() == thread_id_)
            return action();
        auto task = std::make_shared<std::packaged_task<decltype(action())()>>(std::move(action));
        auto result = task->get_future();
        {
            std::lock_guard guard(lock_);
            tasks_.emplace_back([task] { (*task)(); });
        }
        SetEvent(wake_.get());
        return result.get();
    }
    void watch(void *key, std::function<void()> tick) {
        ticks_[key] = std::move(tick);
    }
    void unwatch(void *key) {
        ticks_.erase(key);
    }
    DWORD thread_id() const noexcept {
        return thread_id_;
    }

  private:
    PluginUi();
    ~PluginUi();
    Handle wake_;
    std::atomic_bool stopping_{false};
    DWORD thread_id_ = 0;
    std::thread thread_;
    std::mutex lock_;
    std::deque<std::function<void()>> tasks_;
    std::unordered_map<void *, std::function<void()>> ticks_;
};
std::shared_ptr<GraphStream> make_plugin(const GraphNode &node);
std::shared_ptr<GraphStream> make_plugin_direct(const GraphNode &node);
int plugin_worker(uintptr_t mapping,uintptr_t request,uintptr_t response);
std::shared_ptr<GraphStream> make_clap(const GraphNode &node);
std::shared_ptr<GraphStream> make_vst3(const GraphNode &node);
std::shared_ptr<GraphStream> make_lv2(const GraphNode &node);
Json probe_lv2(const std::wstring &path);
Json probe_clap(const std::wstring &path);
Json probe_vst3(const std::wstring &path);
Json probe_plugin(const std::wstring &path);
std::string state_encode(const std::vector<uint8_t> &bytes);
std::vector<uint8_t> state_decode(const std::string &text);
} // namespace sonicanvas::win
