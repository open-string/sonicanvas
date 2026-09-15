// SPDX-License-Identifier: MIT
#include <initguid.h>
#include "wavert.hpp"

// MSVC emits deleting-destructor variants for the PortCls interfaces even
// though Release uses explicit destruction. All objects use this pool tag.
void __cdecl operator delete(void* memory) noexcept {
    if (memory) ExFreePoolWithTag(memory, sonicanvas::driver_pool_tag);
}
void __cdecl operator delete(void* memory, size_t) noexcept {
    if (memory) ExFreePoolWithTag(memory, sonicanvas::driver_pool_tag);
}

namespace sonicanvas {
STDMETHODIMP WaveMiniport::QueryInterface(REFIID iid, PVOID* object) {
    if (!object) return STATUS_INVALID_PARAMETER;
    *object = nullptr;
    if (IsEqualGUIDAligned(iid, IID_IUnknown) || IsEqualGUIDAligned(iid, IID_IMiniport) ||
        IsEqualGUIDAligned(iid, IID_IMiniportWaveRT)) {
        *object = static_cast<IMiniportWaveRT*>(this); AddRef(); return STATUS_SUCCESS;
    }
    return STATUS_NOINTERFACE;
}
STDMETHODIMP_(ULONG) WaveMiniport::Release() {
    const auto refs = InterlockedDecrement(&references_);
    if (!refs) destroy_object(this);
    return static_cast<ULONG>(refs);
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveMiniport::Init(PUNKNOWN, PRESOURCELIST, PPORTWAVERT) { return STATUS_SUCCESS; }
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveMiniport::GetDescription(PPCFILTER_DESCRIPTOR* description) {
    *description = &adapter_->descriptions[capture_ ? 1 : 0]; return STATUS_SUCCESS;
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveMiniport::DataRangeIntersection(ULONG pin, PKSDATARANGE range,
    PKSDATARANGE, ULONG size, PVOID output, PULONG required) {
    if (pin != (capture_ ? 1u : 0u)) return STATUS_NO_MATCH;
    return FormatIntersection(pin, range, size, output, required,adapter_->channels);
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveMiniport::GetDeviceDescription(PDEVICE_DESCRIPTION description) {
    RtlZeroMemory(description, sizeof(*description));
    description->Version = DEVICE_DESCRIPTION_VERSION;
    description->Master = TRUE;
    description->ScatterGather = TRUE;
    description->Dma32BitAddresses = TRUE;
    description->Dma64BitAddresses = TRUE;
    description->InterfaceType = PCIBus;
    description->MaximumLength = 4800*adapter_->frame_bytes;
    return STATUS_SUCCESS;
}
#pragma code_seg("PAGE")
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) WaveMiniport::NewStream(PMINIPORTWAVERTSTREAM* stream,
    PPORTWAVERTSTREAM port, ULONG pin, BOOLEAN capture, PKSDATAFORMAT format) {
    PAGED_CODE();
    if (!stream || !port) return STATUS_INVALID_PARAMETER;
    *stream = nullptr;
    if (!!capture != capture_ || pin != (capture_ ? 1u : 0u) || !ValidFormat(format,adapter_->channels)) return STATUS_NO_MATCH;
    auto count = capture_ ? &adapter_->capture_open : &adapter_->render_open;
    const auto opened = InterlockedIncrement(count);
    if (opened > (capture_ ? 8 : 1)) {
        InterlockedDecrement(count); return STATUS_INSUFFICIENT_RESOURCES;
    }
    auto result = allocate_object<WaveStream>(adapter_, port, capture_);
    if (!result) { InterlockedDecrement(count); return STATUS_INSUFFICIENT_RESOURCES; }
    if (!result->Ready()) { result->Release(); return STATUS_INSUFFICIENT_RESOURCES; }
    *stream = result;
    return STATUS_SUCCESS;
}
#pragma code_seg()
STDMETHODIMP TopologyMiniport::QueryInterface(REFIID iid, PVOID* object) {
    if (!object) return STATUS_INVALID_PARAMETER;
    *object = nullptr;
    if (IsEqualGUIDAligned(iid, IID_IUnknown) || IsEqualGUIDAligned(iid, IID_IMiniport) ||
        IsEqualGUIDAligned(iid, IID_IMiniportTopology)) {
        *object = static_cast<IMiniportTopology*>(this); AddRef(); return STATUS_SUCCESS;
    }
    return STATUS_NOINTERFACE;
}
STDMETHODIMP_(ULONG) TopologyMiniport::Release() {
    const auto refs = InterlockedDecrement(&references_);
    if (!refs) destroy_object(this);
    return static_cast<ULONG>(refs);
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) TopologyMiniport::Init(PUNKNOWN, PRESOURCELIST, PPORTTOPOLOGY) { return STATUS_SUCCESS; }
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) TopologyMiniport::GetDescription(PPCFILTER_DESCRIPTOR* description) {
    *description = TopologyDescription(capture_); return STATUS_SUCCESS;
}
_Use_decl_annotations_
STDMETHODIMP_(NTSTATUS) TopologyMiniport::DataRangeIntersection(ULONG, PKSDATARANGE,
    PKSDATARANGE, ULONG, PVOID, PULONG required) { *required = 0; return STATUS_NOT_IMPLEMENTED; }

namespace {
NTSTATUS install(PDEVICE_OBJECT device, PIRP irp, PRESOURCELIST resources,
    PCWSTR name, REFCLSID clsid, PUNKNOWN miniport, PPORT* installed) {
    *installed = nullptr;
    PPORT port = nullptr;
    auto status = PcNewPort(&port, clsid);
    if (NT_SUCCESS(status)) status = port->Init(device, irp, miniport, nullptr, resources);
    // PortCls declares this input PWSTR for historical reasons; it reads it.
    if (NT_SUCCESS(status)) status = PcRegisterSubdevice(device, const_cast<PWSTR>(name), port);
    if (NT_SUCCESS(status)) *installed = port;
    else if (port) port->Release();
    return status;
}
#pragma code_seg("PAGE")
NTSTATUS StartDevice(PDEVICE_OBJECT device, PIRP irp, PRESOURCELIST resources) {
    PAGED_CODE();
    ULONG channels=2;
    auto physical=IoGetDeviceAttachmentBaseRef(device);HANDLE key=nullptr;
    if(physical && NT_SUCCESS(IoOpenDeviceRegistryKey(physical,PLUGPLAY_REGKEY_DEVICE,KEY_READ,&key))) {
        UNICODE_STRING name;RtlInitUnicodeString(&name,L"SonicanvasChannels");
        UCHAR storage[sizeof(KEY_VALUE_PARTIAL_INFORMATION)+sizeof(ULONG)]={};ULONG required=0;
        if(NT_SUCCESS(ZwQueryValueKey(key,&name,KeyValuePartialInformation,storage,sizeof(storage),&required))) {
            auto value=reinterpret_cast<PKEY_VALUE_PARTIAL_INFORMATION>(storage);
            if(value->Type==REG_DWORD && value->DataLength==sizeof(ULONG))RtlCopyMemory(&channels,value->Data,sizeof(channels));
        }
        ZwClose(key);
    }
    if(physical)ObDereferenceObject(physical);
    if(!valid_cable_channels(channels))return STATUS_INVALID_PARAMETER;
    auto adapter = allocate_object<CableAdapter>(channels);
    if (!adapter) return STATUS_INSUFFICIENT_RESOURCES;
    NTSTATUS status = STATUS_SUCCESS;
    PPORT ports[4] = {};
    for (ULONG i = 0; i < 2 && NT_SUCCESS(status); ++i) {
        const bool capture = i != 0;
        auto wave = allocate_object<WaveMiniport>(adapter, capture);
        auto topo = allocate_object<TopologyMiniport>(capture);
        if (!wave || !topo) status = STATUS_INSUFFICIENT_RESOURCES;
        if (NT_SUCCESS(status)) status = install(device, irp, resources,
            capture ? L"TopologyCapture" : L"TopologyRender", CLSID_PortTopology, topo, &ports[i * 2]);
        if (NT_SUCCESS(status)) status = install(device, irp, resources,
            capture ? L"WaveCapture" : L"WaveRender", CLSID_PortWaveRT, wave, &ports[i * 2 + 1]);
        if (NT_SUCCESS(status)) {
            status = capture ? PcRegisterPhysicalConnection(device, ports[i * 2], 1, ports[i * 2 + 1], 0)
                             : PcRegisterPhysicalConnection(device, ports[i * 2 + 1], 1, ports[i * 2], 0);
        }
        if (wave) wave->Release();
        if (topo) topo->Release();
    }
    for (auto port : ports) if (port) port->Release();
    adapter->Release();
    // PortCls owns all successfully registered subdevices and tears them down
    // on failed start/removal; miniports/streams hold their adapter references.
    return status;
}
NTSTATUS AddDevice(PDRIVER_OBJECT driver, PDEVICE_OBJECT physical) {
    PAGED_CODE();
    return PcAddAdapterDevice(driver, physical, StartDevice, 4, 0);
}
#pragma code_seg()
} // namespace
} // namespace sonicanvas

extern "C" DRIVER_INITIALIZE DriverEntry;
extern "C" NTSTATUS DriverEntry(PDRIVER_OBJECT driver, PUNICODE_STRING registry) {
    sonicanvas::WaveDescription(false); // Finish descriptors before concurrent PnP starts.
    return PcInitializeAdapterDriver(driver, registry, sonicanvas::AddDevice);
}
