// SPDX-License-Identifier: MIT
#pragma once
#include <ntddk.h>
// Only placement construction is used. <new> brings throwing operators and
// the user-mode CRT into /kernel builds; neither belongs in this driver.
inline void* __cdecl operator new(size_t, void* memory) noexcept { return memory; }
inline void __cdecl operator delete(void*, void*) noexcept {}
