// SPDX-License-Identifier: MIT
#include "discovery.hpp"
#include "midi_bridge.hpp"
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
                 ? midiOutMessage(
                       reinterpret_cast<HMIDIOUT>(static_cast<UINT_PTR>(index)),
                       msg, a, b)
                 : midiInMessage(
                       reinterpret_cast<HMIDIIN>(static_cast<UINT_PTR>(index)),
                       msg, a, b);
    };
    if (message(DRV_QUERYDEVICEINTERFACESIZE,
                reinterpret_cast<DWORD_PTR>(&bytes), 0) == MMSYSERR_NOERROR &&
        bytes >= sizeof(wchar_t) && bytes <= 65536) {
      std::vector<wchar_t> path(bytes / sizeof(wchar_t) + 1, 0);
      if (message(DRV_QUERYDEVICEINTERFACE,
                  reinterpret_cast<DWORD_PTR>(path.data()),
                  bytes) == MMSYSERR_NOERROR)
        identity = utf8(path.data());
    }
    if (identity.empty())
      identity = std::to_string(manufacturer) + ":" + std::to_string(product) +
                 ":" + utf8(name);
    result.push_back(
        {index, std::string(output ? "winmm:out:" : "winmm:in:") + identity,
         utf8(name)});
  }
  return result;
}
struct TimedNote {
  MidiEvent note;
  std::chrono::steady_clock::time_point due;
  uint64_t order = 0;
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
  void pop() noexcept { tail_.fetch_add(1, std::memory_order_release); }

private:
  std::array<TimedNote, 4096> data_{};
  std::atomic<uint64_t> head_{0}, tail_{0};
};
void mmcheck(MMRESULT code, const char *action) {
  if (code != MMSYSERR_NOERROR)
    throw std::runtime_error(std::string(action) + " (WinMM " +
                             std::to_string(code) + ")");
}
class LongQueue {
public:
  struct Packet {
    std::array<uint8_t, 65536> bytes{};
    size_t size = 0;
    std::chrono::steady_clock::time_point due;
    uint64_t order = 0;
  };
  bool push(const uint8_t *bytes, size_t count,
            std::chrono::steady_clock::time_point due,
            uint64_t order) noexcept {
    auto head = head_.load(std::memory_order_relaxed);
    if (count > 65536 ||
        head - tail_.load(std::memory_order_acquire) == data_.size())
      return false;
    auto &slot = data_[head % data_.size()];
    std::memcpy(slot.bytes.data(), bytes, count);
    slot.size = count;
    slot.due = due;
    slot.order = order;
    head_.store(head + 1, std::memory_order_release);
    return true;
  }
  const Packet *peek() const noexcept {
    auto tail = tail_.load(std::memory_order_relaxed);
    return tail == head_.load(std::memory_order_acquire)
               ? nullptr
               : &data_[tail % data_.size()];
  }
  void pop() noexcept { tail_.fetch_add(1, std::memory_order_release); }

private:
  std::array<Packet, 8> data_{};
  std::atomic<uint64_t> head_{0}, tail_{0};
};
class MidiStream final : public GraphStream {
public:
  MidiStream(const GraphNode &node, bool output)
      : output_(output), id_(node.reference.value("id", std::string())) {
    if (node.reference.value("virtual", false)) {
      if (!output)
        throw std::runtime_error(
            "virtual MIDI input is handled by the graph keyboard");
      bridge_ =
          std::make_unique<MidiBridge>("Sonicanvas " + node.id.substr(0, 16));
      worker_ = std::thread([this] { send(); });
      return;
    }
    std::vector<Port> matches;
    for (const auto &port : ports(output))
      if (port.id == id_)
        matches.push_back(port);
    if (matches.size() != 1)
      throw std::runtime_error(matches.empty()
                                   ? "MIDI device is disconnected"
                                   : "MIDI device identity is ambiguous; "
                                     "reconnect one identical legacy device");
    index_ = matches.front().index;
    if (output) {
      mmcheck(midiOutOpen(&out_, index_,
                          reinterpret_cast<DWORD_PTR>(&output_callback),
                          reinterpret_cast<DWORD_PTR>(this), CALLBACK_FUNCTION),
              "open MIDI output");
      try {
        worker_ = std::thread([this] { send(); });
      } catch (...) {
        midiOutClose(out_);
        out_ = nullptr;
        throw;
      }
    } else {
      mmcheck(midiInOpen(&in_, index_, reinterpret_cast<DWORD_PTR>(&callback),
                         reinterpret_cast<DWORD_PTR>(this),
                         CALLBACK_FUNCTION | MIDI_IO_STATUS),
              "open MIDI input");
      try {
        for (size_t i = 0; i < headers_.size(); ++i) {
          auto &h = headers_[i];
          h.lpData = reinterpret_cast<char *>(input_buffers_[i].data());
          h.dwBufferLength = static_cast<DWORD>(input_buffers_[i].size());
          h.dwUser = i;
          mmcheck(midiInPrepareHeader(in_, &h, sizeof(h)),
                  "prepare SysEx input");
          ++prepared_;
          mmcheck(midiInAddBuffer(in_, &h, sizeof(h)), "queue SysEx input");
        }
        mmcheck(midiInStart(in_), "start MIDI input");
        worker_ = std::thread([this] { receive(); });
      } catch (...) {
        close_input();
        throw;
      }
    }
  }
  ~MidiStream() override {
    stopping_.store(true);
    if (bridge_)
      bridge_->stop();
    if (worker_.joinable())
      worker_.join();
    close_input();
    if (out_) {
      midiOutReset(out_);
      if (out_header_.dwFlags & MHDR_PREPARED)
        midiOutUnprepareHeader(out_, &out_header_, sizeof(out_header_));
      midiOutClose(out_);
    }
  }
  void read(float *, size_t) noexcept override {}
  void write(const float *, size_t) noexcept override {}
  void midi_read(MidiBatch &batch) noexcept override {
    if (panic_.exchange(false)) {
      batch.panic();
      TimedNote discarded;
      while (queue_.peek(discarded))
        queue_.pop();
      while (long_queue_.peek())
        long_queue_.pop();
      return;
    }
    for (;;) {
      TimedNote short_note;
      bool has_short = queue_.peek(short_note);
      const auto *packet = long_queue_.peek();
      if (!has_short && !packet)
        break;
      if (packet && (!has_short || packet->order < short_note.order)) {
        if (!batch.push_sysex(packet->bytes.data(), packet->size))
          dropped_.fetch_add(1);
        long_queue_.pop();
      } else {
        batch.push(short_note.note);
        queue_.pop();
      }
    }
  }
  void midi_write(const MidiBatch &batch) noexcept override {
    const auto now = std::chrono::steady_clock::now();
    for (size_t i = 0; i < batch.size; ++i) {
      const auto &event = batch.events[i];
      const auto due =
          now + std::chrono::nanoseconds(static_cast<int64_t>(event.frame) *
                                         1000000000 / 48000);
      const auto order = order_.fetch_add(1);
      const bool accepted =
          event.sysex_size
              ? long_queue_.push(batch.sysex.data() + event.sysex_offset,
                                 event.sysex_size, due, order)
              : queue_.push({event, due, order});
      if (!accepted) {
        dropped_.fetch_add(1);
        panic_.store(true);
      }
    }
  }
  Json status() const override {
    bool present = bridge_ && bridge_->running();
    for (const auto &port : bridge_ ? std::vector<Port>{} : ports(output_))
      if (port.index == index_ && port.id == id_)
        present = true;
    return {{"running", present && !stopping_.load() && errors_.load() == 0},
            {"events", events_.load()},
            {"sysexMessages", sysex_events_.load()},
            {"maxSysexBytes", 65536},
            {"dropped", dropped_.load()},
            {"error", !present
                          ? "MIDI device disconnected; waiting to reconnect"
                      : errors_.load() ? "MIDI device I/O failed"
                                       : ""}};
  }

private:
  void close_input() noexcept {
    if (!in_)
      return;
    midiInStop(in_);
    midiInReset(in_);
    for (size_t i = 0; i < prepared_; ++i)
      midiInUnprepareHeader(in_, &headers_[i], sizeof(MIDIHDR));
    midiInClose(in_);
    in_ = nullptr;
    prepared_ = 0;
  }
  static void CALLBACK output_callback(HMIDIOUT, UINT message,
                                       DWORD_PTR context, DWORD_PTR,
                                       DWORD_PTR) noexcept {
    if (message == MOM_DONE)
      reinterpret_cast<MidiStream *>(context)->long_done_.store(
          true, std::memory_order_release);
  }
  static void CALLBACK callback(HMIDIIN, UINT message, DWORD_PTR context,
                                DWORD_PTR data, DWORD_PTR) noexcept {
    auto &self = *reinterpret_cast<MidiStream *>(context);
    if (self.stopping_.load())
      return;
    MidiEvent event;
    if (message == MIM_LONGDATA || message == MIM_LONGERROR) {
      auto *header = reinterpret_cast<MIDIHDR *>(data);
      if (header->dwUser >= self.headers_.size())
        return;
      event.status = message == MIM_LONGDATA ? 0xf0 : 0xf7;
      event.data1 = static_cast<uint8_t>(header->dwUser);
    } else if (message == MIM_DATA || message == MIM_MOREDATA) {
      event = {0, static_cast<uint8_t>(data & 255),
               static_cast<uint8_t>((data >> 8) & 127),
               static_cast<uint8_t>((data >> 16) & 127)};
      if (event.status < 0x80 || event.status == 0xf0 || event.status == 0xf7)
        return;
    } else
      return;
    // No multimedia API calls, allocation, or waits in the WinMM callback.
    if (!self.raw_.push({event, {}, self.order_.fetch_add(1)})) {
      self.dropped_.fetch_add(1);
      self.panic_.store(true);
      if (event.status == 0xf0 || event.status == 0xf7) {
        self.requeue_[event.data1].store(true);
        self.discard_sysex_.store(true);
      }
    }
  }
  void receive() noexcept {
    size_t used = 0;
    while (!stopping_.load()) {
      if (discard_sysex_.exchange(false))
        used = 0;
      TimedNote item;
      while (raw_.peek(item)) {
        if (discard_sysex_.exchange(false))
          used = 0;
        raw_.pop();
        const auto &event = item.note;
        if (event.status == 0xf0 || event.status == 0xf7) {
          auto &header = headers_[event.data1];
          if (event.status == 0xf7) {
            used = 0;
            dropped_.fetch_add(1);
          } else
            for (DWORD i = 0; i < header.dwBytesRecorded; ++i) {
              const auto byte = static_cast<uint8_t>(header.lpData[i]);
              if (byte >= 0xf8) {
                if (!queue_.push({{0, byte, 0, 0}, {}, item.order})) {
                  dropped_.fetch_add(1);
                  panic_.store(true);
                }
                continue;
              }
              if (byte >= 0x80 && byte != 0xf0 && byte != 0xf7) {
                used = 0;
                dropped_.fetch_add(1);
                continue;
              }
              if (byte == 0xf0)
                used = 0;
              else if (used == 0)
                continue;
              if (used == assembly_.size()) {
                used = 0;
                dropped_.fetch_add(1);
                continue;
              }
              assembly_[used++] = byte;
              if (byte == 0xf7) {
                if (!long_queue_.push(assembly_.data(), used, {}, item.order))
                  dropped_.fetch_add(1);
                else
                  sysex_events_.fetch_add(1);
                used = 0;
                events_.fetch_add(1);
              }
            }
          requeue_[event.data1].store(true);
        } else {
          if (event.status < 0xf8 && used) {
            used = 0;
            dropped_.fetch_add(1);
          }
          if (!queue_.push(item)) {
            dropped_.fetch_add(1);
            panic_.store(true);
          }
          events_.fetch_add(1);
        }
      }
      for (size_t i = 0; i < headers_.size(); ++i)
        if (requeue_[i].exchange(false) && !stopping_.load()) {
          headers_[i].dwBytesRecorded = 0;
          if (midiInAddBuffer(in_, &headers_[i], sizeof(MIDIHDR)) !=
              MMSYSERR_NOERROR)
            errors_.fetch_add(1);
        }
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
  }
  void send_long(const LongQueue::Packet &packet) noexcept {
    if (bridge_) {
      if (bridge_->send(packet.bytes.data(), packet.size)) {
        events_.fetch_add(1);
        sysex_events_.fetch_add(1);
      } else
        errors_.fetch_add(1);
      return;
    }
    out_header_ = {};
    out_header_.lpData =
        reinterpret_cast<char *>(const_cast<uint8_t *>(packet.bytes.data()));
    out_header_.dwBufferLength = static_cast<DWORD>(packet.size);
    if (midiOutPrepareHeader(out_, &out_header_, sizeof(out_header_)) !=
        MMSYSERR_NOERROR) {
      errors_.fetch_add(1);
      return;
    }
    long_done_.store(false);
    const auto status = midiOutLongMsg(out_, &out_header_, sizeof(out_header_));
    if (status != MMSYSERR_NOERROR)
      errors_.fetch_add(1);
    else {
      const auto deadline =
          std::chrono::steady_clock::now() + std::chrono::seconds(30);
      while (!long_done_.load(std::memory_order_acquire) && !stopping_.load() &&
             !panic_.load() && std::chrono::steady_clock::now() < deadline)
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
      if (!long_done_.load()) {
        midiOutReset(out_);
        errors_.fetch_add(1);
      } else {
        events_.fetch_add(1);
        sysex_events_.fetch_add(1);
      }
    }
    if (midiOutUnprepareHeader(out_, &out_header_, sizeof(out_header_)) !=
        MMSYSERR_NOERROR) {
      errors_.fetch_add(1);
      stopping_.store(true);
    }
  }
  void reset_output() noexcept {
    if (!bridge_) {
      midiOutReset(out_);
      return;
    }
    for (uint8_t channel = 0; channel < 16; ++channel)
      for (uint8_t control : {uint8_t{64}, uint8_t{123}, uint8_t{120}}) {
        uint8_t data[] = {static_cast<uint8_t>(0xb0 | channel), control, 0};
        bridge_->send(data, 3);
      }
  }
  void send() noexcept {
    while (!stopping_.load()) {
      if (panic_.exchange(false)) {
        reset_output();
        TimedNote discard;
        while (queue_.peek(discard))
          queue_.pop();
        while (long_queue_.peek())
          long_queue_.pop();
      }
      TimedNote note;
      bool has_short = queue_.peek(note);
      const auto *packet = long_queue_.peek();
      const bool use_long =
          packet && (!has_short || packet->order < note.order);
      if ((use_long && packet->due <= std::chrono::steady_clock::now())) {
        send_long(*packet);
        long_queue_.pop();
      } else if (!use_long && has_short &&
                 note.due <= std::chrono::steady_clock::now()) {
        queue_.pop();
        const DWORD packed = note.note.status |
                             (static_cast<DWORD>(note.note.data1) << 8) |
                             (static_cast<DWORD>(note.note.data2) << 16);
        const auto status = note.note.status;
        const uint8_t bytes[] = {status, note.note.data1, note.note.data2};
        const size_t count = status < 0xc0                      ? 3
                             : status < 0xe0                    ? 2
                             : status < 0xf0                    ? 3
                             : status == 0xf1 || status == 0xf3 ? 2
                             : status == 0xf2                   ? 3
                                                                : 1;
        if (bridge_ ? !bridge_->send(bytes, count)
                    : midiOutShortMsg(out_, packed) != MMSYSERR_NOERROR)
          errors_.fetch_add(1);
        else
          events_.fetch_add(1);
      } else
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    reset_output();
  }
  std::unique_ptr<MidiBridge> bridge_;
  bool output_;
  std::string id_;
  UINT index_ = 0;
  HMIDIIN in_ = nullptr;
  HMIDIOUT out_ = nullptr;
  NoteQueue queue_, raw_;
  LongQueue long_queue_;
  std::array<MIDIHDR, 4> headers_{};
  size_t prepared_ = 0;
  std::array<std::array<uint8_t, 16384>, 4> input_buffers_{};
  std::array<std::atomic_bool, 4> requeue_{};
  std::array<uint8_t, 65536> assembly_{};
  MIDIHDR out_header_{};
  std::atomic_bool stopping_{false}, panic_{false}, long_done_{true},
      discard_sysex_{false};
  std::atomic<uint64_t> dropped_{0}, errors_{0}, events_{0}, sysex_events_{0},
      order_{0};
  std::thread worker_;
};
} // namespace
Json midi_devices() {
  Json result = {
      {"devices", Json::array()},
      {"destinations", Json::array()},
      {"available", true},
      {"virtualOutput", midi_service_capability().value("available", false)},
      {"virtualService", midi_service_capability()},
      {"sysex", true},
      {"maxSysexBytes", 65536},
      {"backend", "WinMM"}};
  for (bool output : {false, true})
    for (const auto &port : ports(output))
      result[output ? "destinations" : "devices"].push_back(
          {{"id", port.id}, {"name", port.name}});
  return result;
}
std::shared_ptr<GraphStream> make_midi(const GraphNode &node, bool output) {
  return std::make_shared<MidiStream>(node, output);
}
} // namespace sonicanvas::win
