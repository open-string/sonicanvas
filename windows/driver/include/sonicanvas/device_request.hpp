// SPDX-License-Identifier: MIT
#pragma once
#include <nlohmann/json.hpp>
#include <set>
#include <stdexcept>
#include <string>
namespace sonicanvas::driver {
inline void validate_request(const nlohmann::json& request) {
    if(!request.is_object() || !request.contains("action") || !request["action"].is_string())throw std::runtime_error("device action required");
    const auto action=request["action"].get<std::string>();
    std::set<std::string> fields={"action"};
    if(action=="create" || action=="configure") {fields.insert("name");fields.insert("channels");}
    if(action=="configure" || action=="remove")fields.insert("instance");
    if(action!="list" && action!="repair" && action!="create" && action!="configure" && action!="remove")throw std::runtime_error("device action is not allowed");
    if(request.size()!=fields.size())throw std::runtime_error("unexpected or missing device fields");
    for(const auto& field:fields)if(!request.contains(field))throw std::runtime_error("missing device field");
    if(fields.contains("name")) {
        if(!request["name"].is_string() || !request["channels"].is_number_integer())throw std::runtime_error("invalid device configuration types");
        const auto name=request["name"].get<std::string>();
        if(name.empty() || name.size()>384 || name.find_first_of("\r\n")!=std::string::npos || name.find('\0')!=std::string::npos || request["channels"]<1 || request["channels"]>64)throw std::runtime_error("invalid device name or channels");
    }
    if(fields.contains("instance")) {
        if(!request["instance"].is_string())throw std::runtime_error("device instance must be a string");
        const auto id=request["instance"].get<std::string>();
        if(id.empty() || id.size()>256 || id.find('\0')!=std::string::npos)throw std::runtime_error("invalid device instance");
    }
}
}
