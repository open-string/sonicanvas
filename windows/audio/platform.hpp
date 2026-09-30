// SPDX-License-Identifier: MIT
#pragma once
#include <windows.h>
#include <nlohmann/json.hpp>
#include <cstring>

namespace sonicanvas::win {
inline nlohmann::json platform_info() {
    OSVERSIONINFOW version{};version.dwOSVersionInfoSize=sizeof(version);
    using GetVersion=LONG (WINAPI*)(OSVERSIONINFOW*);
    const auto address=GetProcAddress(GetModuleHandleW(L"ntdll.dll"),"RtlGetVersion");
    GetVersion get_version=nullptr;static_assert(sizeof(get_version)==sizeof(address));
    std::memcpy(&get_version,&address,sizeof(address));
    const bool known=get_version && get_version(&version)==0;
    return {{"platform","windows"},{"architecture","x64"},{"versionKnown",known},
            {"major",version.dwMajorVersion},{"minor",version.dwMinorVersion},{"build",version.dwBuildNumber},
            {"minimumBuild",19045},{"supportedBaseline",known && version.dwMajorVersion==10 && version.dwBuildNumber>=19045},
            {"processLoopbackRequiresProbe",true}};
}
}
