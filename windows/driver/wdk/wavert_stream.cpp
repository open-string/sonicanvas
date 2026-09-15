// SPDX-License-Identifier: MIT
#include "wavert.hpp"

namespace sonicanvas {
CableAdapter::CableAdapter(ULONG count) : channels(count),frame_bytes(count*2),cable(count) {
    ConfigureDescriptions(*this);
    KeInitializeSpinLock(&lock);
    LARGE_INTEGER freq;
    epoch = static_cast<uint64_t>(KeQueryPerformanceCounter(&freq).QuadPart);
    frequency = static_cast<uint64_t>(freq.QuadPart);
}
uint64_t CableAdapter::Now() const {
    const auto ticks = static_cast<uint64_t>(KeQueryPerformanceCounter(nullptr).QuadPart);
    return cable_frame_at(ticks >= epoch ? ticks - epoch : 0, frequency);
}
void CableAdapter::Reset() {
    KIRQL irql;
    KeAcquireSpinLock(&lock, &irql);
    cable.reset();
    KeReleaseSpinLock(&lock, irql);
}

WaveStream::WaveStream(CableAdapter* adapter, PPORTWAVERTSTREAM port, bool capture)
    : adapter_(adapter), port_(port), capture_(capture) {
    adapter_->AddRef();
    port_->AddRef();
    KeInitializeSpinLock(&lock_);
    timer_ = ExAllocateTimer(Tick, this, EX_TIMER_HIGH_RESOLUTION);
}
#pragma code_seg("PAGE")
WaveStream::~WaveStream() {
    PAGED_CODE();
    // Wait for the callback before releasing its context or buffer. PortCls has
    // released all interface references, so there can be no new method calls.
    if (timer_) ExDeleteTimer(timer_, TRUE, TRUE, nullptr);
    if (mdl_) {
        if (buffer_) port_->UnmapAllocatedPages(buffer_, mdl_);
        port_->FreePagesFromMdl(mdl_);
    }
    if (!capture_) adapter_->Reset();
    InterlockedDecrement(capture_ ? &adapter_->capture_open : &adapter_->render_open);
    port_->Release();
    adapter_->Release();
}
#pragma code_seg()
STDMETHODIMP WaveStream::QueryInterface(REFIID iid, PVOID* object) {
    if (!object) return STATUS_INVALID_PARAMETER;
    *object = nullptr;
    if (IsEqualGUIDAligned(iid, IID_IUnknown) || IsEqualGUIDAligned(iid, IID_IMiniportWaveRTStream) ||
        IsEqualGUIDAligned(iid, IID_IMiniportWaveRTStreamNotification)) {
        *object = static_cast<IMiniportWaveRTStreamNotification*>(this);
        AddRef();
        return STATUS_SUCCESS;
    }
    return STATUS_NOINTERFACE;
}
STDMETHODIMP_(ULONG) WaveStream::Release() {
    const auto refs = InterlockedDecrement(&references_);
    if (!refs) destroy_object(this);
    return static_cast<ULONG>(refs);
}

// lock_ always precedes adapter_->lock. No adapter method acquires a stream
// lock, so Render/Capture callbacks cannot deadlock each other.
void WaveStream::UpdateLocked() {
    if (state_ != KSSTATE_RUN || !buffer_ || !buffer_frames_) return;
    const auto now = adapter_->Now();
    if (now <= processed_) return;
    auto remaining = now - processed_;
    // A suspended or badly delayed client cannot make a DPC walk many seconds
    // of overwritten DMA. Age out that interval and process at most one ring.
    if (remaining > buffer_frames_) {
        const auto skip = remaining - buffer_frames_;
        processed_ += skip;
        linear_ += skip;
        remaining = buffer_frames_;
        if (!capture_) adapter_->Reset();
    }
    while (remaining) {
        const auto offset = static_cast<ULONG>(linear_ % buffer_frames_);
        const auto available = min(buffer_frames_ - offset, cable_max_packet_frames);
        const auto count = static_cast<ULONG>(min(remaining, static_cast<uint64_t>(available)));
        KIRQL irql;
        KeAcquireSpinLock(&adapter_->lock, &irql);
        if (capture_) {
            // Both streams use the SAME adapter clock, irrespective of which
            // started first. A fixed lag permits the producer's DPC to finish.
            if (processed_ >= cable_capture_delay_frames) {
                adapter_->cable.read(processed_ - cable_capture_delay_frames, buffer_ + offset*adapter_->channels, count);
            } else {
                RtlZeroMemory(buffer_ + offset*adapter_->channels, count * adapter_->frame_bytes);
            }
        } else {
            adapter_->cable.write(processed_, buffer_ + offset*adapter_->channels, count);
            // Retired render frames are no longer owned by the producer.
            // Clear them before notifying the client so an underrun is silent
            // instead of replaying the last DMA ring indefinitely.
            RtlZeroMemory(buffer_ + offset*adapter_->channels, count * adapter_->frame_bytes);
        }
        KeReleaseSpinLock(&adapter_->lock, irql);
        processed_ += count;
        linear_ += count;
        remaining -= count;
    }
    if (notification_frames_) {
        const auto packet = linear_ / notification_frames_;
        if (packet != notification_) {
            notification_ = packet;
            // Events belong to PortCls and remain valid until unregistered.
            // Unregister takes this same lock, including against GetPosition.
            for (auto event : events_) if (event) KeSetEvent(event, IO_NO_INCREMENT, FALSE);
        }
    }
}
void WaveStream::Tick(PEX_TIMER, PVOID context) {
    auto stream = static_cast<WaveStream*>(context);
    KIRQL irql;
    KeAcquireSpinLock(&stream->lock_, &irql);
    stream->UpdateLocked();
    KeReleaseSpinLock(&stream->lock_, irql);
}
#pragma code_seg("PAGE")
void WaveStream::StopTimer() {
    PAGED_CODE();
    if (timer_) {
        ExCancelTimer(timer_, nullptr);
        // KeFlushQueuedDpcs waits for a queued/in-flight periodic callback.
        // state_ is set before this wait, and the callback never rearms itself.
        KeFlushQueuedDpcs();
    }
}
#pragma code_seg()
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::SetFormat(PKSDATAFORMAT format) {
    return ValidFormat(format,adapter_->channels) ? STATUS_SUCCESS : STATUS_NO_MATCH;
}
#pragma code_seg()
// Passive entry, but nonpaged code: this routine raises IRQL while locked.
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::SetState(KSSTATE state) {
    NT_ASSERT(KeGetCurrentIrql() == PASSIVE_LEVEL);
    if (state < KSSTATE_STOP || state > KSSTATE_RUN) return STATUS_INVALID_PARAMETER;
    KIRQL irql;
    KeAcquireSpinLock(&lock_, &irql);
    if (state == state_) {
        KeReleaseSpinLock(&lock_, irql);
        return STATUS_SUCCESS;
    }
    if (state == KSSTATE_RUN && (!buffer_ || !timer_)) {
        KeReleaseSpinLock(&lock_, irql);
        return STATUS_INVALID_DEVICE_STATE;
    }
    UpdateLocked();
    state_ = state;
    if (state == KSSTATE_RUN) {
        origin_ = processed_ = adapter_->Now();
        if (!capture_) adapter_->Reset();
    }
    if (state == KSSTATE_STOP) {
        origin_ = processed_ = linear_ = notification_ = 0;
        if (buffer_) RtlZeroMemory(buffer_, buffer_frames_ * adapter_->frame_bytes);
        if (!capture_) adapter_->Reset();
    }
    KeReleaseSpinLock(&lock_, irql);
    if (state == KSSTATE_RUN) {
        ExSetTimer(timer_, -10000, 10000, nullptr); // 1 ms, active streams only.
    } else {
        StopTimer();
    }
    return STATUS_SUCCESS;
}
#pragma code_seg()
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::GetPosition(PKSAUDIO_POSITION position) {
    if (!position) return STATUS_INVALID_PARAMETER;
    KIRQL irql;
    KeAcquireSpinLock(&lock_, &irql);
    UpdateLocked();
    const auto offset = buffer_frames_ ? (linear_ % buffer_frames_) * adapter_->frame_bytes : 0;
    position->PlayOffset = offset;
    position->WriteOffset = offset;
    KeReleaseSpinLock(&lock_, irql);
    return STATUS_SUCCESS;
}
#pragma code_seg()
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::AllocateAudioBuffer(ULONG requested, PMDL* mdl,
    PULONG actual, PULONG offset, MEMORY_CACHING_TYPE* cache) {
    NT_ASSERT(KeGetCurrentIrql() == PASSIVE_LEVEL);
    if (!mdl || !actual || !offset || !cache) return STATUS_INVALID_PARAMETER;
    *mdl = nullptr; *actual = 0; *offset = 0; *cache = MmCached;
    if (mdl_ || state_ == KSSTATE_RUN) return STATUS_INVALID_DEVICE_STATE;
    if (requested < 48*adapter_->frame_bytes || requested > 4800*adapter_->frame_bytes) return STATUS_INVALID_PARAMETER;
    requested -= requested % adapter_->frame_bytes;
    PHYSICAL_ADDRESS high;
    high.QuadPart = MAXLONGLONG;
    auto allocation = port_->AllocatePagesForMdl(high, requested);
    if (!allocation) return STATUS_INSUFFICIENT_RESOURCES;
    auto mapped = static_cast<SHORT*>(port_->MapAllocatedPages(allocation, MmCached));
    if (!mapped) {
        port_->FreePagesFromMdl(allocation);
        return STATUS_INSUFFICIENT_RESOURCES;
    }
    RtlZeroMemory(mapped, requested);
    KIRQL irql;
    KeAcquireSpinLock(&lock_, &irql);
    mdl_ = allocation; buffer_ = mapped; buffer_frames_ = requested / adapter_->frame_bytes;
    KeReleaseSpinLock(&lock_, irql);
    *mdl = allocation; *actual = requested;
    return STATUS_SUCCESS;
}
_Use_decl_annotations_
STDMETHODIMP_(VOID) WaveStream::FreeAudioBuffer(PMDL mdl, ULONG) {
    NT_ASSERT(KeGetCurrentIrql() == PASSIVE_LEVEL);
    SetState(KSSTATE_STOP);
    StopTimer();
    // PortCls supplies exactly the MDL allocated by this stream; reject a
    // mismatched one rather than freeing an arbitrary allocation.
    if (!mdl || mdl != mdl_) return;
    KIRQL irql;
    KeAcquireSpinLock(&lock_, &irql);
    auto mapped = buffer_;
    buffer_ = nullptr; mdl_ = nullptr; buffer_frames_ = notification_frames_ = 0;
    KeReleaseSpinLock(&lock_, irql);
    port_->UnmapAllocatedPages(mapped, mdl);
    port_->FreePagesFromMdl(mdl);
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::AllocateBufferWithNotification(ULONG count, ULONG requested,
    PMDL* mdl, PULONG actual, PULONG offset, MEMORY_CACHING_TYPE* cache) {
    NT_ASSERT(KeGetCurrentIrql() == PASSIVE_LEVEL);
    if (count != 1 && count != 2) return STATUS_INVALID_PARAMETER;
    if (requested % (count * adapter_->frame_bytes)) return STATUS_INVALID_PARAMETER;
    const auto status = AllocateAudioBuffer(requested, mdl, actual, offset, cache);
    if (NT_SUCCESS(status)) notification_frames_ = *actual / (count * adapter_->frame_bytes);
    return status;
}
_Use_decl_annotations_
STDMETHODIMP_(VOID) WaveStream::FreeBufferWithNotification(PMDL mdl, ULONG size) { FreeAudioBuffer(mdl, size); }
#pragma code_seg()
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::RegisterNotificationEvent(PKEVENT event) {
    if (!event) return STATUS_INVALID_PARAMETER;
    KIRQL irql;
    KeAcquireSpinLock(&lock_, &irql);
    for (auto entry : events_) if (entry == event) {
        KeReleaseSpinLock(&lock_, irql);
        return STATUS_SUCCESS;
    }
    for (auto& entry : events_) if (!entry) {
        entry = event;
        KeReleaseSpinLock(&lock_, irql);
        return STATUS_SUCCESS;
    }
    KeReleaseSpinLock(&lock_, irql);
    return STATUS_INSUFFICIENT_RESOURCES;
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::UnregisterNotificationEvent(PKEVENT event) {
    KIRQL irql;
    KeAcquireSpinLock(&lock_, &irql);
    for (auto& entry : events_) if (entry == event) entry = nullptr;
    KeReleaseSpinLock(&lock_, irql);
    return STATUS_SUCCESS;
}
_Use_decl_annotations_
STDMETHODIMP_(VOID) WaveStream::GetHWLatency(KSRTAUDIO_HWLATENCY* latency) {
    RtlZeroMemory(latency, sizeof(*latency));
    if (capture_) latency->ChipsetDelay = 300000; // 30 ms, units are 100 ns.
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::GetPositionRegister(KSRTAUDIO_HWREGISTER*) { return STATUS_NOT_SUPPORTED; }
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveStream::GetClockRegister(KSRTAUDIO_HWREGISTER*) { return STATUS_NOT_SUPPORTED; }
} // namespace sonicanvas
