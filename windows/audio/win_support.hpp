// SPDX-License-Identifier: MIT
#pragma once
#include <windows.h>
#include <objbase.h>
#include <avrt.h>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <utility>

namespace sonicanvas::win {
class HResultError final : public std::runtime_error {
public:
    HResultError(HRESULT value,const std::string& message):std::runtime_error(message),status(value) {}
    HRESULT status;
};
inline void check(HRESULT status, const char* operation) {
    if (FAILED(status)) {
        std::ostringstream message;
        message << operation << " failed (HRESULT 0x" << std::hex << std::uppercase
                << static_cast<unsigned long>(status) << ')';
        throw HResultError(status,message.str());
    }
}
inline void check_win(BOOL result, const char* operation) {
    if (!result) check(HRESULT_FROM_WIN32(GetLastError()), operation);
}

template <class T> class ComPtr final {
public:
    ComPtr() = default;
    ~ComPtr() { if (value_) value_->Release(); }
    ComPtr(const ComPtr&) = delete;
    ComPtr& operator=(const ComPtr&) = delete;
    ComPtr(ComPtr&& other) noexcept : value_(std::exchange(other.value_, nullptr)) {}
    ComPtr& operator=(ComPtr&& other) noexcept {
        if (this != &other) { if (value_) value_->Release(); value_ = std::exchange(other.value_, nullptr); }
        return *this;
    }
    T* get() const noexcept { return value_; }
    T* operator->() const noexcept { return value_; }
    T** put() { if (value_) value_->Release(); value_ = nullptr; return &value_; }
    void attach(T* value) { if (value_) value_->Release(); value_ = value; }
private:
    T* value_ = nullptr;
};

class Handle final {
public:
    explicit Handle(HANDLE value) : value_(value) {
        if (value == nullptr || value == INVALID_HANDLE_VALUE) check_win(FALSE, "create handle");
    }
    ~Handle() { CloseHandle(value_); }
    Handle(const Handle&) = delete;
    Handle& operator=(const Handle&) = delete;
    HANDLE get() const noexcept { return value_; }
private:
    HANDLE value_;
};

class Apartment final {
public:
    Apartment() { check(CoInitializeEx(nullptr, COINIT_MULTITHREADED), "CoInitializeEx"); }
    ~Apartment() { CoUninitialize(); }
    Apartment(const Apartment&) = delete;
    Apartment& operator=(const Apartment&) = delete;
};

class AudioPriority final {
public:
    AudioPriority() { DWORD index = 0; task_ = AvSetMmThreadCharacteristicsW(L"Audio", &index); }
    ~AudioPriority() { if (task_) AvRevertMmThreadCharacteristics(task_); }
    AudioPriority(const AudioPriority&) = delete;
    AudioPriority& operator=(const AudioPriority&) = delete;
private:
    HANDLE task_ = nullptr;
};
} // namespace sonicanvas::win
