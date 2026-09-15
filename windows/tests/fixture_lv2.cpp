// SPDX-License-Identifier: MIT
// An ABI fixture, not a shipped plugin or a claim of third-party compatibility.
#include <array>
#include <cmath>
#include <cstring>
#include <lv2/atom/util.h>
#include <lv2/core/lv2.h>
#include <lv2/midi/midi.h>
#include <lv2/ui/ui.h>
#include <lv2/urid/urid.h>
#include <windows.h>
#include <fstream>
#include <lv2/state/state.h>
struct Fixture {
  void *ports[8]{};
  uint32_t midi = 0;
  LV2_URID_Map map{};
  bool on = false;
  double phase = 0;
  std::array<std::array<float, 2>, 37> delay{};
  size_t position = 0;
};
LV2_Handle instantiate(const LV2_Descriptor *, double rate, const char *,
                       const LV2_Feature *const *features) {
  if (rate != 48000)
    return nullptr;
  auto *self = new Fixture();
  for (size_t i = 0; features && features[i]; ++i)
    if (std::strcmp(features[i]->URI, LV2_URID__map) == 0) {
      auto *map = static_cast<LV2_URID_Map *>(features[i]->data);
      self->map=*map;self->midi = map->map(map->handle, LV2_MIDI__MidiEvent);
    }
  if (!self->midi) {
    delete self;
    return nullptr;
  }
  return self;
}
void run(LV2_Handle instance, uint32_t frames) {
  auto &self = *static_cast<Fixture *>(instance);
  auto *seq = static_cast<LV2_Atom_Sequence *>(self.ports[4]);
  auto *event = lv2_atom_sequence_begin(&seq->body);
  const float gain = *static_cast<float *>(self.ports[7]);
  for (uint32_t f = 0; f < frames; ++f) {
    while (!lv2_atom_sequence_is_end(&seq->body, seq->atom.size, event) &&
           event->time.frames <= f) {
      if (event->body.type == self.midi && event->body.size >= 3) {
        auto *bytes = reinterpret_cast<const uint8_t *>(event + 1);
        if ((bytes[0] & 0xf0) == 0x90 && bytes[2])
          self.on = true;
        if ((bytes[0] & 0xf0) == 0x80 ||
            ((bytes[0] & 0xf0) == 0x90 && !bytes[2]) ||
            ((bytes[0] & 0xf0) == 0xb0 && (bytes[1] == 120 || bytes[1] == 123)))
          self.on = false;
      }
      event = lv2_atom_sequence_next(event);
    }
    const float tone =
        self.on ? .2f * static_cast<float>(std::sin(self.phase)) : 0.0f;
    self.phase += 6.283185307179586 * 440 / 48000;
    if (self.phase > 6.283185307179586)
      self.phase -= 6.283185307179586;
    for (size_t c = 0; c < 2; ++c) {
      static_cast<float *>(self.ports[c + 2])[f] = self.delay[self.position][c];
      self.delay[self.position][c] =
          (static_cast<float *>(self.ports[c])[f] + tone) * gain;
    }
    self.position = (self.position + 1) % 37;
  }
  *static_cast<float *>(self.ports[5]) = 37;
}
const LV2_State_Interface state_interface{
 [](LV2_Handle h,LV2_State_Store_Function store,LV2_State_Handle handle,uint32_t,const LV2_Feature* const* features)->LV2_State_Status {
   auto& s=*static_cast<Fixture*>(h);const LV2_State_Map_Path* map=nullptr;const LV2_State_Make_Path* make=nullptr;const LV2_State_Free_Path* release=nullptr;
   for(size_t i=0;features && features[i];++i) {auto f=features[i];if(std::strcmp(f->URI,LV2_STATE__mapPath)==0)map=static_cast<LV2_State_Map_Path*>(f->data);if(std::strcmp(f->URI,LV2_STATE__makePath)==0)make=static_cast<LV2_State_Make_Path*>(f->data);if(std::strcmp(f->URI,LV2_STATE__freePath)==0)release=static_cast<LV2_State_Free_Path*>(f->data);}
   if(!map || !make || !release)return LV2_STATE_ERR_NO_FEATURE;
   char* path=make->path(make->handle,"fixture/data.bin");if(!path)return LV2_STATE_ERR_UNKNOWN;
   {std::ofstream file(path,std::ios::binary);file<<"sonicanvas-state-asset";}
   char* key=map->abstract_path(map->handle,path);release->free_path(release->handle,path);if(!key)return LV2_STATE_ERR_UNKNOWN;
   const auto result=store(handle,s.map.map(s.map.handle,"urn:sonicanvas:fixture:file"),key,std::strlen(key)+1,s.map.map(s.map.handle,LV2_ATOM__Path),LV2_STATE_IS_POD|LV2_STATE_IS_PORTABLE);
   release->free_path(release->handle,key);return result;
 },
 [](LV2_Handle h,LV2_State_Retrieve_Function retrieve,LV2_State_Handle handle,uint32_t,const LV2_Feature* const* features)->LV2_State_Status {
   auto& s=*static_cast<Fixture*>(h);size_t size=0;uint32_t type=0,flags=0;auto* key=static_cast<const char*>(retrieve(handle,s.map.map(s.map.handle,"urn:sonicanvas:fixture:file"),&size,&type,&flags));
   if(!key)return LV2_STATE_SUCCESS;
   if(!size || key[size-1]!=0 || type!=s.map.map(s.map.handle,LV2_ATOM__Path))return LV2_STATE_ERR_BAD_TYPE;
   const LV2_State_Map_Path* map=nullptr;const LV2_State_Free_Path* release=nullptr;
   for(size_t i=0;features && features[i];++i) {auto f=features[i];if(std::strcmp(f->URI,LV2_STATE__mapPath)==0)map=static_cast<LV2_State_Map_Path*>(f->data);if(std::strcmp(f->URI,LV2_STATE__freePath)==0)release=static_cast<LV2_State_Free_Path*>(f->data);}
   if(!map || !release)return LV2_STATE_ERR_NO_FEATURE;
   char* path=map->absolute_path(map->handle,key);if(!path)return LV2_STATE_ERR_UNKNOWN;
   std::ifstream file(path,std::ios::binary);std::string value;file>>value;release->free_path(release->handle,path);
   return value=="sonicanvas-state-asset" ? LV2_STATE_SUCCESS : LV2_STATE_ERR_UNKNOWN;
 }
};
const LV2_Descriptor descriptor{
    "urn:sonicanvas:fixture",
    instantiate,
    [](LV2_Handle h, uint32_t p, void *v) {
      if (p < 8)
        static_cast<Fixture *>(h)->ports[p] = v;
    },
    nullptr,
    run,
    nullptr,
    [](LV2_Handle h) { delete static_cast<Fixture *>(h); },
    [](const char* uri)->const void* {return std::strcmp(uri,LV2_STATE__interface)==0 ? &state_interface : nullptr;}};
struct Editor {
  HWND window = nullptr;
  LV2UI_Write_Function write = nullptr;
  LV2UI_Controller controller = nullptr;
  float gain = .5f;
};
LRESULT CALLBACK editor_proc(HWND window, UINT msg, WPARAM w, LPARAM l) {
  auto *self =
      reinterpret_cast<Editor *>(GetWindowLongPtrW(window, GWLP_USERDATA));
  if (self && msg == WM_LBUTTONDOWN) {
    self->gain = .75f;
    self->write(self->controller, 7, sizeof(float), 0, &self->gain);
    return 0;
  }
  return DefWindowProcW(window, msg, w, l);
}
LV2UI_Handle editor_create(const LV2UI_Descriptor *, const char *, const char *,
                           LV2UI_Write_Function write,
                           LV2UI_Controller controller, LV2UI_Widget *widget,
                           const LV2_Feature *const *features) {
  HWND parent = nullptr;
  for (size_t i = 0; features && features[i]; ++i)
    if (std::strcmp(features[i]->URI, LV2_UI__parent) == 0)
      parent = static_cast<HWND>(features[i]->data);
  if (!parent)
    return nullptr;
  WNDCLASSW wc{};
  wc.lpfnWndProc = editor_proc;
  wc.hInstance = GetModuleHandleW(nullptr);
  wc.lpszClassName = L"SonicanvasFixture";
  RegisterClassW(&wc);
  auto *self = new Editor();
  self->write = write;
  self->controller = controller;
  self->window = CreateWindowExW(0, wc.lpszClassName, L"LV2 test gain",
                                 WS_CHILD | WS_VISIBLE, 0, 0, 400, 200, parent,
                                 nullptr, wc.hInstance, nullptr);
  if (!self->window) {
    delete self;
    return nullptr;
  }
  SetWindowLongPtrW(self->window, GWLP_USERDATA,
                    reinterpret_cast<LONG_PTR>(self));
  *widget = self->window;
  return self;
}
const LV2UI_Descriptor editor{"urn:sonicanvas:fixture:ui", editor_create,
                              [](LV2UI_Handle h) {
                                auto *self = static_cast<Editor *>(h);
                                DestroyWindow(self->window);
                                delete self;
                              },
                              [](LV2UI_Handle h, uint32_t p, uint32_t size,
                                 uint32_t format, const void *value) {
                                if (p == 7 && size == 4 && !format)
                                  std::memcpy(&static_cast<Editor *>(h)->gain,
                                              value, 4);
                              },
                              nullptr};
extern "C" __declspec(dllexport) const LV2_Descriptor *
lv2_descriptor(uint32_t i) {
  return i == 0 ? &descriptor : nullptr;
}
extern "C" __declspec(dllexport) const LV2UI_Descriptor *
lv2ui_descriptor(uint32_t i) {
  return i == 0 ? &editor : nullptr;
}
