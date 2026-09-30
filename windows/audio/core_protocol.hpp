// SPDX-License-Identifier: MIT
#pragma once
#include <iostream>
#include <sonicanvas/graph_runtime.hpp>
namespace sonicanvas {
inline int core_protocol(
    GraphRuntime &runtime,
    const std::function<Json(const std::string &, const Json &)> &discovery,
    const std::function<void(const std::string &)> &output =
        [](const std::string &text) { std::cout << text << std::flush; }) {
  std::string line;
  line.reserve(4096);
  while (std::cin.good()) {
    line.clear();
    char c = 0;
    bool overflow = false;
    while (std::cin.get(c) && c != '\n') {
      if (line.size() < 16 * 1024 * 1024)
        line.push_back(c);
      else
        overflow = true;
    }
    if (line.empty() && !overflow && !std::cin.good())
      break;
    Json id = nullptr, response;
    bool stop = false;
    try {
      if (overflow)
        throw std::runtime_error("native request exceeds 16 MiB");
      const auto request = Json::parse(line);
      id = request.at("id");
      if (!id.is_string() && !id.is_number_integer())
        throw std::runtime_error("request id must be string or integer");
      const std::string method = request.at("method");
      const auto params = request.value("params", Json::object());
      Json result;
      if (method == "graph.set")
        result = runtime.set(params.value("profile", Json()));
      else if (method == "core.status")
        result = runtime.status();
      else if (method == "midi.send")
        result = runtime.midi_send(params);
      else if (method == "midi.note")
        result = runtime.midi_note(params);
      else if (method.starts_with("plugin."))
        result = runtime.plugin_command(params.at("nodeId"), method, params);
      else if (method == "record.start") {
        const auto file = params.at("file").get<std::string>();
        result = runtime.record_start(
            params.at("nodeId"),
            std::filesystem::path(std::u8string(file.begin(), file.end())));
      } else if (method == "record.stop")
        result = runtime.record_stop(params.at("nodeId"));
      else if (method == "core.shutdown") {
        runtime.shutdown();
        result = {{"stopped", true}};
        stop = true;
      } else
        result = discovery(method, params);
      response = {{"id", id}, {"result", result}};
    } catch (const std::exception &e) {
      response = {{"id", id},
                  {"error", {{"code", "NATIVE_ERROR"}, {"message", e.what()}}}};
    }
    output(response.dump(-1, ' ', false, Json::error_handler_t::replace) +
           '\n');
    if (stop)
      break;
  }
  runtime.shutdown();
  return 0;
}
} // namespace sonicanvas
