// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <obs.h>
#include <cstdint>

namespace acroclip::windows {
inline constexpr const char *screenSourceId = "acroclip_screen";
void registerScreenSource();
struct ScreenSourceReport {
  uint64_t losses = 0, refusals = 0, strays = 0;
  bool held = false;
  long refusal = 0;
  bool graphics = false;
};
ScreenSourceReport screenSourceReport(obs_source_t *source);
}
