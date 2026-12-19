// SPDX-License-Identifier: MIT
#include "plugin_host.hpp"
#include <filesystem>
#include <shellapi.h>
#include <wincodec.h>
namespace sonicanvas::win {
Json app_icon(const Json &params) {
  Apartment apartment;
  const auto name = params.value("name", std::string());
  const auto requested_path = params.value("path", std::string());
  std::wstring path;
  if (!requested_path.empty()) {
    std::filesystem::path candidate(wide(requested_path));
    if (candidate.is_absolute() && std::filesystem::is_regular_file(candidate))
      path = candidate.wstring();
  }
  if (path.empty()) {
    for (const auto &app : audio_processes())
      if (app["name"] == name) {
        auto candidate = wide(app["executablePath"]);
        if (!std::filesystem::is_regular_file(std::filesystem::path(candidate)))
          continue;
        if (path.empty() || app.value("audioActive", false) ||
            app.value("playing", false) || app.value("recording", false)) {
          path = candidate;
        }
        if (app.value("audioActive", false) || app.value("playing", false) ||
            app.value("recording", false))
          break;
      }
  }
  if (path.empty())
    throw std::runtime_error("application icon not found");
  SHFILEINFOW info{};
  if (!SHGetFileInfoW(path.c_str(), 0, &info, sizeof(info),
                      SHGFI_ICON | SHGFI_LARGEICON))
    throw std::runtime_error("cannot extract application icon");
  struct Icon {
    HICON value;
    ~Icon() { DestroyIcon(value); }
  } icon{info.hIcon};
  ComPtr<IWICImagingFactory> factory;
  check(CoCreateInstance(CLSID_WICImagingFactory, nullptr, CLSCTX_INPROC_SERVER,
                         IID_IWICImagingFactory,
                         reinterpret_cast<void **>(factory.put())),
        "icon imaging factory");
  ComPtr<IWICBitmap> bitmap;
  check(factory->CreateBitmapFromHICON(icon.value, bitmap.put()),
        "read application icon");
  ComPtr<IStream> stream;
  check(CreateStreamOnHGlobal(nullptr, TRUE, stream.put()),
        "icon memory stream");
  ComPtr<IWICBitmapEncoder> encoder;
  check(factory->CreateEncoder(GUID_ContainerFormatPng, nullptr, encoder.put()),
        "PNG icon encoder");
  check(encoder->Initialize(stream.get(), WICBitmapEncoderNoCache),
        "initialize PNG icon");
  ComPtr<IWICBitmapFrameEncode> frame;
  check(encoder->CreateNewFrame(frame.put(), nullptr), "create icon frame");
  check(frame->Initialize(nullptr), "initialize icon frame");
  check(frame->WriteSource(bitmap.get(), nullptr), "encode icon bitmap");
  check(frame->Commit(), "commit icon frame");
  check(encoder->Commit(), "commit icon PNG");
  STATSTG stat{};
  check(stream->Stat(&stat, STATFLAG_NONAME), "icon byte count");
  if (stat.cbSize.QuadPart > 1024 * 1024)
    throw std::runtime_error("icon image too large");
  LARGE_INTEGER zero{};
  check(stream->Seek(zero, STREAM_SEEK_SET, nullptr), "rewind icon stream");
  std::vector<uint8_t> bytes(static_cast<size_t>(stat.cbSize.QuadPart));
  ULONG read = 0;
  check(stream->Read(bytes.data(), static_cast<ULONG>(bytes.size()), &read),
        "read PNG bytes");
  if (read != bytes.size())
    throw std::runtime_error("incomplete icon PNG");
  return {{"png", state_encode(bytes)}};
}
} // namespace sonicanvas::win
