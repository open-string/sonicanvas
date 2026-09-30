// SPDX-License-Identifier: MIT
// Original Sonicanvas PortCls/WaveRT implementation. SDK interfaces are used
// directly; no SysVAD source files are linked into this driver.
#pragma once
#include <ntddk.h>
#include <portcls.h>
#include <ksdebug.h>
#include "kernel_placement.hpp"
#include <sonicanvas/cable_clock.hpp>
#include <sonicanvas/multichannel_cable.hpp>

namespace sonicanvas {
constexpr ULONG driver_pool_tag = 'aCnS';

template<class T, class... Args> T* allocate_object(Args... args) {
    auto memory = ExAllocatePool2(POOL_FLAG_NON_PAGED, sizeof(T), driver_pool_tag);
    return memory ? new (memory) T(args...) : nullptr;
}
template<class T> void destroy_object(T* value) {
    value->~T();
    ExFreePoolWithTag(value, driver_pool_tag);
}

// One instance per root-enumerated PnP adapter, shared by its two wave miniports.
// No process pointer, user-mapped pointer, or unbounded queue is retained here.
struct CableAdapter final {
    volatile LONG references = 1;
    volatile LONG render_open = 0;
    volatile LONG capture_open = 0;
    KSPIN_LOCK lock;
    ULONG channels;
    ULONG frame_bytes;
    MultichannelCable cable;
    KSDATARANGE_AUDIO range{};
    PKSDATARANGE ranges[1]{};
    PCPIN_DESCRIPTOR pins[2][2]{};
    PCFILTER_DESCRIPTOR descriptions[2]{};
    uint64_t epoch = 0;
    uint64_t frequency = 0;
    explicit CableAdapter(ULONG count);
    void AddRef() { InterlockedIncrement(&references); }
    void Release() { if (InterlockedDecrement(&references) == 0) destroy_object(this); }
    uint64_t Now() const;
    void Reset();
};

class WaveStream final : public IMiniportWaveRTStreamNotification {
    volatile LONG references_ = 1;
    CableAdapter* adapter_;
    PPORTWAVERTSTREAM port_;
    bool capture_;
    KSPIN_LOCK lock_;
    PEX_TIMER timer_ = nullptr;
    PMDL mdl_ = nullptr;
    SHORT* buffer_ = nullptr;
    ULONG buffer_frames_ = 0;
    ULONG notification_frames_ = 0;
    PKEVENT events_[8] = {};
    KSSTATE state_ = KSSTATE_STOP;
    uint64_t origin_ = 0;
    uint64_t processed_ = 0;
    uint64_t linear_ = 0;
    uint64_t notification_ = 0;
    // SetState/FreeAudioBuffer are serialized by PortCls at PASSIVE_LEVEL;
    // every position, buffer and notification access is also under lock_.
    void UpdateLocked();
    static void Tick(PEX_TIMER, PVOID);
    void StopTimer();
public:
    WaveStream(CableAdapter*, PPORTWAVERTSTREAM, bool);
    ~WaveStream();
    bool Ready() const { return timer_ != nullptr; }
    STDMETHODIMP QueryInterface(REFIID, PVOID*) override;
    STDMETHODIMP_(ULONG) AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&references_)); }
    STDMETHODIMP_(ULONG) Release() override;
    IMP_IMiniportWaveRTStream;
    IMP_IMiniportWaveRTStreamNotification;
};

class WaveMiniport final : public IMiniportWaveRT {
    volatile LONG references_ = 1;
    CableAdapter* adapter_;
    bool capture_;
public:
    WaveMiniport(CableAdapter* adapter, bool capture) : adapter_(adapter), capture_(capture) { adapter_->AddRef(); }
    ~WaveMiniport() { adapter_->Release(); }
    STDMETHODIMP QueryInterface(REFIID, PVOID*) override;
    STDMETHODIMP_(ULONG) AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&references_)); }
    STDMETHODIMP_(ULONG) Release() override;
    IMP_IMiniportWaveRT;
};

class TopologyMiniport final : public IMiniportTopology {
    volatile LONG references_ = 1;
    bool capture_;
public:
    explicit TopologyMiniport(bool capture) : capture_(capture) {}
    STDMETHODIMP QueryInterface(REFIID, PVOID*) override;
    STDMETHODIMP_(ULONG) AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&references_)); }
    STDMETHODIMP_(ULONG) Release() override;
    IMP_IMiniportTopology;
};

bool ValidFormat(PKSDATAFORMAT,ULONG channels);
void ConfigureDescriptions(CableAdapter&);
PCFILTER_DESCRIPTOR* WaveDescription(bool capture);
PCFILTER_DESCRIPTOR* TopologyDescription(bool capture);
NTSTATUS FormatIntersection(ULONG, PKSDATARANGE, ULONG, PVOID, PULONG,ULONG channels);
} // namespace sonicanvas
