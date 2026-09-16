// SPDX-License-Identifier: MIT
#include <sonicanvas/device_request.hpp>
#include <iostream>
int main() {
    using nlohmann::json;using sonicanvas::driver::validate_request;
    for(const auto& request:std::vector<json>{{{"action","list"}},{{"action","repair"}},{{"action","create"},{"name","会议"},{"channels",64}},{{"action","configure"},{"instance","ROOT\\MEDIA\\0000"},{"name","OBS"},{"channels",1}},{{"action","remove"},{"instance","ROOT\\MEDIA\\0000"}}})validate_request(request);
    size_t rejected=0;
    for(const auto& request:std::vector<json>{nullptr,json::array(),{{"action","install"},{"inf","C:\\evil.inf"}},{{"action","create"},{"name","X"},{"channels",2},{"inf","C:\\evil.inf"}},{{"action","list"},{"command","cmd.exe"}},{{"action","remove"},{"instance",7}},{{"action","create"},{"name",""},{"channels",2}},{{"action","create"},{"name","X"},{"channels",0}},{{"action","create"},{"name","X"},{"channels",65}},{{"action","create"},{"name","X"},{"channels",2.5}},{{"action","create"},{"name",std::string("a\0b",3)},{"channels",2}},{{"action","configure"},{"name","X"},{"channels",2}}}) {
        try {validate_request(request);std::cerr<<"accepted forbidden request: "<<request.dump();return 1;}catch(const std::exception&){++rejected;}
    }
    std::cout<<"PASS device request allowlist: "<<rejected<<" invalid requests rejected\n";
}
