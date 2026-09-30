// SPDX-License-Identifier: MIT
#pragma once
#include <nlohmann/json.hpp>
#include <functional>
namespace sonicanvas::driver {
using Json=nlohmann::json;
using Operation=std::function<Json(const Json&)>;
Json service_status();
Json service_install();
Json service_remove();
int service_run(Operation operation);
Json broker_request(const Json& request);
}
