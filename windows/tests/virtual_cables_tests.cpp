// SPDX-License-Identifier: MIT
#include <sonicanvas/virtual_cables.hpp>
#include <iostream>
#include <stdexcept>
int main() {
    using namespace sonicanvas;using Json=nlohmann::json;
    auto check=[](bool ok){if(!ok)throw std::runtime_error("virtual cable policy regression");};
    check(cable_provider("VBAudioVACMME","VBAudioVACWDM","")=="vb-cable");
    check(cable_provider("VBAudioVACMME","ROOT\\VBAudioVACWDM","")=="vb-cable");
    check(cable_provider("OtherDriver","VBAudioVACWDM","VB-Audio").empty());
    check(cable_provider("VBAudioVMVAIO","VBAudioVoicemeeterVAIO","VB-Audio Software").empty());
    check(cable_provider("SonicanvasAudio","Root\\SonicanvasAudio","")=="sonicanvas-legacy");
    Json physical={{"inputs",Json::array({{{"id","capture"},{"channels",2},{"cardUid","adapter"}}})},
        {"outputs",Json::array({{{"id","render16"},{"channels",16},{"cardUid","adapter"},{"provider","vb-cable"},{"secondaryCableEndpoint",true}},
            {{"id","render2"},{"channels",2},{"cardUid","adapter"},{"provider","vb-cable"}},
            {{"id","unrelated"},{"channels",2},{"name","CABLE Input"}}})}};
    auto cards=pair_virtual_cables(physical);check(cards.size()==1);
    check(cards[0]["renderEndpointId"]=="render2" && cards[0]["captureEndpointId"]=="capture");
    check(cards[0]["owned"]==false && cards[0]["managed"]==false && cards[0]["endpointIds"].size()==3);
    // Even if the extra endpoint's current shared format is stereo, its fixed
    // device description distinguishes it from the standard endpoint.
    physical["outputs"][0]["channels"]=2;check(pair_virtual_cables(physical)[0]["renderEndpointId"]=="render2");
    physical["outputs"].erase(1);physical["outputs"][0]["channels"]=16;
    cards=pair_virtual_cables(physical);check(cards[0]["channels"]==2 && cards[0]["renderChannels"]==16 && cards[0]["captureChannels"]==2);
    physical["inputs"][0]["cardUid"]="different-adapter";check(pair_virtual_cables(physical).empty());
    std::cout<<"PASS adapter identity, spoofed name, one-to-many pairing, independent channels and ownership\n";
}
