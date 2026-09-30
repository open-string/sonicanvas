// SPDX-License-Identifier: MIT
#include <chrono>
#include <fstream>
#include <iostream>
#include <sonicanvas/lv2_metadata.hpp>
#include <stdexcept>
using namespace sonicanvas;
void require(bool condition, const char *text) {
  if (!condition)
    throw std::runtime_error(text);
}
int main(int argc, char **argv) {
  require(argc == 2, "fixture argument");
  auto definitions = lv2_definitions(argv[1]);
  require(definitions.size() == 1, "manifest seeAlso");
  const auto &d = definitions[0];
  require(d.uri == "urn:sonicanvas:fixture" && d.inputs == 2 &&
              d.outputs == 2 && d.notes,
          "Turtle prefixes, blank nodes and audio/MIDI ports");
  require(d.ports.size() == 7 && d.ports.back().index == 7 &&
              d.ports.back().value == .5f,
          "sparse control ports");
  require(d.ui_uri == "urn:sonicanvas:fixture:ui", "Windows native UI");
  const auto dir =
      std::filesystem::temp_directory_path() /
      ("sonicanvas-lv2-metadata-" +
       std::to_string(
           std::chrono::steady_clock::now().time_since_epoch().count()));
  std::filesystem::create_directories(dir);
  std::ofstream(dir / "manifest.ttl")
      << "@prefix r: <http://www.w3.org/2000/01/rdf-schema#> . <urn:test> "
         "r:seeAlso <../outside.ttl> .";
  bool rejected = false;
  try {
    lv2_definitions(dir);
  } catch (const std::exception &) {
    rejected = true;
  }
  std::filesystem::remove_all(dir);
  require(rejected, "out-of-bundle metadata must be rejected");
  std::cout << "PASS LV2 Turtle: manifest, references, sparse "
               "audio/control/atom ports, Windows UI, path confinement\n";
}
