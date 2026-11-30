// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>
#include <map>
#include <string>

/**
 * What ext-foreign-toplevel-list leaves out: which process owns a window, and
 * whether it's focused or fullscreen. Hyprland and Sway answer over their own
 * sockets and name each window with the same identifier the protocol uses.
 */
namespace acroclip::wayland {
struct CompositorWindow {
  uint32_t pid = 0;
  bool foreground = false, fullscreen = false;
};
/** Whether this desktop can answer at all. */
bool compositorWindowsAvailable();
/** By toplevel identifier. Empty when the desktop didn't answer. */
std::map<std::string, CompositorWindow> compositorWindows();
// The parsers on their own, for tests.
std::map<std::string, CompositorWindow> parseHyprlandClients(const std::string &reply);
std::map<std::string, CompositorWindow> parseSwayTree(const std::string &reply);
} // namespace acroclip::wayland
