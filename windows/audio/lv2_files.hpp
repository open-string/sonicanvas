// SPDX-License-Identifier: MIT
#pragma once
#include "plugin_host.hpp"
#include <cstdlib>
#include <fstream>
#include <map>
namespace sonicanvas::win {
// Portable, bounded inline assets travel with profile/Block/plugin state.
// Files are materialized only inside a newly created instance directory.
class Lv2Files final {
public:
  Lv2Files() {
    GUID id{};
    check(CoCreateGuid(&id), "LV2 state directory ID");
    wchar_t name[40]{};
    StringFromGUID2(id, name, 40);
    root_ = std::filesystem::temp_directory_path() /
            (L"Sonicanvas-LV2-" + std::wstring(name));
    if (!std::filesystem::create_directory(root_))
      throw std::runtime_error("LV2 state directory already exists");
  }
  ~Lv2Files() {
    std::error_code ignored;
    std::filesystem::remove_all(root_, ignored);
  }
  void begin_save() {
    std::lock_guard guard(lock_);
    assets_ = Json::object();
    used_ = 0;
    error_.clear();
  }
  void check_error() const {
    std::lock_guard guard(lock_);
    if (!error_.empty())
      throw std::runtime_error(error_);
  }
  const Json &assets() const { return assets_; }
  char *make(const char *path) noexcept {
    return protect([&] {
      auto result = local(path);
      std::filesystem::create_directories(result.parent_path());
      return utf8(result.wstring());
    });
  }
  char *absolute(const char *path) noexcept {
    return protect([&] {
      auto result = local(path);
      if (!std::filesystem::is_regular_file(result))
        throw std::runtime_error("LV2 state asset is missing");
      return utf8(result.wstring());
    });
  }
  char *abstract(const char *path) noexcept {
    return protect([&] {
      if (!path)
        throw std::runtime_error("null LV2 state path");
      auto source =
          std::filesystem::canonical(std::filesystem::path(wide(path)));
      if (!std::filesystem::is_regular_file(source))
        throw std::runtime_error("LV2 state asset must be a regular file");
      const auto size = std::filesystem::file_size(source);
      if (size > limit)
        throw std::runtime_error(
            "LV2 inline assets exceed 768 KiB; state was not saved");
      auto &key = names_[source.wstring()];
      if (key.empty())
        do {
          key = "assets/" + std::to_string(++serial_) + ".bin";
        } while (std::filesystem::exists(local(key.c_str())));
      if (!assets_.contains(key)) {
        if (used_ + size > limit)
          throw std::runtime_error("LV2 inline assets exceed 768 KiB");
        if (assets_.size() >= 128)
          throw std::runtime_error("too many LV2 state assets");
        std::ifstream input(source, std::ios::binary);
        std::vector<uint8_t> bytes(static_cast<size_t>(size));
        if (!input.read(reinterpret_cast<char *>(bytes.data()),
                        static_cast<std::streamsize>(size)))
          throw std::runtime_error("cannot read LV2 state asset");
        assets_[key] = state_encode(bytes);
        used_ += bytes.size();
        auto destination = local(key.c_str());
        std::filesystem::create_directories(destination.parent_path());
        if (source != destination)
          std::filesystem::copy_file(
              source, destination,
              std::filesystem::copy_options::overwrite_existing);
      }
      return key;
    });
  }
  void restore(const Json &assets) {
    std::lock_guard guard(lock_);
    if (!assets.is_object() || assets.size() > 128)
      throw std::runtime_error("invalid LV2 state asset manifest");
    size_t total = 0;
    for (auto it = assets.begin(); it != assets.end(); ++it) {
      if (it.key().find('\0') != std::string::npos)
        throw std::runtime_error("invalid LV2 state asset name");
      auto destination = local(it.key().c_str());
      const auto bytes = state_decode(it.value().get<std::string>());
      total += bytes.size();
      if (total > limit)
        throw std::runtime_error("LV2 inline assets exceed 768 KiB");
      std::filesystem::create_directories(destination.parent_path());
      std::ofstream file(destination, std::ios::binary | std::ios::trunc);
      if (!file.write(reinterpret_cast<const char *>(bytes.data()),
                      static_cast<std::streamsize>(bytes.size())))
        throw std::runtime_error("cannot restore LV2 state asset");
      names_[destination.wstring()] = it.key();
    }
    error_.clear();
  }

private:
  std::filesystem::path local(const char *path) const {
    if (!path || !*path)
      throw std::runtime_error("empty LV2 state asset path");
    std::string normalized(path);
    if (normalized.size() > 1024 || normalized.find(':') != std::string::npos)
      throw std::runtime_error("invalid LV2 state asset path");
    std::replace(normalized.begin(), normalized.end(), '\\', '/');
    auto relative = std::filesystem::path(wide(normalized));
    if (relative.is_absolute() || relative.has_root_name())
      throw std::runtime_error("LV2 state path must be relative");
    for (const auto &part : relative)
      if (part == L".." || part == L"." || part.empty() ||
          part.wstring().back() == L'.' || part.wstring().back() == L' ')
        throw std::runtime_error("LV2 state path traversal rejected");
    auto result = root_ / relative;
    for (auto current = result; current != root_;
         current = current.parent_path()) {
      auto attr = GetFileAttributesW(current.c_str());
      if (attr != INVALID_FILE_ATTRIBUTES &&
          (attr & FILE_ATTRIBUTE_REPARSE_POINT))
        throw std::runtime_error("LV2 state path contains a reparse point");
    }
    return result;
  }
  template <class F> char *protect(F action) noexcept {
    std::lock_guard guard(lock_);
    try {
      const auto text = action();
      auto *copy = static_cast<char *>(std::malloc(text.size() + 1));
      if (!copy)
        throw std::bad_alloc();
      std::memcpy(copy, text.c_str(), text.size() + 1);
      return copy;
    } catch (const std::exception &e) {
      try {
        error_ = e.what();
      } catch (...) {
      }
      return nullptr;
    }
  }
  mutable std::recursive_mutex lock_;
  static constexpr size_t limit = 768 * 1024;
  std::filesystem::path root_;
  Json assets_ = Json::object();
  std::map<std::wstring, std::string> names_;
  size_t used_ = 0, serial_ = 0;
  std::string error_;
};
} // namespace sonicanvas::win
