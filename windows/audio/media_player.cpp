// SPDX-License-Identifier: MIT
#include "discovery.hpp"
#include "win_support.hpp"
#include <sonicanvas/graph_runtime.hpp>
#include <sonicanvas/pcm_ring.hpp>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#include <propvarutil.h>
#include <chrono>
#include <future>
#include <mutex>
#include <thread>

namespace sonicanvas::win {
namespace {
class MediaSession final {
public:
    MediaSession() { check(MFStartup(MF_VERSION,MFSTARTUP_NOSOCKET),"start Media Foundation"); }
    ~MediaSession() { MFShutdown(); }
};
class BufferLock final {
public:
    explicit BufferLock(IMFMediaBuffer* b):buffer(b) { check(buffer->Lock(&data,nullptr,&size),"read decoded audio"); }
    ~BufferLock() { buffer->Unlock(); }
    BYTE* data=nullptr;DWORD size=0;
private:
    IMFMediaBuffer* buffer;
};
class MediaPlayer final : public GraphStream {
public:
    explicit MediaPlayer(const GraphNode& node):channels_(node.channels),queue_(channels_,48000) {
        const auto file=wide(node.file);const bool loop=node.loop;
        if(!std::filesystem::is_regular_file(file))throw std::runtime_error("audio file does not exist");
        std::promise<void> promise;auto ready=promise.get_future();
        worker_=std::thread([this,file,loop,promise=std::move(promise)]()mutable { decode(file,loop,std::move(promise)); });
        try { if(ready.wait_for(std::chrono::seconds(10))!=std::future_status::ready)throw std::runtime_error("audio file decoder startup timed out");ready.get(); }
        catch(...) { stop_.store(true);if(worker_.joinable())worker_.join();throw; }
    }
    ~MediaPlayer() override { stop_.store(true);if(worker_.joinable())worker_.join(); }
    void read(float* data,size_t frames) noexcept override {
        const size_t got=queue_.pop(data,frames);played_.fetch_add(got);
        if(!eof_.load())underruns_.fetch_add(frames-got);
    }
    void write(const float*,size_t) noexcept override {}
    Json status() const override {
        std::lock_guard guard(errorLock_);const bool ended=eof_.load() && queue_.available()==0;
        return {{"running",error_.empty() && !stop_.load()},{"finished",ended},{"frames",played_.load()},{"underruns",underruns_.load()},{"error",error_}};
    }
private:
    size_t channels_;
    PcmRing queue_;
    std::atomic_bool stop_{false},eof_{false};
    std::atomic<uint64_t> played_{0},underruns_{0};
    mutable std::mutex errorLock_;
    std::string error_;
    std::thread worker_;
    void decode(const std::wstring& file,bool loop,std::promise<void> ready) noexcept {
        bool announced=false;
        try {
            Apartment apartment;MediaSession media;
            ComPtr<IMFSourceReader> reader;check(MFCreateSourceReaderFromURL(file.c_str(),nullptr,reader.put()),"open audio file decoder");
            check(reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_ALL_STREAMS),FALSE),"disable non-audio streams");
            check(reader->SetStreamSelection(static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM),TRUE),"select audio stream");
            ComPtr<IMFMediaType> format;check(MFCreateMediaType(format.put()),"create player format");
            check(format->SetGUID(MF_MT_MAJOR_TYPE,MFMediaType_Audio),"set audio media type");
            check(format->SetGUID(MF_MT_SUBTYPE,MFAudioFormat_Float),"set player float32 format");
            check(format->SetUINT32(MF_MT_AUDIO_NUM_CHANNELS,static_cast<UINT32>(channels_)),"set player channels");
            check(format->SetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND,48000),"set player sample rate");
            check(format->SetUINT32(MF_MT_AUDIO_BITS_PER_SAMPLE,32),"set player sample width");
            check(format->SetUINT32(MF_MT_AUDIO_BLOCK_ALIGNMENT,static_cast<UINT32>(channels_*4)),"set player block alignment");
            check(format->SetUINT32(MF_MT_AUDIO_AVG_BYTES_PER_SECOND,static_cast<UINT32>(channels_*4*48000)),"set player byte rate");
            check(reader->SetCurrentMediaType(static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM),nullptr,format.get()),"decode file as 48 kHz float audio");
            uint64_t decoded=0,cycleStart=0;
            while(!stop_.load()) {
                DWORD flags=0;ComPtr<IMFSample> sample;
                check(reader->ReadSample(static_cast<DWORD>(MF_SOURCE_READER_FIRST_AUDIO_STREAM),0,nullptr,&flags,nullptr,sample.put()),"decode audio packet");
                if(flags&MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED)throw std::runtime_error("audio file changed format during playback");
                if(sample.get()) {
                    ComPtr<IMFMediaBuffer> buffer;check(sample->ConvertToContiguousBuffer(buffer.put()),"assemble decoded packet");
                    BufferLock samples(buffer.get());
                    if(samples.size%(channels_*4)!=0)throw std::runtime_error("decoded audio packet is not frame-aligned");
                    size_t remaining=samples.size/(channels_*4);const float* source=reinterpret_cast<const float*>(samples.data);
                    while(remaining && !stop_.load()) {
                        const size_t frames=std::min<size_t>(480,remaining);
                        if(queue_.push(source,frames)) {
                            source+=frames*channels_;remaining-=frames;decoded+=frames;
                            if(!announced && decoded>=2400) { announced=true;ready.set_value(); }
                        } else std::this_thread::sleep_for(std::chrono::milliseconds(2));
                    }
                }
                if(flags&MF_SOURCE_READERF_ENDOFSTREAM) {
                    if(!announced) { announced=true;ready.set_value(); }
                    if(!loop || decoded==cycleStart) { eof_.store(true);break; }
                    cycleStart=decoded;PROPVARIANT position{};position.vt=VT_I8;position.hVal.QuadPart=0;
                    check(reader->SetCurrentPosition(GUID_NULL,position),"loop audio file");
                }
            }
            if(!announced) { announced=true;ready.set_value(); }
        } catch(const std::exception& e) {
            { std::lock_guard guard(errorLock_);error_=e.what(); }
            if(!announced)ready.set_exception(std::current_exception());
        }
    }
};
}
std::shared_ptr<GraphStream> make_media_player(const GraphNode& node) { return std::make_shared<MediaPlayer>(node); }
} // namespace sonicanvas::win
