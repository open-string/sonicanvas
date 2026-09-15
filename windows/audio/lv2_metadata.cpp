// SPDX-License-Identifier: MIT
#include <cmath>
#include <fstream>
#include <serd/serd.h>
#include <set>
#include <sonicanvas/lv2_metadata.hpp>
namespace sonicanvas {
namespace {
const std::string lv = "http://lv2plug.in/ns/lv2core#", rdf = "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
                  rdfs = "http://www.w3.org/2000/01/rdf-schema#", ui = "http://lv2plug.in/ns/extensions/ui#";
std::string path_text(const std::filesystem::path &path) {
    const auto text = path.generic_u8string();
    return {text.begin(), text.end()};
}
struct Triple {
    std::string subject, predicate, object;
};
struct Rdf {
    std::vector<Triple> triples;
    SerdEnv *env = nullptr;
    std::string blank_prefix;
    std::string expand(const SerdNode *node) {
        if (!node || !node->buf)
            return {};
        if (node->type == SERD_LITERAL)
            return reinterpret_cast<const char *>(node->buf);
        if (node->type == SERD_BLANK)
            return blank_prefix + reinterpret_cast<const char *>(node->buf);
        auto expanded = serd_env_expand_node(env, node);
        const std::string value = expanded.buf ? reinterpret_cast<const char *>(expanded.buf) : "";
        serd_node_free(&expanded);
        return value;
    }
    void read(const std::filesystem::path &path) {
        if (std::filesystem::file_size(path) > 4 * 1024 * 1024)
            throw std::runtime_error("LV2 Turtle file exceeds 4 MiB");
        std::ifstream input(path, std::ios::binary);
        std::string source((std::istreambuf_iterator<char>(input)), {});
        const auto text = path_text(path);
        auto base =
            serd_node_new_file_uri(reinterpret_cast<const uint8_t *>(text.c_str()), nullptr, nullptr, true);
        env = serd_env_new(&base);
        serd_node_free(&base);
        blank_prefix = "_:" + std::to_string(triples.size()) + ":";
        auto *reader = serd_reader_new(
            SERD_TURTLE, this, nullptr,
            [](void *ctx, const SerdNode *uri) {
                return serd_env_set_base_uri(static_cast<Rdf *>(ctx)->env, uri);
            },
            [](void *ctx, const SerdNode *name, const SerdNode *uri) {
                return serd_env_set_prefix(static_cast<Rdf *>(ctx)->env, name, uri);
            },
            [](void *ctx, SerdStatementFlags, const SerdNode *, const SerdNode *s, const SerdNode *p,
               const SerdNode *o, const SerdNode *, const SerdNode *) -> SerdStatus {
                try {
                    auto &self = *static_cast<Rdf *>(ctx);
                    if (self.triples.size() > 100000)
                        return SERD_ERR_UNKNOWN;
                    self.triples.push_back({self.expand(s), self.expand(p), self.expand(o)});
                    return SERD_SUCCESS;
                } catch (...) {
                    return SERD_ERR_UNKNOWN;
                }
            },
            nullptr);
        const auto status =
            serd_reader_read_string(reader, reinterpret_cast<const uint8_t *>(source.c_str()));
        serd_reader_free(reader);
        serd_env_free(env);
        env = nullptr;
        if (status != SERD_SUCCESS)
            throw std::runtime_error("invalid LV2 Turtle metadata: " + text);
    }
    std::vector<std::string> all(const std::string &s, const std::string &p) const {
        std::vector<std::string> result;
        for (const auto &t : triples)
            if (t.subject == s && t.predicate == p)
                result.push_back(t.object);
        return result;
    }
    std::string first(const std::string &s, const std::string &p, const std::string &fallback = "") const {
        for (const auto &t : triples)
            if (t.subject == s && t.predicate == p)
                return t.object;
        return fallback;
    }
    bool has(const std::string &s, const std::string &p, const std::string &o) const {
        for (const auto &t : triples)
            if (t.subject == s && t.predicate == p && t.object == o)
                return true;
        return false;
    }
};
std::filesystem::path local_file(const std::string &uri, const std::filesystem::path &bundle) {
    uint8_t *host = nullptr;
    auto *parsed = serd_file_uri_parse(reinterpret_cast<const uint8_t *>(uri.c_str()), &host);
    if (!parsed || (host && *host)) {
        serd_free(parsed);
        serd_free(host);
        throw std::runtime_error("LV2 binary and metadata must be local bundle files");
    }
    const std::string text(reinterpret_cast<const char *>(parsed));
    serd_free(parsed);
    serd_free(host);
    const auto path = std::filesystem::weakly_canonical(std::filesystem::path(std::u8string(text.begin(),text.end())));
    const auto relative = path.lexically_relative(bundle);
    if (relative.empty() || relative.is_absolute() || *relative.begin() == "..")
        throw std::runtime_error("LV2 file escapes its bundle");
    return path;
}
float number(const Rdf &data, const std::string &id, const std::string &property, float fallback) {
    const auto text = data.first(id, property);
    if (text.empty())
        return fallback;
    size_t used = 0;
    const auto value = std::stof(text, &used);
    if (used != text.size() || !std::isfinite(value))
        throw std::runtime_error("invalid LV2 port number");
    return value;
}
} // namespace
Json Lv2Definition::metadata() const {
    Json parameters = Json::array();
    for (const auto &port : ports)
        if (port.control)
            parameters.push_back({{"id", port.index},
                                  {"name", port.name},
                                  {"min", port.minimum},
                                  {"max", port.maximum},
                                  {"default", port.value},
                                  {"flags", port.flags}});
    return {{"id", uri},
            {"path", path_text(bundle)},
            {"format", "lv2"},
            {"name", name},
            {"vendor", vendor},
            {"version", ""},
            {"inChannels", inputs},
            {"outChannels", outputs},
            {"notes", notes},
            {"params", parameters}};
}
std::vector<Lv2Definition> lv2_definitions(const std::filesystem::path &directory) {
    const auto bundle = std::filesystem::weakly_canonical(directory);
    Rdf data;
    std::vector<std::filesystem::path> files{bundle / "manifest.ttl"};
    std::set<std::filesystem::path> loaded;
    for (size_t i = 0; i < files.size(); ++i) {
        if (i >= 64)
            throw std::runtime_error("too many LV2 metadata files");
        if (!loaded.insert(files[i]).second)
            continue;
        data.read(files[i]);
        for (const auto &triple : data.triples)
            if (triple.predicate == rdfs + "seeAlso") {
                auto path = local_file(triple.object, bundle);
                if (!loaded.contains(path) && std::find(files.begin(), files.end(), path) == files.end())
                    files.push_back(path);
            }
    }
    std::set<std::string> candidates;
    for (const auto &triple : data.triples)
        if (triple.predicate == lv + "binary")
            candidates.insert(triple.subject);
    std::vector<Lv2Definition> definitions;
    for (const auto &uri : candidates) {
        Lv2Definition definition;
        definition.uri = uri;
        definition.bundle = bundle;
        definition.binary = local_file(data.first(uri, lv + "binary"), bundle);
        definition.name = data.first(uri, "http://usefulinc.com/ns/doap#name", uri);
        definition.vendor = data.first(data.first(uri, "http://usefulinc.com/ns/doap#maintainer"),
                                       "http://xmlns.com/foaf/0.1/name");
        definition.required = data.all(uri, lv + "requiredFeature");
        std::set<uint32_t> indices;
        for (const auto &id : data.all(uri, lv + "port")) {
            Lv2Port port;
            const auto index = number(data, id, lv + "index", -1);
            if (index < 0 || index > 4095 || std::floor(index) != index)
                throw std::runtime_error("invalid LV2 port index");
            port.index = static_cast<uint32_t>(index);
            if (!indices.insert(port.index).second)
                throw std::runtime_error("duplicate LV2 port index");
            port.input = data.has(id, rdf + "type", lv + "InputPort");
            port.audio = data.has(id, rdf + "type", lv + "AudioPort");
            port.control = data.has(id, rdf + "type", lv + "ControlPort");
            port.atom = data.has(id, rdf + "type", "http://lv2plug.in/ns/ext/atom#AtomPort");
            port.midi = data.has(id, "http://lv2plug.in/ns/ext/atom#supports",
                                 "http://lv2plug.in/ns/ext/midi#MidiEvent");
            port.latency = data.has(id, lv + "designation", lv + "latency");
            if (!port.audio && !port.control && !port.atom &&
                !data.has(id, lv + "portProperty", lv + "connectionOptional"))
                throw std::runtime_error("unsupported required LV2 port type");
            port.name = data.first(id, lv + "name", data.first(id, lv + "symbol"));
            port.symbol = data.first(id, lv + "symbol");
            port.minimum = number(data, id, lv + "minimum", 0);
            port.maximum = number(data, id, lv + "maximum", 1);
            port.value = number(data, id, lv + "default", port.minimum);
            if (port.control && port.maximum < port.minimum)
                throw std::runtime_error("invalid LV2 parameter range");
            port.flags = port.input ? 0u : 8u;
            if (data.has(id, lv + "portProperty", lv + "integer") ||
                data.has(id, lv + "portProperty", lv + "toggled"))
                port.flags |= 1;
            if (port.audio)
                (port.input ? definition.inputs : definition.outputs)++;
            if (port.midi && port.input)
                definition.notes = true;
            definition.ports.push_back(std::move(port));
        }
        if (definition.inputs > 64 || definition.outputs > 64)
            throw std::runtime_error("LV2 exceeds 64 audio channels");
        for (const auto &candidate : data.all(uri, ui + "ui"))
            if (data.has(candidate, rdf + "type", ui + "WindowsUI")) {
                definition.ui_uri = candidate;
                definition.ui_binary = local_file(data.first(candidate, ui + "binary"), bundle);
                break;
            }
        if (definition.outputs > 0)
            definitions.push_back(std::move(definition));
    }
    return definitions;
}
} // namespace sonicanvas
