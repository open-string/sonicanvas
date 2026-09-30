// SPDX-License-Identifier: MIT
// Local, bounded device-management RPC. No caller-provided paths, binaries,
// registry names, shell commands, credentials, or driver packages are accepted.
#include "broker.hpp"
#include <sonicanvas/device_request.hpp>
#include <windows.h>
#include <sddl.h>
#include <aclapi.h>
#include <shlobj.h>
#include <filesystem>
#include <vector>
#include <memory>
#include <stdexcept>

namespace sonicanvas::driver {
namespace {
constexpr wchar_t service_name[]=L"SonicanvasDeviceManager";
constexpr wchar_t pipe_name[]=L"\\\\.\\pipe\\Sonicanvas.DeviceManager.v1";
constexpr DWORD request_limit=4096,response_limit=65536;
void check(BOOL ok,const char* what) {if(!ok)throw std::runtime_error(std::string(what)+": Win32 "+std::to_string(GetLastError()));}
struct Handle {HANDLE h;explicit Handle(HANDLE value):h(value){check(h && h!=INVALID_HANDLE_VALUE,"open handle");}~Handle(){CloseHandle(h);}Handle(const Handle&)=delete;};
struct Service {SC_HANDLE h;explicit Service(SC_HANDLE value):h(value){check(h!=nullptr,"open service");}~Service(){CloseServiceHandle(h);}Service(const Service&)=delete;};
struct Local {void* p=nullptr;~Local(){if(p)LocalFree(p);}};
std::filesystem::path executable() {std::vector<wchar_t> path(32768);const auto n=GetModuleFileNameW(nullptr,path.data(),static_cast<DWORD>(path.size()));check(n && n<path.size(),"read executable path");return std::wstring(path.data(),n);}
std::filesystem::path installation() {PWSTR path=nullptr;check(SUCCEEDED(SHGetKnownFolderPath(FOLDERID_ProgramFiles,0,nullptr,&path)),"read Program Files");std::filesystem::path result=std::filesystem::path(path)/L"Sonicanvas"/L"DeviceManager";CoTaskMemFree(path);return result;}
// An administrator may register only the protected installed binary. Reject
// writable ACLs/reparse points instead of repairing an attacker-owned folder.
void protected_path(const std::filesystem::path& path) {
    const DWORD attributes=GetFileAttributesW(path.c_str());check(attributes!=INVALID_FILE_ATTRIBUTES,"read manager path");
    if(attributes&FILE_ATTRIBUTE_REPARSE_POINT)throw std::runtime_error("device manager path cannot be a link");
    PACL acl=nullptr;PSID owner=nullptr;Local descriptor;
    const DWORD error=GetNamedSecurityInfoW(path.c_str(),SE_FILE_OBJECT,OWNER_SECURITY_INFORMATION|DACL_SECURITY_INFORMATION,&owner,nullptr,&acl,nullptr,reinterpret_cast<PSECURITY_DESCRIPTOR*>(&descriptor.p));
    if(error!=ERROR_SUCCESS || !acl || !owner)throw std::runtime_error("device manager security descriptor is unavailable");
    auto trusted=[](PSID sid){return IsWellKnownSid(sid,WinLocalSystemSid) || IsWellKnownSid(sid,WinBuiltinAdministratorsSid);};
    if(!trusted(owner))throw std::runtime_error("device manager path must be owned by Administrators or SYSTEM");
    for(DWORD i=0;i<acl->AceCount;++i) {
        void* entry=nullptr;check(GetAce(acl,i,&entry),"read manager ACL");
        const auto* header=static_cast<ACE_HEADER*>(entry);
        if(header->AceType==ACCESS_ALLOWED_ACE_TYPE) {
            const auto* ace=static_cast<ACCESS_ALLOWED_ACE*>(entry);
            constexpr DWORD writes=FILE_WRITE_DATA|FILE_APPEND_DATA|FILE_WRITE_EA|FILE_WRITE_ATTRIBUTES|FILE_DELETE_CHILD|DELETE|WRITE_DAC|WRITE_OWNER|GENERIC_WRITE|GENERIC_ALL;
            if((ace->Mask&writes) && !trusted(const_cast<DWORD*>(&ace->SidStart)))throw std::runtime_error("device manager path is writable by an untrusted principal");
        } else if(header->AceType!=ACCESS_DENIED_ACE_TYPE)throw std::runtime_error("unsupported device manager ACL");
    }
}
void validate_installation() {
    const auto root=installation();
    if(_wcsicmp(executable().c_str(),(root/L"sc-driver-setup.exe").c_str())!=0)throw std::runtime_error("install the device manager under Program Files\\Sonicanvas\\DeviceManager first");
    protected_path(root.parent_path());protected_path(root);protected_path(executable());
    protected_path(root/L"driver");
    for(const auto* name:{L"SonicanvasAudio.inf",L"SonicanvasAudio.cat",L"SonicanvasAudio.sys"})protected_path(root/L"driver"/name);
}
SERVICE_STATUS_HANDLE status_handle=nullptr;
SERVICE_STATUS status{};
HANDLE stopping=nullptr;
Operation handler;
void report(DWORD state,DWORD error=NO_ERROR) {
    status.dwServiceType=SERVICE_WIN32_OWN_PROCESS;status.dwCurrentState=state;status.dwWin32ExitCode=error;
    status.dwControlsAccepted=state==SERVICE_RUNNING ? SERVICE_ACCEPT_STOP|SERVICE_ACCEPT_SHUTDOWN : 0;
    status.dwWaitHint=state==SERVICE_STOP_PENDING ? 30000 : 0;
    SetServiceStatus(status_handle,&status);
}
void WINAPI control(DWORD command) {if(command==SERVICE_CONTROL_STOP || command==SERVICE_CONTROL_SHUTDOWN)SetEvent(stopping);}
DWORD wait_io(HANDLE file,OVERLAPPED& io,HANDLE stop,DWORD timeout) {
    HANDLE events[]={io.hEvent,stop};const auto wait=WaitForMultipleObjects(stop ? 2u : 1u,events,FALSE,timeout);
    if(wait!=WAIT_OBJECT_0) {CancelIoEx(file,&io);WaitForSingleObject(io.hEvent,INFINITE);throw std::runtime_error("device manager request timed out or service stopped");}
    DWORD bytes=0;check(GetOverlappedResult(file,&io,&bytes,FALSE),"device manager I/O");return bytes;
}
void transfer(HANDLE file,void* data,DWORD length,bool write,HANDLE stop,DWORD timeout) {
    const auto deadline=GetTickCount64()+timeout;DWORD done=0;
    while(done<length) {
        Handle event(CreateEventW(nullptr,TRUE,FALSE,nullptr));OVERLAPPED io{};io.hEvent=event.h;
        DWORD bytes=0;const BOOL ok=write ? WriteFile(file,static_cast<char*>(data)+done,length-done,&bytes,&io) : ReadFile(file,static_cast<char*>(data)+done,length-done,&bytes,&io);
        if(!ok) {check(GetLastError()==ERROR_IO_PENDING,"device manager pipe");const auto now=GetTickCount64();bytes=wait_io(file,io,stop,now<deadline ? static_cast<DWORD>(deadline-now) : 0);}
        if(!bytes)throw std::runtime_error("device manager pipe closed");done+=bytes;
    }
}
Json receive(HANDLE pipe,HANDLE stop,DWORD limit,DWORD timeout) {DWORD length=0;transfer(pipe,&length,sizeof(length),false,stop,timeout);if(!length || length>limit)throw std::runtime_error("device manager message exceeds limit");std::string data(length,'\0');transfer(pipe,data.data(),length,false,stop,timeout);return Json::parse(data);}
void send(HANDLE pipe,const Json& value,HANDLE stop,DWORD limit,DWORD timeout) {std::string data=value.dump();if(data.size()>limit)throw std::runtime_error("device manager response exceeds limit");DWORD length=static_cast<DWORD>(data.size());transfer(pipe,&length,sizeof(length),true,stop,timeout);transfer(pipe,data.data(),length,true,stop,timeout);}
void WINAPI service_main(DWORD,wchar_t**) {
    status_handle=RegisterServiceCtrlHandlerW(service_name,control);if(!status_handle)return;
    try {
        Handle stop(CreateEventW(nullptr,TRUE,FALSE,nullptr));stopping=stop.h;
        report(SERVICE_START_PENDING);validate_installation();
        Local sd;check(ConvertStringSecurityDescriptorToSecurityDescriptorW(L"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x00120183;;;IU)",SDDL_REVISION_1,reinterpret_cast<PSECURITY_DESCRIPTOR*>(&sd.p),nullptr),"create local pipe ACL");
        SECURITY_ATTRIBUTES security{sizeof(security),sd.p,FALSE};
        // Hold the first pipe instance for the entire service lifetime.
        Handle pipe(CreateNamedPipeW(pipe_name,PIPE_ACCESS_DUPLEX|FILE_FLAG_OVERLAPPED|FILE_FLAG_FIRST_PIPE_INSTANCE,PIPE_TYPE_BYTE|PIPE_READMODE_BYTE|PIPE_WAIT|PIPE_REJECT_REMOTE_CLIENTS,1,response_limit,request_limit,0,&security));
        report(SERVICE_RUNNING);
        while(WaitForSingleObject(stop.h,0)!=WAIT_OBJECT_0) {
            try {
                Handle event(CreateEventW(nullptr,TRUE,FALSE,nullptr));OVERLAPPED io{};io.hEvent=event.h;
                if(!ConnectNamedPipe(pipe.h,&io)) {const auto code=GetLastError();if(code==ERROR_IO_PENDING)wait_io(pipe.h,io,stop.h,INFINITE);else check(code==ERROR_PIPE_CONNECTED,"connect device manager");}
                auto request=receive(pipe.h,stop.h,request_limit,5000);
                Json response;
                try {validate_request(request);response={{"ok",true},{"result",handler(request)}};}
                catch(const std::exception& e){response={{"ok",false},{"error",e.what()}};}
                send(pipe.h,response,stop.h,response_limit,5000);
                char acknowledged=0;transfer(pipe.h,&acknowledged,1,false,stop.h,5000);
            } catch(...) { /* A disconnected or malformed client cannot stop the service. */ }
            DisconnectNamedPipe(pipe.h);
        }
        report(SERVICE_STOP_PENDING);stopping=nullptr;report(SERVICE_STOPPED);
    } catch(...) {stopping=nullptr;report(SERVICE_STOPPED,ERROR_SERVICE_SPECIFIC_ERROR);}
}
SERVICE_STATUS_PROCESS query(SC_HANDLE service) {SERVICE_STATUS_PROCESS info{};DWORD bytes=0;check(QueryServiceStatusEx(service,SC_STATUS_PROCESS_INFO,reinterpret_cast<BYTE*>(&info),sizeof(info),&bytes),"query manager");return info;}
}
Json service_status() {
    Service manager(OpenSCManagerW(nullptr,nullptr,SC_MANAGER_CONNECT));
    const auto h=OpenServiceW(manager.h,service_name,SERVICE_QUERY_STATUS);
    if(!h && GetLastError()==ERROR_SERVICE_DOES_NOT_EXIST)return {{"installed",false},{"running",false},{"protocol",1}};
    Service service(h);const auto info=query(service.h);
    return {{"installed",true},{"running",info.dwCurrentState==SERVICE_RUNNING},{"processId",info.dwProcessId},{"state",info.dwCurrentState},{"protocol",1}};
}
Json service_install() {
    validate_installation();Service manager(OpenSCManagerW(nullptr,nullptr,SC_MANAGER_CONNECT|SC_MANAGER_CREATE_SERVICE));
    const auto command=L"\""+executable().wstring()+L"\" service-run";
    auto h=CreateServiceW(manager.h,service_name,L"Sonicanvas Device Manager",SERVICE_START|SERVICE_QUERY_STATUS|SERVICE_CHANGE_CONFIG,SERVICE_WIN32_OWN_PROCESS,SERVICE_AUTO_START,SERVICE_ERROR_NORMAL,command.c_str(),nullptr,nullptr,nullptr,nullptr,nullptr);
    if(!h && GetLastError()==ERROR_SERVICE_EXISTS) {h=OpenServiceW(manager.h,service_name,SERVICE_START|SERVICE_QUERY_STATUS|SERVICE_CHANGE_CONFIG);check(h!=nullptr,"open installed manager");if(!ChangeServiceConfigW(h,SERVICE_NO_CHANGE,SERVICE_AUTO_START,SERVICE_NO_CHANGE,command.c_str(),nullptr,nullptr,nullptr,L"LocalSystem",nullptr,nullptr)){CloseServiceHandle(h);check(FALSE,"update manager service");}}
    Service service(h);
    if(!StartServiceW(service.h,0,nullptr))check(GetLastError()==ERROR_SERVICE_ALREADY_RUNNING,"start manager");
    for(int i=0;i<100;++i) {const auto state=query(service.h).dwCurrentState;if(state==SERVICE_RUNNING)return service_status();if(state==SERVICE_STOPPED)throw std::runtime_error("device manager stopped during startup");Sleep(100);}
    throw std::runtime_error("device manager startup timed out");
}
Json service_remove() {
    Service manager(OpenSCManagerW(nullptr,nullptr,SC_MANAGER_CONNECT));auto h=OpenServiceW(manager.h,service_name,SERVICE_STOP|SERVICE_QUERY_STATUS|DELETE);
    if(!h && GetLastError()==ERROR_SERVICE_DOES_NOT_EXIST)return {{"removed",false}};
    Service service(h);SERVICE_STATUS previous{};
    if(!ControlService(service.h,SERVICE_CONTROL_STOP,&previous))check(GetLastError()==ERROR_SERVICE_NOT_ACTIVE,"stop manager");
    for(int i=0;query(service.h).dwCurrentState!=SERVICE_STOPPED;++i) {if(i>=300)throw std::runtime_error("device manager stop timed out");Sleep(100);}
    check(DeleteService(service.h),"remove manager service");return {{"removed",true},{"driverStoreRetained",true}};
}
int service_run(Operation operation) {handler=std::move(operation);SERVICE_TABLE_ENTRYW table[]={{const_cast<LPWSTR>(service_name),service_main},{nullptr,nullptr}};return StartServiceCtrlDispatcherW(table) ? 0 : 1;}
Json broker_request(const Json& request) {
    validate_request(request);const auto manager_status=service_status();if(!manager_status.value("running",false))throw std::runtime_error("device manager is unavailable; repair the Sonicanvas installation");
    if(!WaitNamedPipeW(pipe_name,5000))check(FALSE,"wait for device manager");
    Handle pipe(CreateFileW(pipe_name,FILE_READ_DATA|FILE_WRITE_DATA|FILE_WRITE_ATTRIBUTES,0,nullptr,OPEN_EXISTING,FILE_FLAG_OVERLAPPED|SECURITY_SQOS_PRESENT|SECURITY_IDENTIFICATION,nullptr));
    ULONG pid=0;check(GetNamedPipeServerProcessId(pipe.h,&pid),"verify device manager identity");
    if(pid!=manager_status.at("processId").get<ULONG>())throw std::runtime_error("device manager pipe does not belong to the registered service");
    send(pipe.h,request,nullptr,request_limit,5000);auto response=receive(pipe.h,nullptr,response_limit,60000);
    char acknowledged=1;transfer(pipe.h,&acknowledged,1,true,nullptr,5000);
    if(!response.value("ok",false))throw std::runtime_error(response.value("error",std::string("device manager request failed")));
    return response.at("result");
}
}
