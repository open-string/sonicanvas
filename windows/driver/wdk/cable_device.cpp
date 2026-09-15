// SPDX-License-Identifier: MIT
#include "cable_device.hpp"
#include "kernel_placement.hpp"

namespace sonicanvas {
namespace { constexpr ULONG pool_tag = 'bCnS'; }

CableDevice::CableDevice() : transport_(slots_, cable_capacity_frames) {
    KeInitializeSpinLock(&lock_);
}

NTSTATUS CableDevice::Create(CableDevice** result) {
    PAGED_CODE();
    if (result == nullptr) return STATUS_INVALID_PARAMETER;
    *result = nullptr;
    void* allocation = ExAllocatePool2(POOL_FLAG_NON_PAGED, sizeof(CableDevice), pool_tag);
    if (allocation == nullptr) return STATUS_INSUFFICIENT_RESOURCES;
    *result = new (allocation) CableDevice();
    return STATUS_SUCCESS;
}

void CableDevice::Destroy(CableDevice* device) {
    PAGED_CODE();
    if (device == nullptr) return;
    device->~CableDevice();
    ExFreePoolWithTag(device, pool_tag);
}

bool CableDevice::Write(uint64_t frame, const StereoFrame* input, size_t count) {
    if (count > cable_max_packet_frames) return false;
    // Input/output buffers must be kernel-owned, nonpaged and valid at current
    // IRQL. This interface is not an IOCTL and does not accept user pointers.
    KIRQL previous;
    KeAcquireSpinLock(&lock_, &previous);
    const bool result = transport_.write(frame, input, count);
    KeReleaseSpinLock(&lock_, previous);
    return result;
}

CableReadResult CableDevice::Read(uint64_t frame, StereoFrame* output, size_t count) {
    if (count > cable_max_packet_frames) return {0, 0, false};
    KIRQL previous;
    KeAcquireSpinLock(&lock_, &previous);
    const auto result = transport_.read(frame, output, count);
    KeReleaseSpinLock(&lock_, previous);
    return result;
}

void CableDevice::Reset() {
    KIRQL previous;
    KeAcquireSpinLock(&lock_, &previous);
    transport_.reset();
    KeReleaseSpinLock(&lock_, previous);
}
} // namespace sonicanvas
