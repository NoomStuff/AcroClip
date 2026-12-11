// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>
#include <map>
#include <string>

namespace acroclip::wayland {
struct CompositorWindow {
  uint32_t pid = 0;
  bool foreground = false, fullscreen = false;
};
bool compositorWindowsAvailable();
std::map<std::string, CompositorWindow> compositorWindows();
std::map<std::string, CompositorWindow> parseHyprlandClients(const std::string &reply);
std::map<std::string, CompositorWindow> parseSwayTree(const std::string &reply);
}
