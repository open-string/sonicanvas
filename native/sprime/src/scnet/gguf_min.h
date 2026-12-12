// gguf_min.h -- minimal read-only GGUF v3 parser, just enough for the files written by
// export_band_gguf.py (kv types: u32 scalar, string, array-of-u32, array-of-f32;
// all tensors F32, little-endian host).  No dependency on ggml.
#pragma once
#include <cstddef>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

namespace gguf_min {

struct TensorInfo {
    std::string name;
    std::vector<uint64_t> shape;   // ggml order: fastest axis first
    size_t offset = 0;             // from data_start
    size_t numel = 0;
    const float* data = nullptr;
};

class File {
public:
    struct KV {
        uint32_t type = 0;
        uint32_t u32 = 0;
        std::string str;
        std::vector<uint32_t> u32s;
        std::vector<float> f32s;
    };

    bool load(const char* path) {
        std::ifstream file(std::filesystem::u8path(path), std::ios::binary | std::ios::ate);
        if (!file) { snprintf(err_, sizeof err_, "cannot open %s", path); return false; }
        const auto size = file.tellg();
        if (size < 24) { snprintf(err_, sizeof err_, "truncated SCNet header"); return false; }
        buf_.resize(static_cast<size_t>(size));
        file.seekg(0);
        if (!file.read(reinterpret_cast<char*>(buf_.data()), size)) {
            snprintf(err_, sizeof err_, "cannot read SCNet model"); return false;
        }
        const uint8_t* p = buf_.data();
        end_ = p + buf_.size();
        if (memcmp(p, "GGUF", 4) != 0) { snprintf(err_, sizeof err_, "not GGUF"); return false; }
        p += 4;
        uint32_t ver = rd_u32(p);
        if (ver != 3) { snprintf(err_, sizeof err_, "gguf version %u", ver); return false; }
        uint64_t n_tensors = rd_u64(p), n_kv = rd_u64(p);
        require(p, n_kv, 12);
        require(p, n_tensors, 24);
        for (uint64_t i = 0; i < n_kv; ++i) {
            std::string key = rd_str(p);
            uint32_t t = rd_u32(p);
            KV kv;
            kv.type = t;
            if (t == 4) {                       // uint32
                kv.u32 = rd_u32(p);
            } else if (t == 8) {                // string
                kv.str = rd_str(p);
            } else if (t == 9) {                // array
                uint32_t it = rd_u32(p);
                uint64_t n = rd_u64(p);
                require(p, n, 4);
                if (it == 4) { kv.u32s.resize(n); for (uint64_t j = 0; j < n; ++j) kv.u32s[j] = rd_u32(p); }
                else if (it == 6) { kv.f32s.resize(n); for (uint64_t j = 0; j < n; ++j) { uint32_t b = rd_u32(p); float v; memcpy(&v, &b, 4); kv.f32s[j] = v; } }
                else { snprintf(err_, sizeof err_, "array item type %u", it); return false; }
            } else { snprintf(err_, sizeof err_, "kv type %u", t); return false; }
            kvs_[key] = kv;
        }
        size_t align = kvs_.count("general.alignment") ? kvs_["general.alignment"].u32 : 32;
        if (!align || (align & (align - 1))) throw std::runtime_error("bad SCNet alignment");
        p = align_up(p, align);
        tensors_.resize(n_tensors);
        for (uint64_t i = 0; i < n_tensors; ++i) {
            tensors_[i].name = rd_str(p);
            uint32_t tt = rd_u32(p);
            uint64_t nd = rd_u64(p);
            if (tt != 6) { snprintf(err_, sizeof err_, "tensor %s: type %u (f32 only)", tensors_[i].name.c_str(), tt); return false; }
            require(p, nd, 8);
            tensors_[i].shape.resize(nd);
            size_t numel = 1;
            for (uint64_t d = 0; d < nd; ++d) {
                const auto extent = rd_u64(p);
                if (extent == 0) throw std::runtime_error("empty SCNet tensor");
                require(buf_.data(), extent, numel);
                tensors_[i].shape[d] = extent;
                numel *= extent;
            }
            uint64_t off = rd_u64(p);
            tensors_[i].offset = off;
            tensors_[i].numel = numel;
        }
        data_start_ = align_up(p, align);
        for (auto& t : tensors_) {
            require(data_start_, t.offset, 1);
            require(data_start_ + t.offset, t.numel, sizeof(float));
            if (t.offset % alignof(float)) throw std::runtime_error("unaligned SCNet tensor");
            t.data = reinterpret_cast<const float*>(data_start_ + t.offset);
            by_name_[t.name] = &t;
        }
        return true;
    }

    const KV* kv(const std::string& k) const {
        auto it = kvs_.find(k);
        return it == kvs_.end() ? nullptr : &it->second;
    }
    uint32_t u32_or(const std::string& k, uint32_t dflt) const { auto* v = kv(k); return v ? v->u32 : dflt; }
    const TensorInfo* tensor(const std::string& k) const {
        auto it = by_name_.find(k);
        return it == by_name_.end() ? nullptr : it->second;
    }
    const float* w(const std::string& k) const {                // "weights/"-prefixed lookup
        auto it = by_name_.find("weights/" + k);
        return it == by_name_.end() ? nullptr : it->second->data;
    }
    const char* error() const { return err_; }
    std::vector<TensorInfo> tensors_;

private:
    std::vector<uint8_t> buf_;
    std::unordered_map<std::string, KV> kvs_;
    std::unordered_map<std::string, const TensorInfo*> by_name_;
    const uint8_t* data_start_ = nullptr;
    char err_[256] = {0};

    const uint8_t* end_ = nullptr;
    void require(const uint8_t* p, uint64_t count, size_t width) const {
        if (!width || count > size_t(end_ - p) / width) throw std::runtime_error("truncated SCNet model");
    }
    const uint8_t* align_up(const uint8_t* p, size_t a) const {
        const size_t offset = size_t(p - buf_.data());
        const size_t padding = -offset % a; // offsets in the file, independent of allocator alignment
        require(p, padding, 1);
        return p + padding;
    }
    uint32_t rd_u32(const uint8_t*& p) const { require(p, 1, 4); uint32_t v; memcpy(&v, p, 4); p += 4; return v; }
    uint64_t rd_u64(const uint8_t*& p) const { require(p, 1, 8); uint64_t v; memcpy(&v, p, 8); p += 8; return v; }
    std::string rd_str(const uint8_t*& p) const {
        uint64_t n = rd_u64(p);
        require(p, n, 1);
        std::string s(reinterpret_cast<const char*>(p), n);
        p += n;
        return s;
    }
};

}  // namespace gguf_min
