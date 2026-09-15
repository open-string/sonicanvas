// SPDX-License-Identifier: MIT
// Runs exactly the production graph/recording protocol without hardware. This
// binary is a test tool; it never fabricates audio devices or process captures.
#include "../audio/core_protocol.hpp"
int main(int argc,char** argv) {
    if(argc!=2 || std::string(argv[1])!="core")return 2;
    sonicanvas::GraphRuntime runtime([](const sonicanvas::GraphNode&,bool)->std::shared_ptr<sonicanvas::GraphStream> { throw std::runtime_error("hardware is unavailable in graph lab"); });
    return sonicanvas::core_protocol(runtime,[](const std::string& method,const sonicanvas::Json&)->sonicanvas::Json {
        if(method=="core.hello")return {{"name","sc-graph-lab"},{"protocol",1},{"platform","graph-lab"},{"audioGraph",true},{"processLoopback",false},{"virtualDriver",false}};
        if(method=="core.devices")return {{"inputs",sonicanvas::Json::array()},{"outputs",sonicanvas::Json::array()},{"cards",sonicanvas::Json::array()}};
        if(method=="core.processes")return sonicanvas::Json::array();
        throw std::runtime_error("unknown lab method");
    });
}
