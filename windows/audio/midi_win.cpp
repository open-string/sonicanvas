// SPDX-License-Identifier: MIT
#include "discovery.hpp"
#include "win_support.hpp"
#include <chrono>
// mmddk requires WinMM types from mmsystem.
// clang-format off
#include <mmsystem.h>
#include <mmddk.h>
// clang-format on
#include <sonicanvas/graph_runtime.hpp>

namespace sonicanvas::win {
namespace {
struct Port {
    UINT index;
    std::string id, name;
};
std::vector<Port> ports(bool output) {
    std::vector<Port> result;
    const UINT count = output ? midiOutGetNumDevs() : midiInGetNumDevs();
    for (UINT index = 0; index < count; ++index) {
        std::wstring name;
        WORD manufacturer = 0, product = 0;
        if (output) {
            MIDIOUTCAPSW caps{};
            if (midiOutGetDevCapsW(index, &caps, sizeof(caps)) != MMSYSERR_NOERROR)
                continue;
            name = caps.szPname;
            manufacturer = caps.wMid;
            product = caps.wPid;
        } else {
            MIDIINCAPSW caps{};
            if (midiInGetDevCapsW(index, &caps, sizeof(caps)) != MMSYSERR_NOERROR)
                continue;
            name = caps.szPname;
            manufacturer = caps.wMid;
            product = caps.wPid;
        }
        DWORD bytes = 0;
        std::string identity;
        auto message = [&](UINT msg, DWORD_PTR a, DWORD_PTR b) {
            return output
                       ? midiOutMessage(reinterpret_cast<HMIDIOUT>(static_cast<UINT_PTR>(index)), msg, a, b)
                       : midiInMessage(reinterpret_cast<HMIDIIN>(static_cast<UINT_PTR>(index)), msg, a, b);
        };
        if (message(DRV_QUERYDEVICEINTERFACESIZE, reinterpret_cast<DWORD_PTR>(&bytes), 0) ==
                MMSYSERR_NOERROR &&
            bytes >= sizeof(wchar_t) && bytes <= 65536) {
            std::vector<wchar_t> path(bytes / sizeof(wchar_t) + 1, 0);
            if (message(DRV_QUERYDEVICEINTERFACE, reinterpret_cast<DWORD_PTR>(path.data()), bytes) ==
                MMSYSERR_NOERROR)
                identity = utf8(path.data());
        }
        if (identity.empty())
            identity = std::to_string(manufacturer) + ":" + std::to_string(product) + ":" + utf8(name);
        result.push_back({index, std::string(output ? "winmm:out:" : "winmm:in:") + identity, utf8(name)});
    }
    return result;
}
struct TimedNote {
    MidiEvent note;
    std::chrono::steady_clock::time_point due;
};
class NoteQueue {
  public:
    bool push(TimedNote note) noexcept {
        const auto head = head_.load(std::memory_order_relaxed);
        if (head - tail_.load(std::memory_order_acquire) == data_.size())
            return false;
        data_[head % data_.size()] = note;
        head_.store(head + 1, std::memory_order_release);
        return true;
    }
    bool peek(TimedNote &note) noexcept {
        const auto tail = tail_.load(std::memory_order_relaxed);
        if (tail == head_.load(std::memory_order_acquire))
            return false;
        note = data_[tail % data_.size()];
        return true;
    }
    void pop() noexcept {
        tail_.fetch_add(1, std::memory_order_release);
    }

  private:
    std::array<TimedNote, 4096> data_{};
    std::atomic<uint64_t> head_{0}, tail_{0};
};
void mmcheck(MMRESULT code, const char *action) {
    if (code != MMSYSERR_NOERROR)
        throw std::runtime_error(std::string(action) + " (WinMM " + std::to_string(code) + ")");
}
class MidiStream final : public GraphStream {
  public:
    MidiStream(const GraphNode &node, bool output)
        : output_(output), id_(node.reference.value("id", std::string())) {
        if (node.reference.value("virtual", false))
            throw std::runtime_error(
                "A Windows MIDI Services virtual endpoint is required; choose an installed MIDI output");
        std::vector<Port> matches;
        for (const auto &port : ports(output))
            if (port.id == id_)
                matches.push_back(port);
        if (matches.size() != 1)
            throw std::runtime_error(
                matches.empty() ? "MIDI device is disconnected"
                                : "MIDI device identity is ambiguous; reconnect one identical legacy device");
        index_ = matches.front().index;
        if (output) {
            mmcheck(midiOutOpen(&out_, index_, 0, 0, CALLBACK_NULL), "open MIDI output");
            try {
                worker_ = std::thread([this] { send(); });
            } catch (...) {
                midiOutClose(out_);
                out_ = nullptr;
                throw;
            }
        } else {
            mmcheck(midiInOpen(&in_, index_, reinterpret_cast<DWORD_PTR>(&callback),
                               reinterpret_cast<DWORD_PTR>(this), CALLBACK_FUNCTION | MIDI_IO_STATUS),
                    "open MIDI input");
            if (auto code = midiInStart(in_); code != MMSYSERR_NOERROR) {
                midiInClose(in_);
                in_ = nullptr;
                mmcheck(code, "start MIDI input");
            }
        }
    }
    ~MidiStream() override {
        stopping_.store(true);
        if (worker_.joinable())
            worker_.join();
        if (in_) {
            midiInStop(in_);
            midiInReset(in_);
            midiInClose(in_);
        }
        if (out_) {
            midiOutReset(out_);
            midiOutClose(out_);
        }
    }
    void read(float *, size_t) noexcept override {}
    void write(const float *, size_t) noexcept override {}
    void midi_read(MidiBatch &batch) noexcept override {
        if (panic_.exchange(false))
            batch.panic();
        TimedNote note;
        while (queue_.peek(note)) {
            queue_.pop();
            batch.push(note.note);
        }
    }
    void midi_write(const MidiBatch &batch) noexcept override {
        const auto now = std::chrono::steady_clock::now();
        for (size_t i = 0; i < batch.size; ++i)
            if (!queue_.push({batch.events[i],
                              now + std::chrono::nanoseconds(static_cast<int64_t>(batch.events[i].frame) *
                                                             1000000000 / 48000)})) {
                dropped_.fetch_add(1);
                panic_.store(true);
            }
    }
    Json status() const override {
        bool present = false;
        for (const auto &port : ports(output_))
            if (port.index == index_ && port.id == id_)
                present = true;
        return {{"running", present && !stopping_.load() && errors_.load() == 0},
                {"events", events_.load()},
                {"dropped", dropped_.load()},
                {"error", !present         ? "MIDI device disconnected; waiting to reconnect"
                          : errors_.load() ? "MIDI output failed"
                                           : ""}};
    }

  private:
    static void CALLBACK callback(HMIDIIN, UINT message, DWORD_PTR context, DWORD_PTR data,
                                  DWORD_PTR) noexcept {
        auto &self = *reinterpret_cast<MidiStream *>(context);
        if (message != MIM_DATA && message != MIM_MOREDATA)
            return;
        const auto status = static_cast<uint8_t>(data & 255);
        if (status < 0x80 || status >= 0xf0)
            return;
        // WinMM forbids multimedia calls in this callback. Queue only.
        if (!self.queue_.push({{0, status, static_cast<uint8_t>((data >> 8) & 127),
                                static_cast<uint8_t>((data >> 16) & 127)},
                               {}})) {
            self.dropped_.fetch_add(1);
            self.panic_.store(true);
        }
        self.events_.fetch_add(1);
    }
    void send() noexcept {
        while (!stopping_.load()) {
            if (panic_.exchange(false)) {
                midiOutReset(out_);
                TimedNote discard;
                while (queue_.peek(discard))
                    queue_.pop();
            }
            TimedNote note;
            if (queue_.peek(note) && note.due <= std::chrono::steady_clock::now()) {
                queue_.pop();
                const DWORD packed = note.note.status | (static_cast<DWORD>(note.note.data1) << 8) |
                                     (static_cast<DWORD>(note.note.data2) << 16);
                if (midiOutShortMsg(out_, packed) != MMSYSERR_NOERROR)
                    errors_.fetch_add(1);
                else
                    events_.fetch_add(1);
            } else
                std::this_thread::sleep_for(std::chrono::milliseconds(1));
        }
        midiOutReset(out_);
    }
    bool output_;
    std::string id_;
    UINT index_ = 0;
    HMIDIIN in_ = nullptr;
    HMIDIOUT out_ = nullptr;
    NoteQueue queue_;
    std::atomic_bool stopping_{false}, panic_{false};
    std::atomic<uint64_t> dropped_{0}, errors_{0}, events_{0};
    std::thread worker_;
};
} // namespace
Json midi_devices() {
    Json result = {{"devices", Json::array()},
                   {"destinations", Json::array()},
                   {"available", true},
                   {"virtualOutput", false},
                   {"backend", "WinMM"}};
    for (bool output : {false, true})
        for (const auto &port : ports(output))
            result[output ? "destinations" : "devices"].push_back({{"id", port.id}, {"name", port.name}});
    return result;
}
std::shared_ptr<GraphStream> make_midi(const GraphNode &node, bool output) {
    return std::make_shared<MidiStream>(node, output);
}
} // namespace sonicanvas::win
