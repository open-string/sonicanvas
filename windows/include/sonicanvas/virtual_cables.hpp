// SPDX-License-Identifier: MIT
#pragma once
#include <algorithm>
#include <cctype>
#include <string>
#include <nlohmann/json.hpp>
namespace sonicanvas {
inline std::string cable_lower(std::string s) { for(auto& c:s)c=static_cast<char>(std::tolower(static_cast<unsigned char>(c)));return s; }
// Adapter properties, never an endpoint's editable friendly name.
inline std::string cable_provider(std::string service,std::string hardware,std::string manufacturer) {
    service=cable_lower(service);hardware=cable_lower(hardware);manufacturer=cable_lower(manufacturer);
    if(service=="sonicanvasaudio" && hardware=="root\\sonicanvasaudio")return "sonicanvas-legacy";
    if(hardware.starts_with("root\\"))hardware.erase(0,5);
    if(service=="vbaudiovacmme" && hardware=="vbaudiovacwdm")return "vb-cable";
    // Separately licensed A/B/C/D adapters. Do not classify Voicemeeter or Matrix.
    if(service.starts_with("vbaudio") && manufacturer.starts_with("vb-audio") && hardware.starts_with("vbaudio")) {
        for(const char* suffix:{"wdmcablea","wdmcableb","wdmcablec","wdmcabled"})if(hardware.ends_with(suffix))return "vb-cable";
    }
    return {};
}
inline nlohmann::json pair_virtual_cables(const nlohmann::json& physical) {
    using Json=nlohmann::json;Json cards=Json::array();
    // One adapter => one card. Pack45 also exposes a 16-channel render endpoint;
    // prefer the compatible low-channel endpoint and keep other outputs available.
    for(const auto& input:physical.at("inputs")) {
        const auto uid=input.value("cardUid",std::string{});if(uid.empty())continue;
        if(std::any_of(cards.begin(),cards.end(),[&](const auto& c){return c.at("uid")==uid;}))continue;
        const Json* selected=nullptr;
        for(const auto& output:physical.at("outputs"))if(output.value("cardUid",std::string{})==uid) {
            auto score=[&](const Json& o){return std::pair{ o.value("secondaryCableEndpoint",false),o.value("channels",2)};};
            if(!selected || score(output)<score(*selected) || (score(output)==score(*selected) && output.at("id").template get<std::string>()<selected->at("id").template get<std::string>()))selected=&output;
        }
        if(!selected)continue;
        const auto& output=*selected;
        Json c={{"id",uid},{"uid",uid},{"instanceId",uid},{"name",output.value("cardName",output.value("name",uid))},
            {"provider",output.value("provider",std::string{})},{"platform","windows"},{"virtual",true},{"owned",false},{"managed",false},
            {"channels",std::min(output.at("channels").get<int>(),input.at("channels").get<int>())},{"inChannels",std::min(output.at("channels").get<int>(),input.at("channels").get<int>())},{"renderChannels",output.at("channels")},{"captureChannels",input.at("channels")},{"rate",output.value("rate",48000)},
            {"renderEndpointId",output.at("id")},{"captureEndpointId",input.at("id")},{"hwId",output.at("id")},{"captureHwId",input.at("id")},
            {"default",output.value("default",false)},{"defaultInput",input.value("default",false)},{"canSetDefault",output.value("canSetDefault",false)},
            {"endpointIds",Json::array()}};
        for(const char* group:{"inputs","outputs"})for(const auto& endpoint:physical.at(group))if(endpoint.value("cardUid",std::string{})==uid)c["endpointIds"].push_back(endpoint.at("id"));
        for(const char* key:{"inVolume","inputMuted"})if(input.contains(key))c[key]=input.at(key);
        for(const char* key:{"outVolume","outMuted"})if(output.contains(key))c[key]=output.at(key);
        cards.push_back(std::move(c));
    }
    return cards;
}
}
