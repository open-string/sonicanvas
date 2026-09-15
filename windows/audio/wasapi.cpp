// SPDX-License-Identifier: MIT
// Uses documented Windows Core Audio APIs. No injection or external cable SDK.
#include "wasapi.hpp"
#include "win_support.hpp"
#include "capture_sink.hpp"
#include <audioclient.h>
#include "process_loopback_compat.hpp"
#include <mmdeviceapi.h>
#include <functiondiscoverykeys_devpkey.h>
#include <objidl.h>
#include <propvarutil.h>
#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <memory>
#include <sstream>

namespace sonicanvas::win {
namespace {
WAVEFORMATEX pcm_format() {
    WAVEFORMATEX f{};
    f.wFormatTag = WAVE_FORMAT_PCM;
    f.nChannels = cable_channels;
    f.nSamplesPerSec = cable_sample_rate;
    f.wBitsPerSample = cable_bits;
    f.nBlockAlign = sizeof(StereoFrame);
    f.nAvgBytesPerSec = f.nSamplesPerSec * f.nBlockAlign;
    return f;
}
ComPtr<IMMDeviceEnumerator> enumerator() {
    ComPtr<IMMDeviceEnumerator> e;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
        __uuidof(IMMDeviceEnumerator), reinterpret_cast<void**>(e.put())), "create endpoint enumerator");
    return e;
}
ComPtr<IMMDevice> endpoint(const std::wstring& id, EDataFlow flow) {
    auto e = enumerator();
    ComPtr<IMMDevice> d;
    if (id.empty()) check(e->GetDefaultAudioEndpoint(flow, eConsole, d.put()), "get default endpoint");
    else check(e->GetDevice(id.c_str(), d.put()), "get selected endpoint");
    ComPtr<IMMEndpoint> type;
    check(d->QueryInterface(__uuidof(IMMEndpoint), reinterpret_cast<void**>(type.put())), "get endpoint flow");
    EDataFlow actual;
    check(type->GetDataFlow(&actual), "read endpoint flow");
    if (actual != flow) throw std::runtime_error("selected endpoint has wrong direction");
    return d;
}
ComPtr<IAudioClient> endpoint_client(const std::wstring& id, EDataFlow flow) {
    auto d = endpoint(id, flow);
    ComPtr<IAudioClient> client;
    check(d->Activate(__uuidof(IAudioClient), CLSCTX_ALL, nullptr,
        reinterpret_cast<void**>(client.put())), "activate endpoint");
    return client;
}

class Activation final : public IActivateAudioInterfaceCompletionHandler, public IAgileObject {
public:
    Activation() : done_(CreateEventW(nullptr, TRUE, FALSE, nullptr)) {}
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID iid, void** object) override {
        if (object == nullptr) return E_POINTER;
        *object = nullptr;
        if (IsEqualIID(iid, __uuidof(IUnknown)) || IsEqualIID(iid, __uuidof(IActivateAudioInterfaceCompletionHandler)))
            *object = static_cast<IActivateAudioInterfaceCompletionHandler*>(this);
        else if (IsEqualIID(iid, __uuidof(IAgileObject))) *object = static_cast<IAgileObject*>(this);
        else return E_NOINTERFACE;
        AddRef();
        return S_OK;
    }
    ULONG STDMETHODCALLTYPE AddRef() override { return ++references_; }
    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG result = --references_;
        if (result == 0) delete this;
        return result;
    }
    HRESULT STDMETHODCALLTYPE ActivateCompleted(IActivateAudioInterfaceAsyncOperation* operation) override {
        HRESULT activated = E_FAIL;
        ComPtr<IUnknown> unknown;
        status_ = operation->GetActivateResult(&activated, unknown.put());
        if (SUCCEEDED(status_)) status_ = activated;
        if (SUCCEEDED(status_) && unknown.get())
            status_ = unknown->QueryInterface(__uuidof(IAudioClient), reinterpret_cast<void**>(client_.put()));
        else if (SUCCEEDED(status_)) status_ = E_NOINTERFACE;
        SetEvent(done_.get());
        return S_OK;
    }
    ComPtr<IAudioClient> wait() {
        const DWORD result = WaitForSingleObject(done_.get(), 10000);
        if (result == WAIT_TIMEOUT) throw std::runtime_error("process loopback activation timed out (10 s)");
        if (result == WAIT_FAILED) check_win(FALSE, "activation wait");
        check(status_, "process loopback activation");
        return std::move(client_);
    }
private:
    ~Activation() = default;
    std::atomic<ULONG> references_{1};
    Handle done_;
    HRESULT status_ = E_PENDING;
    ComPtr<IAudioClient> client_;
};

ComPtr<IAudioClient> process_client(uint32_t pid, bool exclude) {
    AUDIOCLIENT_ACTIVATION_PARAMS params{};
    params.ActivationType = AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK;
    params.ProcessLoopbackParams.TargetProcessId = pid;
    params.ProcessLoopbackParams.ProcessLoopbackMode = exclude ?
        PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE : PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE;
    PROPVARIANT variant{};
    variant.vt = VT_BLOB;
    variant.blob.cbSize = sizeof(params);
    variant.blob.pBlobData = reinterpret_cast<BYTE*>(&params);
    ComPtr<Activation> completion;
    completion.attach(new Activation());
    ComPtr<IActivateAudioInterfaceAsyncOperation> operation;
    check(ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, __uuidof(IAudioClient),
        &variant, completion.get(), operation.put()), "request process loopback");
    // Windows retains the completion object until callback completion, including
    // after a local timeout; its event/client remain alive through that reference.
    return completion->wait();
}

class RunningClient final {
public:
    explicit RunningClient(IAudioClient* client) : client_(client) { check(client_->Start(), "start audio client"); }
    ~RunningClient() { client_->Stop(); }
    RunningClient(const RunningClient&) = delete;
    RunningClient& operator=(const RunningClient&) = delete;
private:
    IAudioClient* client_;
};
class CapturePacket final {
public:
    CapturePacket(IAudioCaptureClient* client, UINT32 frames) : client_(client), frames_(frames) {}
    ~CapturePacket() { client_->ReleaseBuffer(frames_); }
    CapturePacket(const CapturePacket&) = delete;
    CapturePacket& operator=(const CapturePacket&) = delete;
private:
    IAudioCaptureClient* client_;
    UINT32 frames_;
};
} // namespace

std::string json_string(const std::wstring& value) {
    std::string utf8;
    if (!value.empty()) {
        const int count = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(),
            static_cast<int>(value.size()), nullptr, 0, nullptr, nullptr);
        if (count == 0) check_win(FALSE, "encode UTF-8");
        utf8.resize(static_cast<size_t>(count));
        check_win(WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
            utf8.data(), count, nullptr, nullptr) != 0, "encode UTF-8");
    }
    std::ostringstream out;
    out << '"';
    for (unsigned char ch : utf8) {
        if (ch == '"' || ch == '\\') out << '\\' << ch;
        else if (ch < 32) out << "\\u" << std::hex << std::setw(4) << std::setfill('0') << unsigned(ch);
        else out << ch;
    }
    out << '"';
    return out.str();
}

std::string list_endpoints() {
    Apartment apartment;
    auto e = enumerator();
    ComPtr<IMMDeviceCollection> devices;
    check(e->EnumAudioEndpoints(eAll, DEVICE_STATE_ACTIVE, devices.put()), "enumerate endpoints");
    UINT count = 0;
    check(devices->GetCount(&count), "count endpoints");
    std::ostringstream out;
    out << '[';
    for (UINT i = 0; i < count; ++i) {
        ComPtr<IMMDevice> d;
        check(devices->Item(i, d.put()), "read endpoint");
        LPWSTR raw_id = nullptr;
        check(d->GetId(&raw_id), "read endpoint id");
        const std::wstring id(raw_id);
        CoTaskMemFree(raw_id);
        ComPtr<IMMEndpoint> type;
        check(d->QueryInterface(__uuidof(IMMEndpoint), reinterpret_cast<void**>(type.put())), "get endpoint direction");
        EDataFlow flow;
        check(type->GetDataFlow(&flow), "read endpoint direction");
        ComPtr<IPropertyStore> props;
        check(d->OpenPropertyStore(STGM_READ, props.put()), "read endpoint properties");
        PROPVARIANT name{};
        const HRESULT named = props->GetValue(PKEY_Device_FriendlyName, &name);
        std::wstring display = (SUCCEEDED(named) && name.vt == VT_LPWSTR && name.pwszVal) ? name.pwszVal : L"Unknown";
        PropVariantClear(&name);
        if (i != 0) out << ',';
        out << "{\"endpointId\":" << json_string(id) << ",\"name\":" << json_string(display)
            << ",\"flow\":\"" << (flow == eRender ? "render" : "capture") << "\",\"state\":\"active\"}";
    }
    out << ']';
    return out.str();
}

CaptureResult capture(const CaptureOptions& options, const std::atomic_bool& cancelled) {
    Apartment apartment;
    auto client = options.kind == CaptureKind::process ? process_client(options.pid, options.exclude_tree) :
        endpoint_client(options.endpoint, options.kind == CaptureKind::input ? eCapture : eRender);
    WAVEFORMATEX format = pcm_format();
    const DWORD flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM |
        (options.kind == CaptureKind::input ? 0 : AUDCLNT_STREAMFLAGS_LOOPBACK);
    check(client->Initialize(AUDCLNT_SHAREMODE_SHARED, flags, 0, 0, &format, nullptr), "initialize PCM48 stereo capture");
    Handle ready(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    check(client->SetEventHandle(ready.get()), "set capture event");
    ComPtr<IAudioCaptureClient> reader;
    check(client->GetService(__uuidof(IAudioCaptureClient), reinterpret_cast<void**>(reader.put())), "get capture service");
    auto sink = std::make_unique<CaptureSink>(options.file);
    CaptureResult result;
    const uint64_t target_frames = uint64_t(options.seconds) * cable_sample_rate;
    {
        AudioPriority priority;
        RunningClient running(client.get());
        const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(options.seconds);
        while (!cancelled.load(std::memory_order_relaxed) && result.frames < target_frames &&
               std::chrono::steady_clock::now() < deadline) {
            sink->check_writer();
            const DWORD wait = WaitForSingleObject(ready.get(), 250);
            if (wait == WAIT_FAILED) check_win(FALSE, "capture wait");
            if (wait == WAIT_TIMEOUT) continue;
            UINT32 next = 0;
            check(reader->GetNextPacketSize(&next), "next capture packet");
            while (next != 0 && result.frames < target_frames) {
                BYTE* data = nullptr;
                UINT32 frames = 0;
                DWORD packet_flags = 0;
                UINT64 position = 0, qpc = 0;
                check(reader->GetBuffer(&data, &frames, &packet_flags, &position, &qpc), "get capture buffer");
                {
                    CapturePacket release(reader.get(), frames);
                    const size_t keep = static_cast<size_t>(std::min<uint64_t>(frames, target_frames - result.frames));
                    const bool silent = (packet_flags & AUDCLNT_BUFFERFLAGS_SILENT) != 0;
                    sink->push(silent ? nullptr : data, keep);
                    result.frames += keep;
                    ++result.packets;
                    if (silent) result.silent_frames += keep;
                    if (packet_flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY) ++result.discontinuities;
                    if (packet_flags & AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR) ++result.timestamp_errors;
                }
                check(reader->GetNextPacketSize(&next), "next capture packet");
                if (cancelled.load(std::memory_order_relaxed)) break;
            }
        }
    }
    sink->finish();
    return result;
}

void tone(const std::wstring& id, uint32_t seconds, double frequency, double gain, const std::atomic_bool& cancelled) {
    Apartment apartment;
    auto client = endpoint_client(id, eRender);
    WAVEFORMATEX format = pcm_format();
    check(client->Initialize(AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, 0, 0, &format, nullptr), "initialize tone output");
    Handle ready(CreateEventW(nullptr, FALSE, FALSE, nullptr));
    check(client->SetEventHandle(ready.get()), "set render event");
    UINT32 capacity = 0;
    check(client->GetBufferSize(&capacity), "get render capacity");
    ComPtr<IAudioRenderClient> writer;
    check(client->GetService(__uuidof(IAudioRenderClient), reinterpret_cast<void**>(writer.put())), "get render service");
    BYTE* prime = nullptr;
    check(writer->GetBuffer(capacity, &prime), "prime render buffer");
    check(writer->ReleaseBuffer(capacity, AUDCLNT_BUFFERFLAGS_SILENT), "release prime buffer");
    AudioPriority priority;
    RunningClient running(client.get());
    const uint64_t total = uint64_t(seconds) * cable_sample_rate;
    uint64_t sent = 0;
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(seconds + 3);
    while (sent < total && !cancelled.load(std::memory_order_relaxed)) {
        if (std::chrono::steady_clock::now() >= deadline) throw std::runtime_error("render stalled");
        const DWORD wait = WaitForSingleObject(ready.get(), 250);
        if (wait == WAIT_FAILED) check_win(FALSE, "render wait");
        if (wait == WAIT_TIMEOUT) continue;
        UINT32 padding = 0;
        check(client->GetCurrentPadding(&padding), "get render padding");
        if (padding > capacity) throw std::runtime_error("invalid render padding");
        const auto frames = static_cast<UINT32>(std::min<uint64_t>(capacity - padding, total - sent));
        if (frames == 0) continue;
        BYTE* data = nullptr;
        check(writer->GetBuffer(frames, &data), "get render buffer");
        auto* pcm = reinterpret_cast<StereoFrame*>(data);
        for (UINT32 i = 0; i < frames; ++i) {
            const auto sample = static_cast<int16_t>(std::sin(6.283185307179586 * frequency *
                static_cast<double>(sent + i) / cable_sample_rate) * gain * 32767.0);
            pcm[i] = {sample, sample};
        }
        check(writer->ReleaseBuffer(frames, 0), "release render buffer");
        sent += frames;
    }
    // Allow the final submitted packet to reach the endpoint; bounded on device loss.
    const auto drain_until = std::chrono::steady_clock::now() + std::chrono::milliseconds(500);
    while (!cancelled.load(std::memory_order_relaxed) && std::chrono::steady_clock::now() < drain_until) {
        UINT32 padding = 0;
        check(client->GetCurrentPadding(&padding), "drain render padding");
        if (padding == 0) break;
        if (WaitForSingleObject(ready.get(), 50) == WAIT_FAILED) check_win(FALSE, "drain render wait");
    }
}
} // namespace sonicanvas::win
