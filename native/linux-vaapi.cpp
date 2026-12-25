// SPDX-License-Identifier: GPL-2.0-or-later
#include "linux-vaapi.hpp"
#include <cstdint>
#include <dlfcn.h>
#include <fcntl.h>
#include <unistd.h>

namespace acroclip::vaapi {
namespace {
// From va.h, whose values are ABI. libva ships with the graphics driver, so it loads only where one is present.
constexpr int profileH264High = 7, entrypointEncodeLowPower = 8, attributeRateControl = 5;
constexpr uint32_t rateControlUnsupported = 0x80000000, rateControlConstantQuality = 0x10;
struct Attribute {
  int type;
  uint32_t value;
};
template <typename Function> bool find(Function &target, void *library, const char *name) {
  target = reinterpret_cast<Function>(library ? dlsym(library, name) : nullptr);
  return target != nullptr;
}
}
bool lowPowerH264(const char *device) {
  void *core = dlopen("libva.so.2", RTLD_NOW | RTLD_LOCAL), *drm = dlopen("libva-drm.so.2", RTLD_NOW | RTLD_LOCAL);
  void *(*open)(int) = nullptr;
  int (*initialize)(void *, int *, int *) = nullptr;
  int (*attributes)(void *, int, int, Attribute *, int) = nullptr;
  int (*terminate)(void *) = nullptr;
  bool supported = false;
  if (find(open, drm, "vaGetDisplayDRM") && find(initialize, core, "vaInitialize") && find(attributes, core, "vaGetConfigAttributes") &&
      find(terminate, core, "vaTerminate")) {
    const int node = ::open(device, O_RDWR | O_CLOEXEC);
    if (void *display = node >= 0 ? open(node) : nullptr) {
      int major = 0, minor = 0;
      Attribute rate{attributeRateControl, 0};
      supported = initialize(display, &major, &minor) == 0 && attributes(display, profileH264High, entrypointEncodeLowPower, &rate, 1) == 0 &&
                  !(rate.value & rateControlUnsupported) && rate.value & rateControlConstantQuality;
      terminate(display);
    }
    if (node >= 0)
      close(node);
  }
  if (drm)
    dlclose(drm);
  if (core)
    dlclose(core);
  return supported;
}
}
