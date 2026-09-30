// SPDX-License-Identifier: MIT
// Uses documented Windows Core Audio APIs. No injection or external cable SDK.
#include "wasapi.hpp"
#include "win_support.hpp"
#include "capture_sink.hpp"
#include "audio_stream.hpp"
#include "platform.hpp"
#include <sonicanvas/pcm_ring.hpp>
#include <sonicanvas/clock_bridge.hpp>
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
#include <future>
#include <mutex>
#include <thread>
#include <ks.h>
#include <ksmedia.h>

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

nlohmann::json probe_process_loopback() {
    auto result=platform_info();
    result["feature"]="processLoopback";result["audioObserved"]=false;
    // Exercise activation and the same float32/event format as the graph. Do
    // not record anyone's audio and do not interpret silence as lack of support.
    try {
        Apartment apartment;
        auto client=process_client(GetCurrentProcessId(),false);
        WAVEFORMATEX format{};format.wFormatTag=WAVE_FORMAT_IEEE_FLOAT;format.nChannels=2;
        format.nSamplesPerSec=48000;format.wBitsPerSample=32;format.nBlockAlign=8;format.nAvgBytesPerSec=384000;
        check(client->Initialize(AUDCLNT_SHAREMODE_SHARED,AUDCLNT_STREAMFLAGS_LOOPBACK|AUDCLNT_STREAMFLAGS_EVENTCALLBACK|AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,0,0,&format,nullptr),"initialize process loopback probe");
        Handle event(CreateEventW(nullptr,FALSE,FALSE,nullptr));
        check(client->SetEventHandle(event.get()),"set process loopback probe event");
        ComPtr<IAudioCaptureClient> reader;
        check(client->GetService(__uuidof(IAudioCaptureClient),reinterpret_cast<void**>(reader.put())),"get process loopback probe service");
        check(client->Start(),"start process loopback probe");check(client->Stop(),"stop process loopback probe");
        result["state"]="supported";result["hresult"]="0x00000000";
    } catch(const HResultError& e) {
        // Only definitive API absence is unavailable. Device/service/permission
        // errors remain retryable failures, not a blanket OS-version rejection.
        result["state"]=(e.status==E_NOTIMPL || e.status==E_NOINTERFACE || e.status==HRESULT_FROM_WIN32(ERROR_NOT_SUPPORTED)) ? "unavailable" : "failed";
        std::ostringstream code;code<<"0x"<<std::hex<<std::uppercase<<std::setw(8)<<std::setfill('0')<<static_cast<uint32_t>(e.status);
        result["hresult"]=code.str();result["error"]=e.what();
    } catch(const std::exception& e) {result["state"]="failed";result["error"]=e.what();result["hresult"]=nullptr;}
    return result;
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
struct AudioStream::Impl {
    explicit Impl(size_t count):channels(count),ring(count),bridge(count) {}
    ~Impl() { stopping.store(true);if(worker.joinable())worker.join(); }
    size_t channels;
    PcmRing ring;
    ClockBridge bridge;
    std::atomic<double> clock_ppm{0};
    std::atomic<uint64_t> clock_recoveries{0};
    std::atomic_bool stopping{false},running{false};
    std::atomic<uint64_t> frames{0},underruns{0},overflows{0},discontinuities{0};
    mutable std::mutex error_lock;
    std::string error;
    std::thread worker;
    size_t consume(float* data,size_t count) noexcept {
        const auto delivered=bridge.read(ring,data,count);
        clock_ppm.store(bridge.ppm(),std::memory_order_relaxed);
        clock_recoveries.store(bridge.recoveries(),std::memory_order_relaxed);
        if(bridge.recoveries()!=0 && delivered<count)underruns.fetch_add(count-delivered,std::memory_order_relaxed);
        return delivered;
    }

    void start(CaptureOptions options,bool render) {
        std::promise<void> started;auto ready=started.get_future();
        worker=std::thread([this,options=std::move(options),render,started=std::move(started)]() mutable {
            bool announced=false;
            try {
                Apartment apartment;
                auto client=render ? endpoint_client(options.endpoint,eRender) : options.kind==CaptureKind::process ? process_client(options.pid,options.exclude_tree) : endpoint_client(options.endpoint,options.kind==CaptureKind::input ? eCapture : eRender);
                WAVEFORMATEXTENSIBLE format{};
                format.Format.wFormatTag=channels>2 ? WAVE_FORMAT_EXTENSIBLE : WAVE_FORMAT_IEEE_FLOAT;
                format.Format.nChannels=static_cast<WORD>(channels);format.Format.nSamplesPerSec=48000;
                format.Format.wBitsPerSample=32;format.Format.nBlockAlign=static_cast<WORD>(channels*4);format.Format.nAvgBytesPerSec=48000*format.Format.nBlockAlign;
                format.Format.cbSize=channels>2 ? 22 : 0;format.Samples.wValidBitsPerSample=32;format.SubFormat=GUID{0x00000003,0x0000,0x0010,{0x80,0x00,0x00,0xaa,0x00,0x38,0x9b,0x71}};
                const DWORD flags=AUDCLNT_STREAMFLAGS_EVENTCALLBACK|AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM|
                    ((!render && options.kind!=CaptureKind::input) ? AUDCLNT_STREAMFLAGS_LOOPBACK : 0);
                check(client->Initialize(AUDCLNT_SHAREMODE_SHARED,flags,0,0,&format.Format,nullptr),"initialize graph stream at 48 kHz float32");
                Handle event(CreateEventW(nullptr,FALSE,FALSE,nullptr));check(client->SetEventHandle(event.get()),"set graph audio event");
                ComPtr<IAudioCaptureClient> reader;ComPtr<IAudioRenderClient> writer;UINT32 capacity=0;
                if(render) {
                    check(client->GetService(__uuidof(IAudioRenderClient),reinterpret_cast<void**>(writer.put())),"get graph render service");
                    check(client->GetBufferSize(&capacity),"get graph render capacity");
                    BYTE* prime=nullptr;check(writer->GetBuffer(capacity,&prime),"prime graph output");check(writer->ReleaseBuffer(capacity,AUDCLNT_BUFFERFLAGS_SILENT),"prime graph output release");
                } else check(client->GetService(__uuidof(IAudioCaptureClient),reinterpret_cast<void**>(reader.put())),"get graph capture service");
                AudioPriority priority;RunningClient playback(client.get());running.store(true);announced=true;started.set_value();
                while(!stopping.load(std::memory_order_relaxed)) {
                    const DWORD waited=WaitForSingleObject(event.get(),100);
                    if(waited==WAIT_FAILED)check_win(FALSE,"graph stream wait");if(waited==WAIT_TIMEOUT)continue;
                    if(render) {
                        UINT32 padding=0;check(client->GetCurrentPadding(&padding),"graph render padding");
                        if(padding>capacity)throw std::runtime_error("invalid graph render padding");
                        const UINT32 count=capacity-padding;if(count==0)continue;
                        BYTE* buffer=nullptr;check(writer->GetBuffer(count,&buffer),"graph render buffer");
                        consume(reinterpret_cast<float*>(buffer),count);
                        check(writer->ReleaseBuffer(count,0),"graph render release");frames.fetch_add(count,std::memory_order_relaxed);
                    } else {
                        UINT32 next=0;check(reader->GetNextPacketSize(&next),"graph capture packet size");
                        while(next!=0 && !stopping.load(std::memory_order_relaxed)) {
                            BYTE* buffer=nullptr;UINT32 count=0;DWORD packet=0;
                            check(reader->GetBuffer(&buffer,&count,&packet,nullptr,nullptr),"graph capture buffer");
                            {
                                CapturePacket release(reader.get(),count);
                                if(!ring.push(packet&AUDCLNT_BUFFERFLAGS_SILENT ? nullptr : reinterpret_cast<float*>(buffer),count))overflows.fetch_add(count,std::memory_order_relaxed);
                                if(packet&AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY)discontinuities.fetch_add(1,std::memory_order_relaxed);
                                frames.fetch_add(count,std::memory_order_relaxed);
                            }
                            check(reader->GetNextPacketSize(&next),"graph next capture packet");
                        }
                    }
                }
            } catch(const std::exception& failure) {
                { std::lock_guard lock(error_lock);error=failure.what(); }
                if(!announced)started.set_exception(std::current_exception());
            }
            running.store(false);
        });
        if(ready.wait_for(std::chrono::seconds(12))!=std::future_status::ready)throw std::runtime_error("audio stream startup timed out");
        ready.get();
    }
};
AudioStream::AudioStream(const CaptureOptions& options,size_t channels):impl_(std::make_unique<Impl>(channels)) { impl_->start(options,false); }
AudioStream::AudioStream(const std::wstring& id,size_t channels):impl_(std::make_unique<Impl>(channels)) { CaptureOptions options;options.endpoint=id;impl_->start(options,true); }
AudioStream::~AudioStream()=default;
void AudioStream::read(float* data,size_t count) noexcept {
    impl_->consume(data,count);
}
void AudioStream::write(const float* data,size_t count) noexcept { if(!impl_->ring.push(data,count))impl_->overflows.fetch_add(count,std::memory_order_relaxed); }
StreamStats AudioStream::stats() const {
    std::lock_guard lock(impl_->error_lock);
    return {impl_->frames.load(),impl_->underruns.load(),impl_->overflows.load(),impl_->discontinuities.load(),impl_->running.load(),impl_->error,impl_->clock_ppm.load(),impl_->ring.available(),impl_->clock_recoveries.load()};
}
} // namespace sonicanvas::win
