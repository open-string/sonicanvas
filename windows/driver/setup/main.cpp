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
#include <fstream>
#include <map>
#include <sonicanvas/multichannel_cable.hpp>
#include <stdexcept>
#include "broker.hpp"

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
std::wstring wide(const std::string& text) {
    const auto n=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,text.data(),static_cast<int>(text.size()),nullptr,0);
    if(!n)throw std::runtime_error("invalid UTF-8 device text");std::wstring result(static_cast<size_t>(n),L'\0');
    if(!MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,text.data(),static_cast<int>(text.size()),result.data(),n))throw std::runtime_error("invalid UTF-8 device text");return result;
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
struct Key {
    HKEY value=reinterpret_cast<HKEY>(INVALID_HANDLE_VALUE);
    Key(HDEVINFO set,SP_DEVINFO_DATA& device,REGSAM access) {value=SetupDiOpenDevRegKey(set,&device,DICS_FLAG_GLOBAL,0,DIREG_DEV,access);checked(value!=INVALID_HANDLE_VALUE,"open device configuration");}
    ~Key(){RegCloseKey(value);}
};
std::pair<std::wstring,DWORD> configuration(HDEVINFO set,SP_DEVINFO_DATA& device) {
    std::wstring name=L"Sonicanvas Virtual Audio";DWORD channels=2;
    try {Key key(set,device,KEY_READ);DWORD bytes=sizeof(channels);RegGetValueW(key.value,nullptr,L"SonicanvasChannels",RRF_RT_REG_DWORD,nullptr,&channels,&bytes);wchar_t text[129]{};bytes=sizeof(text);if(RegGetValueW(key.value,nullptr,L"SonicanvasName",RRF_RT_REG_SZ,nullptr,text,&bytes)==ERROR_SUCCESS)name=text;}catch(...){}
    return {name,channels};
}
void configure(HDEVINFO set,SP_DEVINFO_DATA& device,const std::wstring& name,DWORD channels) {
    if(name.empty() || name.size()>96 || name.find_first_of(L"\r\n")!=std::wstring::npos || !sonicanvas::valid_cable_channels(channels))throw std::runtime_error("name must be 1..96 characters; channels must be 1..64");
    Key key(set,device,KEY_SET_VALUE);
    auto write=[&](LPCWSTR field,DWORD type,const BYTE* data,DWORD bytes){const auto result=RegSetValueExW(key.value,field,0,type,data,bytes);if(result!=ERROR_SUCCESS) {SetLastError(static_cast<DWORD>(result));checked(FALSE,"write device configuration");}};
    write(L"SonicanvasChannels",REG_DWORD,reinterpret_cast<const BYTE*>(&channels),sizeof(channels));
    write(L"SonicanvasName",REG_SZ,reinterpret_cast<const BYTE*>(name.c_str()),static_cast<DWORD>((name.size()+1)*sizeof(wchar_t)));
    checked(SetupDiSetDeviceRegistryPropertyW(set,&device,SPDRP_FRIENDLYNAME,reinterpret_cast<const BYTE*>(name.c_str()),static_cast<DWORD>((name.size()+1)*sizeof(wchar_t))),"set device name");
}
void restart_device(HDEVINFO set,SP_DEVINFO_DATA& device) {
    SP_PROPCHANGE_PARAMS parameters{};parameters.ClassInstallHeader.cbSize=sizeof(SP_CLASSINSTALL_HEADER);parameters.ClassInstallHeader.InstallFunction=DIF_PROPERTYCHANGE;parameters.StateChange=DICS_PROPCHANGE;parameters.Scope=DICS_FLAG_GLOBAL;
    checked(SetupDiSetClassInstallParamsW(set,&device,&parameters.ClassInstallHeader,sizeof(parameters)),"prepare device restart");checked(SetupDiCallClassInstaller(DIF_PROPERTYCHANGE,set,&device),"restart device");
}
Json list() {
    Devices devices(SetupDiGetClassDevsW(&GUID_DEVCLASS_MEDIA,nullptr,nullptr,0));
    Json result=Json::array();
    for(DWORD i=0;;++i) {
        SP_DEVINFO_DATA d{};d.cbSize=sizeof(d);
        if(!SetupDiEnumDeviceInfo(devices.handle,i,&d)) { if(GetLastError()==ERROR_NO_MORE_ITEMS)break;checked(FALSE,"enumerate devices"); }
        if(!owned(devices.handle,d))continue;
        ULONG status=0,problem=0;const auto code=CM_Get_DevNode_Status(&status,&problem,d.DevInst,0);
        const auto config=configuration(devices.handle,d);
        result.push_back({{"name",utf8(config.first)},{"channels",config.second},{"instanceId",utf8(instance(devices.handle,d))},{"hardwareId","Root\\SonicanvasAudio"},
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
Json install(const std::filesystem::path& path,bool additional=false,const std::wstring& name=L"Sonicanvas Virtual Audio",DWORD channels=2) {
    if(!path.is_absolute() || !std::filesystem::is_regular_file(path) || _wcsicmp(path.filename().c_str(),L"SonicanvasAudio.inf")!=0)
        throw std::runtime_error("--inf must be an absolute path to SonicanvasAudio.inf");
    if(!sonicanvas::valid_cable_channels(channels) || name.empty() || name.size()>96)throw std::runtime_error("invalid card name or channel count");
    if(additional && list().size()>=16)throw std::runtime_error("at most 16 Sonicanvas cards are supported");
    require_admin();
    // Stage first: Windows validates the package/signature before creating a
    // device. No boot policy or certificate store is changed by this helper.
    wchar_t published[MAX_PATH]{};
    checked(SetupCopyOEMInfW(path.c_str(),nullptr,SPOST_PATH,0,published,MAX_PATH,nullptr,nullptr),"stage signed driver package");
    const bool create=additional || list().empty();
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
            configure(devices.handle,device,name,channels);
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
Json update(const std::wstring& id,const std::wstring& name,DWORD channels) {
    require_admin();Devices devices(SetupDiGetClassDevsW(&GUID_DEVCLASS_MEDIA,nullptr,nullptr,0));
    for(DWORD i=0;;++i) {
        SP_DEVINFO_DATA d{};d.cbSize=sizeof(d);if(!SetupDiEnumDeviceInfo(devices.handle,i,&d)){if(GetLastError()==ERROR_NO_MORE_ITEMS)break;checked(FALSE,"enumerate devices");}
        if(!owned(devices.handle,d) || _wcsicmp(instance(devices.handle,d).c_str(),id.c_str())!=0)continue;
        const auto previous=configuration(devices.handle,d);
        try {configure(devices.handle,d,name,channels);restart_device(devices.handle,d);}
        catch(const std::exception& failure) {try {configure(devices.handle,d,previous.first,previous.second);restart_device(devices.handle,d);}catch(const std::exception& rollback) {throw std::runtime_error(std::string(failure.what())+"; restoring previous card configuration also failed: "+rollback.what());}throw;}
        return {{"updated",utf8(id)},{"devices",list()}};
    }
    throw std::runtime_error("No Sonicanvas device matches this exact instance id");
}

}
int wmain(int argc,wchar_t** argv) {
    std::wstring result_token;int code=0;Json result;
    try {
        if(argc==2 && std::wstring(argv[1])==L"service-run")return sonicanvas::driver::service_run([](const Json& request)->Json {
            const auto action=request.at("action").get<std::string>();
            if(action=="list")return list();
            wchar_t self[32768]{};if(!GetModuleFileNameW(nullptr,self,32768))throw std::runtime_error("device manager path unavailable");
            const auto inf=std::filesystem::path(self).parent_path()/L"driver"/L"SonicanvasAudio.inf";
            if(action=="repair")return install(inf);
            if(action=="create")return install(inf,true,wide(request.at("name")),request.at("channels").get<DWORD>());
            if(action=="configure")return update(wide(request.at("instance")),wide(request.at("name")),request.at("channels").get<DWORD>());
            if(action=="remove")return remove(wide(request.at("instance")));
            throw std::runtime_error("invalid device manager action");
        });
        if(argc==2 && std::wstring(argv[1])==L"--help") {std::cout<<"sc-driver-setup list\nsc-driver-setup install --inf <absolute SonicanvasAudio.inf>\nsc-driver-setup create --inf <INF> --name <name> --channels <2|4|8|16|32|64>\nsc-driver-setup configure --instance <exact id> --name <name> --channels <count>\nsc-driver-setup remove --instance <exact instance id>\n";return 0;}
        if(argc<2)throw std::runtime_error("command required");const std::wstring command=argv[1];std::map<std::wstring,std::wstring> options;
        for(int i=2;i<argc;i+=2){if(i+1>=argc || !options.emplace(argv[i],argv[i+1]).second)throw std::runtime_error("invalid or duplicate option");}
        if(options.contains(L"--result-token")){result_token=options.at(L"--result-token");options.erase(L"--result-token");if(result_token.size()!=32 || result_token.find_first_not_of(L"0123456789abcdef")!=std::wstring::npos)throw std::runtime_error("invalid result token");}
        auto channels=[&]{const auto& text=options.at(L"--channels");if(text.empty() || text.find_first_not_of(L"0123456789")!=std::wstring::npos)throw std::runtime_error("invalid channel count");return static_cast<DWORD>(std::stoul(text));};
        if(command==L"service-status" && options.empty())result=sonicanvas::driver::service_status();
        else if(command==L"service-install" && options.empty()){require_admin();result=sonicanvas::driver::service_install();}
        else if(command==L"service-remove" && options.empty()){require_admin();result=sonicanvas::driver::service_remove();}
        else if(command==L"broker" && options.empty()){std::string input;std::getline(std::cin,input);if(input.size()>4096)throw std::runtime_error("device manager request too large");result=sonicanvas::driver::broker_request(Json::parse(input));}
        else if(command==L"list" && options.empty())result=list();
        else if(command==L"install" && options.size()==1 && options.contains(L"--inf"))result=install(options.at(L"--inf"));
        else if(command==L"create" && options.size()==3 && options.contains(L"--inf") && options.contains(L"--name") && options.contains(L"--channels"))result=install(options.at(L"--inf"),true,options.at(L"--name"),channels());
        else if(command==L"configure" && options.size()==3 && options.contains(L"--instance") && options.contains(L"--name") && options.contains(L"--channels"))result=update(options.at(L"--instance"),options.at(L"--name"),channels());
        else if(command==L"remove" && options.size()==1 && options.contains(L"--instance"))result=remove(options.at(L"--instance"));
        else throw std::runtime_error("Invalid command; use --help. No system changes were made.");
    }catch(const std::exception& e){result={{"error",e.what()}};code=1;}
    if(!result_token.empty() && result_token.size()==32 && result_token.find_first_not_of(L"0123456789abcdef")==std::wstring::npos) {
        wchar_t temp[MAX_PATH]{};if(GetTempPathW(MAX_PATH,temp)){const auto path=std::filesystem::path(temp)/(L"sonicanvas-driver-"+result_token+L".json");HANDLE file=CreateFileW(path.c_str(),GENERIC_WRITE,0,nullptr,CREATE_NEW,FILE_ATTRIBUTE_TEMPORARY,nullptr);if(file!=INVALID_HANDLE_VALUE){const auto data=result.dump();DWORD written=0;WriteFile(file,data.data(),static_cast<DWORD>(data.size()),&written,nullptr);CloseHandle(file);}}
    }
    (code ? std::cerr : std::cout)<<result.dump()<<'\n';return code;
}
