// SPDX-License-Identifier: MIT
// Explicit administrative device installation. The desktop app never invokes
// this helper automatically; list is read-only and needs no elevation.
#include <windows.h>
#include <setupapi.h>
#include <newdev.h>
#include <cfgmgr32.h>
#include <devguid.h>
#include <nlohmann/json.hpp>
#include <filesystem>
#include <iostream>
#include <vector>
#include <stdexcept>

namespace {
using Json=nlohmann::json;
constexpr wchar_t hardware_id[]=L"Root\\SonicanvasAudio";
std::string utf8(const std::wstring& value) {
    const int size=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.c_str(),-1,nullptr,0,nullptr,nullptr);
    if(!size)throw std::runtime_error("invalid UTF-16 device identity");
    std::string out(static_cast<size_t>(size),0);
    WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.c_str(),-1,out.data(),size,nullptr,nullptr);
    out.pop_back();return out;
}
void checked(BOOL ok,const char* operation) {
    if(!ok)throw std::runtime_error(std::string(operation)+" failed: Win32 "+std::to_string(GetLastError()));
}
struct Devices {
    HDEVINFO handle;
    explicit Devices(HDEVINFO value):handle(value) { checked(handle!=INVALID_HANDLE_VALUE,"open device set"); }
    ~Devices(){SetupDiDestroyDeviceInfoList(handle);}
    Devices(const Devices&)=delete;
    Devices& operator=(const Devices&)=delete;
};
std::wstring instance(HDEVINFO set,SP_DEVINFO_DATA& device) {
    wchar_t id[MAX_DEVICE_ID_LEN]{};
    checked(SetupDiGetDeviceInstanceIdW(set,&device,id,MAX_DEVICE_ID_LEN,nullptr),"read instance id");return id;
}
bool owned(HDEVINFO set,SP_DEVINFO_DATA& device) {
    DWORD size=0,type=0;
    SetupDiGetDeviceRegistryPropertyW(set,&device,SPDRP_HARDWAREID,&type,nullptr,0,&size);
    if(!size || size>65536)return false;
    std::vector<wchar_t> ids(size/sizeof(wchar_t)+2,0);
    if(!SetupDiGetDeviceRegistryPropertyW(set,&device,SPDRP_HARDWAREID,&type,reinterpret_cast<BYTE*>(ids.data()),size,nullptr) || type!=REG_MULTI_SZ)return false;
    for(const wchar_t* id=ids.data();*id;id+=wcslen(id)+1)if(_wcsicmp(id,hardware_id)==0)return true;
    return false;
}
Json list() {
    Devices devices(SetupDiGetClassDevsW(&GUID_DEVCLASS_MEDIA,nullptr,nullptr,0));
    Json result=Json::array();
    for(DWORD i=0;;++i) {
        SP_DEVINFO_DATA d{};d.cbSize=sizeof(d);
        if(!SetupDiEnumDeviceInfo(devices.handle,i,&d)) { if(GetLastError()==ERROR_NO_MORE_ITEMS)break;checked(FALSE,"enumerate devices"); }
        if(!owned(devices.handle,d))continue;
        ULONG status=0,problem=0;const auto code=CM_Get_DevNode_Status(&status,&problem,d.DevInst,0);
        result.push_back({{"instanceId",utf8(instance(devices.handle,d))},{"hardwareId","Root\\SonicanvasAudio"},
                          {"present",code==CR_SUCCESS},{"started",code==CR_SUCCESS && (status & DN_STARTED)!=0},{"problemCode",problem}});
    }
    return result;
}
void require_admin() {
    SID_IDENTIFIER_AUTHORITY authority=SECURITY_NT_AUTHORITY;PSID admin=nullptr;BOOL member=FALSE;
    checked(AllocateAndInitializeSid(&authority,2,SECURITY_BUILTIN_DOMAIN_RID,DOMAIN_ALIAS_RID_ADMINS,0,0,0,0,0,0,&admin),"check elevation");
    const BOOL result=CheckTokenMembership(nullptr,admin,&member);FreeSid(admin);checked(result,"check administrator token");
    if(!member)throw std::runtime_error("Run this command from an Administrator terminal. No system changes were made.");
}
void remove_device(HDEVINFO set,SP_DEVINFO_DATA& device) {
    SP_REMOVEDEVICE_PARAMS parameters{};
    parameters.ClassInstallHeader.cbSize=sizeof(SP_CLASSINSTALL_HEADER);
    parameters.ClassInstallHeader.InstallFunction=DIF_REMOVE;
    parameters.Scope=DI_REMOVEDEVICE_GLOBAL;
    checked(SetupDiSetClassInstallParamsW(set,&device,&parameters.ClassInstallHeader,sizeof(parameters)),"prepare device removal");
    checked(SetupDiCallClassInstaller(DIF_REMOVE,set,&device),"remove device");
}
Json install(const std::filesystem::path& path) {
    if(!path.is_absolute() || !std::filesystem::is_regular_file(path) || _wcsicmp(path.filename().c_str(),L"SonicanvasAudio.inf")!=0)
        throw std::runtime_error("--inf must be an absolute path to SonicanvasAudio.inf");
    require_admin();
    // Stage first: Windows validates the package/signature before creating a
    // device. No boot policy or certificate store is changed by this helper.
    wchar_t published[MAX_PATH]{};
    checked(SetupCopyOEMInfW(path.c_str(),nullptr,SPOST_PATH,0,published,MAX_PATH,nullptr,nullptr),"stage signed driver package");
    const bool create=list().empty();
    Devices devices(SetupDiCreateDeviceInfoList(&GUID_DEVCLASS_MEDIA,nullptr));
    SP_DEVINFO_DATA device{};device.cbSize=sizeof(device);
    bool registered=false;
    try {
        if(create) {
            checked(SetupDiCreateDeviceInfoW(devices.handle,L"MEDIA",&GUID_DEVCLASS_MEDIA,L"Sonicanvas Virtual Audio",nullptr,DICD_GENERATE_ID,&device),"create root device");
            // Include two trailing NULs for REG_MULTI_SZ.
            constexpr wchar_t ids[]=L"Root\\SonicanvasAudio\0";
            checked(SetupDiSetDeviceRegistryPropertyW(devices.handle,&device,SPDRP_HARDWAREID,reinterpret_cast<const BYTE*>(ids),sizeof(ids)),"set hardware identity");
            checked(SetupDiCallClassInstaller(DIF_REGISTERDEVICE,devices.handle,&device),"register root device");registered=true;
        }
        BOOL reboot=FALSE;
        checked(UpdateDriverForPlugAndPlayDevicesW(nullptr,hardware_id,path.c_str(),0,&reboot),"bind driver");
        return {{"installed",true},{"created",create},{"rebootRequired",reboot!=FALSE},{"publishedInf",utf8(published)},{"devices",list()}};
    } catch(...) {
        // Roll back only the device this invocation created. Never remove an
        // existing instance or its previously working driver on update failure.
        if(registered)try {remove_device(devices.handle,device);}catch(...) {}
        throw;
    }
}
Json remove(const std::wstring& id) {
    require_admin();
    Devices devices(SetupDiGetClassDevsW(&GUID_DEVCLASS_MEDIA,nullptr,nullptr,0));
    for(DWORD i=0;;++i) {
        SP_DEVINFO_DATA d{};d.cbSize=sizeof(d);
        if(!SetupDiEnumDeviceInfo(devices.handle,i,&d)) { if(GetLastError()==ERROR_NO_MORE_ITEMS)break;checked(FALSE,"enumerate devices"); }
        if(owned(devices.handle,d) && _wcsicmp(instance(devices.handle,d).c_str(),id.c_str())==0) {
            remove_device(devices.handle,d);return {{"removed",utf8(id)},{"driverStoreRetained",true}};
        }
    }
    throw std::runtime_error("No Sonicanvas device matches this exact instance id");
}
}
int wmain(int argc,wchar_t** argv) {
    try {
        if(argc==2 && std::wstring(argv[1])==L"--help") {
            std::cout<<"sc-driver-setup list\nsc-driver-setup install --inf <absolute SonicanvasAudio.inf>\nsc-driver-setup remove --instance <exact instance id>\n";return 0;
        }
        Json result;
        if(argc==2 && std::wstring(argv[1])==L"list")result=list();
        else if(argc==4 && std::wstring(argv[1])==L"install" && std::wstring(argv[2])==L"--inf")result=install(argv[3]);
        else if(argc==4 && std::wstring(argv[1])==L"remove" && std::wstring(argv[2])==L"--instance")result=remove(argv[3]);
        else throw std::runtime_error("Invalid command; use --help. No system changes were made.");
        std::cout<<result.dump()<<'\n';return 0;
    } catch(const std::exception& e) {std::cerr<<Json({{"error",e.what()}}).dump()<<'\n';return 1;}
}
