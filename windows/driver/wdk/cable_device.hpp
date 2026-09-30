// SPDX-License-Identifier: MIT
#pragma once
#include <ntddk.h>
#include <sonicanvas/cable_transport.hpp>

namespace sonicanvas {
// This is a transport static library, NOT an installed WaveRT miniport yet.
// The future adapter owns one instance. All stream DPCs must be drained before
// Destroy; callers retain lifetime ownership across concurrent operations.
class CableDevice final {
public:
    _IRQL_requires_max_(PASSIVE_LEVEL)
    static NTSTATUS Create(_Outptr_ CableDevice** result);
    _IRQL_requires_max_(PASSIVE_LEVEL)
    static void Destroy(_In_opt_ CableDevice* device);

    _IRQL_requires_max_(DISPATCH_LEVEL)
    bool Write(uint64_t frame, const StereoFrame* input, size_t count);
    _IRQL_requires_max_(DISPATCH_LEVEL)
    CableReadResult Read(uint64_t frame, StereoFrame* output, size_t count);
    _IRQL_requires_max_(DISPATCH_LEVEL)
    void Reset();

private:
    CableDevice();
    ~CableDevice() = default;
    KSPIN_LOCK lock_;
    CableSlot slots_[cable_capacity_frames];
    CableTransport transport_;
};
} // namespace sonicanvas
