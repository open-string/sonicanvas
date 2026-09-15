// SPDX-License-Identifier: MIT
// Private Windows per-app policy ABI, isolated behind capability probing and
// compare-before-write. Interface layout reference: EarTrumpet (MIT), commit
// c37a4ae0024ee4a1adeb9f5eb62e61e951ee929d. No global default endpoint is changed.
#include "discovery.hpp"
#include "win_support.hpp"
#include <fstream>
#include <inspectable.h>
#include <mmdeviceapi.h>
#include <roapi.h>
#include <winstring.h>
namespace sonicanvas::win {
namespace {
struct Policy : IInspectable {
#define RESERVED(n) virtual HRESULT STDMETHODCALLTYPE Reserved##n() = 0;
    RESERVED(0)
    RESERVED(1) RESERVED(2) RESERVED(3) RESERVED(4) RESERVED(5) RESERVED(6) RESERVED(7) RESERVED(8)
        RESERVED(9) RESERVED(10) RESERVED(11) RESERVED(12) RESERVED(13) RESERVED(14) RESERVED(15) RESERVED(16)
            RESERVED(17) RESERVED(18)
#undef RESERVED
                virtual HRESULT STDMETHODCALLTYPE SetEndpoint(UINT32, EDataFlow, ERole, HSTRING) = 0;
    virtual HRESULT STDMETHODCALLTYPE GetEndpoint(UINT32, EDataFlow, ERole, HSTRING *) = 0;
    virtual HRESULT STDMETHODCALLTYPE ClearAll() = 0;
};
struct String {
    HSTRING value = nullptr;
    explicit String(const std::wstring &text) {
        check(WindowsCreateString(text.data(), static_cast<UINT32>(text.size()), &value),
              "create policy string");
    }
    String() = default;
    ~String() {
        WindowsDeleteString(value);
    }
    std::string text() const {
        UINT32 size = 0;
        const auto *data = WindowsGetStringRawBuffer(value, &size);
        return data ? utf8(std::wstring(data, size)) : std::string();
    }
};
ComPtr<Policy> policy() {
    String name(L"Windows.Media.Internal.AudioPolicyConfig");
    ComPtr<Policy> result;
    constexpr GUID current = {0xab3d4648, 0xe242, 0x459f, {0xb0, 0x2f, 0x54, 0x1c, 0x70, 0x30, 0x63, 0x24}};
    constexpr GUID previous = {0x2a59116d, 0x6c4f, 0x45e0, {0xa7, 0x4f, 0x70, 0x7e, 0x3f, 0xef, 0x92, 0x58}};
    auto status = RoGetActivationFactory(name.value, current, reinterpret_cast<void **>(result.put()));
    if (FAILED(status))
        status = RoGetActivationFactory(name.value, previous, reinterpret_cast<void **>(result.put()));
    check(status, "per-application audio routing is unavailable on this Windows build");
    return result;
}
Json read(Policy *policy, uint32_t pid) {
    Json endpoints = Json::array();
    for (int role = 0; role < 3; ++role) {
        String value;
        const auto status = policy->GetEndpoint(pid, eRender, static_cast<ERole>(role), &value.value);
        if (status != HRESULT_FROM_WIN32(ERROR_NOT_FOUND))
            check(status, "read previous app audio route");
        endpoints.push_back(value.text());
    }
    return endpoints;
}
} // namespace
Json app_route(const std::string &method, const Json &params) {
    Apartment apartment;
    auto api = policy();
    if (method == "app.route.supported")
        return {{"available", true}, {"api", "Windows private per-app policy; runtime probed"}};
    const auto &reference = params.at("identity");
    const uint32_t pid = resolve_process(reference);
    const auto identity = process_identity(pid);
    const auto current = read(api.get(), pid);
    if (method == "app.route.get")
        return {{"identity", identity}, {"endpoints", current}};
    if (method != "app.route.set")
        throw std::runtime_error("unknown app routing method");
    const auto &expected = params.at("expected");
    const auto &desired = params.at("endpoints");
    if (!expected.is_array() || !desired.is_array() || expected.size() != 3 || desired.size() != 3 ||
        current != expected)
        throw std::runtime_error("app route changed outside Sonicanvas; preserving the newer route");
    size_t changed = 0;
    try {
        for (; changed < 3; ++changed) {
            String value(wide(desired[changed].get<std::string>()));
            check(api->SetEndpoint(pid, eRender, static_cast<ERole>(changed), value.value),
                  "set app audio route");
        }
        if (read(api.get(), pid) != desired)
            throw std::runtime_error("Windows did not retain the requested application route");
    } catch (...) {
        for (size_t i = 0; i < changed; ++i) {
            try {
                if(read(api.get(),pid)[i]!=desired[i])continue;
                String value(wide(expected[i].get<std::string>()));
                api->SetEndpoint(pid, eRender, static_cast<ERole>(i), value.value);
            } catch(...) { /* The durable journal retains unresolved recovery. */ }
        }
        throw;
    }
    return {{"identity", identity}, {"endpoints", desired}};
}
int route_guardian(uint32_t parent, const std::wstring &path) {
    Handle process(OpenProcess(SYNCHRONIZE, FALSE, parent));
    if (WaitForSingleObject(process.get(), INFINITE) != WAIT_OBJECT_0)
        return 1;
    const std::filesystem::path journal_path(path);
    // A newly launched controller may already be recovering. Its exclusive
    // journal lock wins; this guardian then leaves recovery to that controller.
    HANDLE exclusive =
        CreateFileW((journal_path.parent_path() / L"app-route-journal.lock").c_str(),
                    GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (exclusive == INVALID_HANDLE_VALUE)
        return 0;
    Handle lock(exclusive);
    if (!std::filesystem::exists(journal_path) || std::filesystem::file_size(journal_path) > 4 * 1024 * 1024)
        return 0;
    std::ifstream file(journal_path);
    Json journal;
    file >> journal;
    file.close();
    if (journal.value("version", 0) != 1 || !journal.contains("leases") || !journal["leases"].is_array())
        return 1;
    Json remaining = Json::array();
    for (auto lease : journal["leases"])
        try {
            auto current = app_route("app.route.get", {{"identity", lease.at("identity")}});
            auto desired = current["endpoints"];
            for (size_t role = 0; role < 3; ++role)
                if (desired[role] == lease["ownedEndpoint"])
                    desired[role] = lease["previous"][role];
            if (desired != current["endpoints"])
                app_route("app.route.set", {{"identity", current["identity"]},
                                            {"expected", current["endpoints"]},
                                            {"endpoints", desired}});
        } catch (const std::exception &e) {
            lease["recoveryError"] = e.what();
            remaining.push_back(std::move(lease));
        }
    journal["leases"] = std::move(remaining);
    const auto temporary = std::filesystem::path(path + L".guardian");
    {
        std::ofstream output(temporary);
        output << journal.dump();
        output.flush();
        if (!output)
            return 1;
    }
    check_win(MoveFileExW(temporary.c_str(), journal_path.c_str(),
                          MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH),
              "save route recovery journal");
    return 0;
}
} // namespace sonicanvas::win
