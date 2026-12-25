// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "wayland/direct.hpp"
#include <cstdint>
#include <json.hpp>
#include <memory>
#include <mutex>
#include <string>
#include <vector>
#include <xcb/xcb.h>

extern xcb_connection_t *candidateConnection;
extern std::mutex xcbMutex;
extern std::unique_ptr<acroclip::wayland::DirectProvider> direct;
std::vector<uint8_t> property(xcb_window_t window, const char *name);
uint32_t cardinal(xcb_window_t window, const char *name);
std::string windowText(xcb_window_t window, const char *name);
bool x11Available(uintptr_t window, uint32_t pid, bool requireVisible = true);
struct X11Area {
  int x = 0, y = 0, width = 0, height = 0;
};
// The X server refuses to read an area that reaches past the desktop, as when a game lowered the resolution.
bool x11Readable(const X11Area &area);
bool directWindows();
bool windowAvailable(uintptr_t window, uint32_t pid, bool requireVisible = true);
nlohmann::json captureCandidates();
