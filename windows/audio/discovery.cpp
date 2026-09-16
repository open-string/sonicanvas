// SPDX-License-Identifier: MIT
#include "discovery.hpp"
#include <sonicanvas/virtual_cables.hpp>
#include "win_support.hpp"
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <audiopolicy.h>
#include <endpointvolume.h>
#include <functiondiscoverykeys_devpkey.h>
#include <tlhelp32.h>
#include <cfgmgr32.h>
#include <filesystem>
#include <set>

namespace sonicanvas::win {
bool default_selection_available() noexcept;
Json endpoint_control(IMMDevice*);
std::wstring wide(const std::string& value) {
    if(value.empty())return {};
    const int count=MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,value.data(),static_cast<int>(value.size()),nullptr,0);
    check_win(count!=0,"decode UTF-8");std::wstring out(static_cast<size_t>(count),0);
    check_win(MultiByteToWideChar(CP_UTF8,MB_ERR_INVALID_CHARS,value.data(),static_cast<int>(value.size()),out.data(),count)!=0,"decode UTF-8");return out;
}
std::string utf8(const std::wstring& value) {
    if(value.empty())return {};
    const int count=WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.data(),static_cast<int>(value.size()),nullptr,0,nullptr,nullptr);
    check_win(count!=0,"encode UTF-8");std::string out(static_cast<size_t>(count),0);
    check_win(WideCharToMultiByte(CP_UTF8,WC_ERR_INVALID_CHARS,value.data(),static_cast<int>(value.size()),out.data(),count,nullptr,nullptr)!=0,"encode UTF-8");return out;
}
namespace {
ComPtr<IMMDeviceEnumerator> enumerator() {
    ComPtr<IMMDeviceEnumerator> result;
    check(CoCreateInstance(__uuidof(MMDeviceEnumerator),nullptr,CLSCTX_ALL,__uuidof(IMMDeviceEnumerator),reinterpret_cast<void**>(result.put())),"enumerate audio devices");return result;
}
std::string device_id(IMMDevice* device) {
    LPWSTR id=nullptr;check(device->GetId(&id),"read device identity");const std::wstring copy(id);CoTaskMemFree(id);return utf8(copy);
}
struct CableIdentity {std::string instance,provider;};
CableIdentity cable_instance(IPropertyStore* props) {
    PROPVARIANT value{};std::wstring id;
    if(SUCCEEDED(props->GetValue(PKEY_Device_InstanceId,&value)) && value.vt==VT_LPWSTR && value.pwszVal)id=value.pwszVal;
    PropVariantClear(&value);if(id.empty())return {};
    DEVINST node=0;if(CM_Locate_DevNodeW(&node,id.data(),CM_LOCATE_DEVNODE_NORMAL)!=CR_SUCCESS)return {};
    for(unsigned depth=0;depth<16;++depth) {
        wchar_t service[256]{},manufacturer[256]{},hardware[2048]{};ULONG bytes=sizeof(service),type=0;
        if(CM_Get_DevNode_Registry_PropertyW(node,CM_DRP_SERVICE,&type,service,&bytes,0)==CR_SUCCESS && type==REG_SZ && bytes<sizeof(service)) {
            bytes=sizeof(manufacturer);
            if(CM_Get_DevNode_Registry_PropertyW(node,CM_DRP_MFG,&type,manufacturer,&bytes,0)!=CR_SUCCESS || type!=REG_SZ || bytes>=sizeof(manufacturer))manufacturer[0]=0;
            bytes=sizeof(hardware);
            if(CM_Get_DevNode_Registry_PropertyW(node,CM_DRP_HARDWAREID,&type,hardware,&bytes,0)==CR_SUCCESS && type==REG_MULTI_SZ && bytes<=sizeof(hardware)-sizeof(wchar_t)) {
                for(const wchar_t* entry=hardware;*entry;entry+=wcslen(entry)+1) {
                    auto provider=cable_provider(utf8(service),utf8(entry),utf8(manufacturer));
                    if(!provider.empty()) {wchar_t instance[MAX_DEVICE_ID_LEN]{};
                        if(CM_Get_Device_IDW(node,instance,MAX_DEVICE_ID_LEN,0)==CR_SUCCESS)return {utf8(instance),provider};}
                }
            }
        }
        DEVINST parent=0;if(CM_Get_Parent(&parent,node,0)!=CR_SUCCESS || parent==node)break;node=parent;
    }
    return {};
}
std::string card_name(const std::string& id) {
    auto text=wide(id);DEVINST node=0;wchar_t name[256]{};ULONG bytes=sizeof(name),type=0;
    if(CM_Locate_DevNodeW(&node,text.data(),CM_LOCATE_DEVNODE_NORMAL)==CR_SUCCESS && CM_Get_DevNode_Registry_PropertyW(node,CM_DRP_FRIENDLYNAME,&type,name,&bytes,0)==CR_SUCCESS && type==REG_SZ)return utf8(name);
    return "Virtual Audio Cable";
}

}
Json physical_devices() {
    Apartment apartment;auto enumerator=win::enumerator();
    const bool can_default=default_selection_available();
    Json result={{"inputs",Json::array()},{"outputs",Json::array()},{"cards",Json::array()},{"errors",Json::array()}};
    for(auto flow:{eCapture,eRender}) {
        ComPtr<IMMDevice> default_device;std::string default_id;std::set<std::string> default_roles;
        for(auto role:{eConsole,eMultimedia,eCommunications}) {ComPtr<IMMDevice> d;if(SUCCEEDED(enumerator->GetDefaultAudioEndpoint(flow,role,d.put())))default_roles.insert(device_id(d.get()));}
        if(SUCCEEDED(enumerator->GetDefaultAudioEndpoint(flow,eConsole,default_device.put())))default_id=device_id(default_device.get());
        ComPtr<IMMDeviceCollection> devices;check(enumerator->EnumAudioEndpoints(flow,DEVICE_STATE_ACTIVE,devices.put()),"enumerate active endpoints");
        UINT count=0;check(devices->GetCount(&count),"count audio endpoints");
        for(UINT i=0;i<count;++i)try {
            ComPtr<IMMDevice> device;check(devices->Item(i,device.put()),"get audio endpoint");
            const std::string id=device_id(device.get());std::string name=id;CableIdentity cable;bool secondary=false;
            ComPtr<IPropertyStore> props;
            if(SUCCEEDED(device->OpenPropertyStore(STGM_READ,props.put()))) {
                PROPVARIANT v{};if(SUCCEEDED(props->GetValue(PKEY_Device_FriendlyName,&v)) && v.vt==VT_LPWSTR && v.pwszVal)name=utf8(v.pwszVal);PropVariantClear(&v);
                cable=cable_instance(props.get());
                if(SUCCEEDED(props->GetValue(PKEY_Device_DeviceDesc,&v)) && v.vt==VT_LPWSTR && v.pwszVal) {secondary=utf8(v.pwszVal).find("16 Ch")!=std::string::npos;}
                PropVariantClear(&v);
            }
            ComPtr<IAudioClient> client;check(device->Activate(__uuidof(IAudioClient),CLSCTX_ALL,nullptr,reinterpret_cast<void**>(client.put())),"inspect endpoint format");
            WAVEFORMATEX* format=nullptr;check(client->GetMixFormat(&format),"read endpoint mix format");
            const auto channels=format->nChannels;const auto rate=format->nSamplesPerSec;CoTaskMemFree(format);
            auto control=endpoint_control(device.get());
            result[flow==eCapture ? "inputs" : "outputs"].push_back({{"id",id},{"hwId",id},{"endpointId",id},{"uid",id},{"platform","windows"},{"name",name},{"channels",channels},{"rate",rate},{"default",id==default_id},{"defaultForAnyRole",default_roles.contains(id)},{"virtual",!cable.instance.empty()},{"cardUid",cable.instance},{"provider",cable.provider},{"cardName",cable.instance.empty() ? name : card_name(cable.instance)},{"secondaryCableEndpoint",secondary},{"canSetDefault",can_default},
                {flow==eCapture ? "inVolume" : "outVolume",control["volume"]},{flow==eCapture ? "inputMuted" : "outMuted",control["mute"]},{"canControl",control["canControl"]}});
        } catch(const std::exception& e) { result["errors"].push_back(e.what()); }
    }
    result["cards"]=pair_virtual_cables(result);
    return result;
}
Json process_identity(uint32_t pid) {
    Handle process(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION,FALSE,pid));
    std::wstring path(32768,0);DWORD count=static_cast<DWORD>(path.size());
    check_win(QueryFullProcessImageNameW(process.get(),0,path.data(),&count),"read process executable");path.resize(count);
    FILETIME created{},exited{},kernel{},user{};check_win(GetProcessTimes(process.get(),&created,&exited,&kernel,&user),"read process creation time");
    const uint64_t stamp=(uint64_t(created.dwHighDateTime)<<32)|created.dwLowDateTime;
    return {{"pid",pid},{"executablePath",utf8(path)},{"processCreatedAt",std::to_string(stamp)},{"name",utf8(std::filesystem::path(path).stem().wstring())},{"platform","windows"}};
}
Json audio_processes() {
    Apartment apartment;auto enumerator=win::enumerator();
    std::map<DWORD,Json> activity;
    ComPtr<IMMDeviceCollection> devices;check(enumerator->EnumAudioEndpoints(eAll,DEVICE_STATE_ACTIVE,devices.put()),"enumerate audio sessions");
    UINT count=0;check(devices->GetCount(&count),"count session endpoints");
    for(UINT i=0;i<count;++i) {
        ComPtr<IMMDevice> device;if(FAILED(devices->Item(i,device.put())))continue;
        ComPtr<IMMEndpoint> endpoint;EDataFlow flow=eRender;
        if(FAILED(device->QueryInterface(__uuidof(IMMEndpoint),reinterpret_cast<void**>(endpoint.put()))) || FAILED(endpoint->GetDataFlow(&flow)))continue;
        const auto id=device_id(device.get());unsigned channels=2;std::string name=id;
        ComPtr<IPropertyStore> props;
        if(SUCCEEDED(device->OpenPropertyStore(STGM_READ,props.put()))) {
            PROPVARIANT v{};if(SUCCEEDED(props->GetValue(PKEY_Device_FriendlyName,&v)) && v.vt==VT_LPWSTR && v.pwszVal)name=utf8(v.pwszVal);PropVariantClear(&v);
        }
        ComPtr<IAudioClient> formatClient;
        if(SUCCEEDED(device->Activate(__uuidof(IAudioClient),CLSCTX_ALL,nullptr,reinterpret_cast<void**>(formatClient.put())))) {
            WAVEFORMATEX* format=nullptr;if(SUCCEEDED(formatClient->GetMixFormat(&format))) {channels=format->nChannels;CoTaskMemFree(format);}
        }
        ComPtr<IAudioSessionManager2> manager;
        if(FAILED(device->Activate(__uuidof(IAudioSessionManager2),CLSCTX_ALL,nullptr,reinterpret_cast<void**>(manager.put()))))continue;
        ComPtr<IAudioSessionEnumerator> sessions;if(FAILED(manager->GetSessionEnumerator(sessions.put())))continue;
        int total=0;if(FAILED(sessions->GetCount(&total)))continue;
        for(int j=0;j<total;++j) {
            ComPtr<IAudioSessionControl> session;ComPtr<IAudioSessionControl2> detail;DWORD pid=0;AudioSessionState state=AudioSessionStateExpired;
            if(FAILED(sessions->GetSession(j,session.put())) || FAILED(session->QueryInterface(__uuidof(IAudioSessionControl2),reinterpret_cast<void**>(detail.put()))))continue;
            if(FAILED(detail->GetProcessId(&pid)) || pid==0 || pid==GetCurrentProcessId())continue;
            if(FAILED(session->GetState(&state)) || state==AudioSessionStateExpired)continue;
            if(!activity.contains(pid))activity[pid]=Json::array();
            if(state!=AudioSessionStateActive)continue;
            activity[pid].push_back({{"input",flow==eCapture},{"id",id},{"name",name},{"channels",channels}});
        }
    }
    // Only climb same-executable parents with an older creation identity.
    std::unordered_map<DWORD,DWORD> parents;
    Handle snapshot(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS,0));PROCESSENTRY32W entry{};entry.dwSize=sizeof(entry);
    if(Process32FirstW(snapshot.get(),&entry))do {parents[entry.th32ProcessID]=entry.th32ParentProcessID;}while(Process32NextW(snapshot.get(),&entry));
    std::map<DWORD,Json> roots;
    for(const auto& [pid,paths]:activity)try {
        auto identity=process_identity(pid);DWORD root=pid;
        for(size_t depth=0;depth<32 && parents.contains(root);++depth) {
            const DWORD parent=parents[root];if(parent==0 || parent==root)break;
            Json candidate;try {candidate=process_identity(parent);}catch(...) {break;}
            if(_wcsicmp(wide(identity["executablePath"]).c_str(),wide(candidate["executablePath"]).c_str())!=0 ||
                std::stoull(candidate["processCreatedAt"].get<std::string>())>=std::stoull(identity["processCreatedAt"].get<std::string>()))break;
            identity=std::move(candidate);root=parent;
        }
        if(!roots.contains(root)) {
            identity["running"]=true;identity["channels"]=2;
            for(const auto* key:{"active","audioActive","playing","recording"})identity[key]=false;
            for(const auto* key:{"sessionPids","inputDevices","outputDevices","inputDeviceInfo","outputDeviceInfo"})identity[key]=Json::array();
            roots[root]=std::move(identity);
        }
        auto& app=roots[root];app["sessionPids"].push_back(pid);
        for(const auto& path:paths) {
            const bool input=path["input"];auto& ids=app[input ? "inputDevices" : "outputDevices"];
            if(std::find(ids.begin(),ids.end(),path["id"])==ids.end()) {ids.push_back(path["id"]);app[input ? "inputDeviceInfo" : "outputDeviceInfo"].push_back(path);}
            app[input ? "recording" : "playing"]=true;app["active"]=true;app["audioActive"]=true;
        }
    }catch(...) { /* Exited or inaccessible identities cannot be captured. */ }
    Json result=Json::array();for(auto& [pid,identity]:roots) {static_cast<void>(pid);result.push_back(std::move(identity));}return result;
}
uint32_t resolve_process(const Json& ref) {
    if(ref.contains("pid") && ref.contains("processCreatedAt") && ref.contains("executablePath")) {
        const auto pid=ref.at("pid").get<uint32_t>();
        try {
            const auto current=process_identity(pid);
            if(current["processCreatedAt"]==ref["processCreatedAt"] && _wcsicmp(wide(current["executablePath"]).c_str(),wide(ref["executablePath"]).c_str())==0)return pid;
        } catch(...) { /* Resolve a restarted application by full path below. */ }
    }
    std::vector<uint32_t> candidates;
    for(const auto& app:audio_processes()) {
        const bool match=ref.contains("executablePath") ? _wcsicmp(wide(ref["executablePath"]).c_str(),wide(app["executablePath"]).c_str())==0 : app["name"]==ref.value("name",std::string());
        if(match)candidates.push_back(app["pid"].get<uint32_t>());
    }
    if(candidates.size()!=1)throw std::runtime_error(candidates.empty() ? "application has no accessible audio session; start playback and retry" : "application identity is ambiguous; select a specific process");
    return candidates[0];
}
} // namespace sonicanvas::win
