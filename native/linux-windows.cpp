// SPDX-License-Identifier: GPL-2.0-or-later
#include "linux-windows.hpp"
#include "linux-process.hpp"
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <filesystem>

// Separate XCB connections keep the process-wide Xlib error handler untouched when a captured window vanishes.
xcb_connection_t *candidateConnection = nullptr;
std::mutex xcbMutex;
xcb_atom_t atom(const char *name) {
  auto *reply = xcb_intern_atom_reply(
      candidateConnection,
      xcb_intern_atom(candidateConnection, 0, uint16_t(strlen(name)), name),
      nullptr);
  xcb_atom_t value = reply ? reply->atom : XCB_ATOM_NONE;
  free(reply);
  return value;
}
std::vector<uint8_t> property(xcb_window_t window, const char *name) {
  auto *reply = xcb_get_property_reply(
      candidateConnection,
      xcb_get_property(candidateConnection, 0, window, atom(name),
                       XCB_GET_PROPERTY_TYPE_ANY, 0, 4096),
      nullptr);
  std::vector<uint8_t> result;
  if (reply) {
    auto *data = static_cast<uint8_t *>(xcb_get_property_value(reply));
    result.assign(data, data + xcb_get_property_value_length(reply));
  }
  free(reply);
  return result;
}
uint32_t cardinal(xcb_window_t window, const char *name) {
  auto bytes = property(window, name);
  uint32_t value = 0;
  if (bytes.size() >= 4)
    memcpy(&value, bytes.data(), 4);
  return value;
}
std::string windowText(xcb_window_t window, const char *name) {
  auto bytes = property(window, name);
  if (bytes.empty())
    return {};
  auto end = std::find(bytes.begin(), bytes.end(), uint8_t(0));
  return std::string(bytes.begin(), end);
}
bool x11Available(uintptr_t window, uint32_t pid, bool requireVisible) {
  std::lock_guard<std::mutex> lock(xcbMutex);
  if (!candidateConnection || xcb_connection_has_error(candidateConnection))
    return false;
  if (!window)
    return true;
  auto *reply = xcb_get_window_attributes_reply(
      candidateConnection,
      xcb_get_window_attributes(candidateConnection, uint32_t(window)),
      nullptr);
  bool available =
      reply &&
      (!requireVisible || reply->map_state == XCB_MAP_STATE_VIEWABLE) &&
      (!pid || cardinal(uint32_t(window), "_NET_WM_PID") == pid);
  free(reply);
  return available;
}
bool x11Readable(const X11Area &area) {
  std::lock_guard<std::mutex> lock(xcbMutex);
  if (!candidateConnection || xcb_connection_has_error(candidateConnection))
    return false;
  const auto root = xcb_setup_roots_iterator(xcb_get_setup(candidateConnection)).data->root;
  auto *reply = xcb_get_geometry_reply(candidateConnection, xcb_get_geometry(candidateConnection, root), nullptr);
  const bool readable = reply && area.x + area.width <= reply->width && area.y + area.height <= reply->height;
  free(reply);
  return readable;
}
nlohmann::json linuxCandidate(uint64_t window, const std::string &name,
                              uint32_t pid, bool foreground, bool fullscreen) {
  std::error_code error;
  auto executable = std::filesystem::read_symlink(
      "/proc/" + std::to_string(pid) + "/exe", error);
  if (error)
    return nullptr;
  nlohmann::json candidate = {
      {"id", "window:" + std::to_string(window) + ":0"},
      {"name", name},
      {"executable", executable.string()},
      {"pid", pid},
      {"foreground", foreground},
      {"fullscreen", fullscreen}};
  auto arguments = linuxProcessArguments(pid, executable);
  if (!arguments.empty()) {
    try {
      nlohmann::json(arguments).dump();
      candidate["arguments"] = arguments;
    } catch (const nlohmann::json::exception &) {
    }
  }
  if (auto image = wineProcessImage(pid, executable)) {
    candidate["executable"] = image->executable.string();
    candidate["runtime"] = "wine";
    candidate["runtimeExecutable"] = image->runtimeExecutable.string();
  }
  return candidate;
}
std::unique_ptr<acroclip::wayland::DirectProvider> direct;
bool directWindows() { return direct && direct->capturesWindows(); }
bool windowAvailable(uintptr_t window, uint32_t pid, bool requireVisible) {
  if (window && directWindows())
    return direct->windowAvailable(window, pid);
  return x11Available(window, pid, requireVisible);
}
nlohmann::json captureCandidates() {
  if (directWindows()) {
    nlohmann::json result = nlohmann::json::array();
    for (const auto &window : direct->windows()) {
      auto candidate = linuxCandidate(window.handle, window.title, window.pid,
                                      window.foreground, window.fullscreen);
      if (candidate.is_null())
        continue;
      candidate["desktopId"] = window.appId;
      if (window.width > 0 && window.height > 0)
        candidate["pixelSize"] = {{"width", window.width},
                                  {"height", window.height}};
      result.push_back(std::move(candidate));
    }
    return result;
  }
  std::lock_guard<std::mutex> lock(xcbMutex);
  nlohmann::json result = nlohmann::json::array();
  if (!candidateConnection || xcb_connection_has_error(candidateConnection) ||
      !xcb_get_setup(candidateConnection))
    return result;
  auto roots = xcb_setup_roots_iterator(xcb_get_setup(candidateConnection));
  for (; roots.rem; xcb_screen_next(&roots)) {
    auto *screen = roots.data;
    auto bytes = property(screen->root, "_NET_CLIENT_LIST");
    std::vector<xcb_window_t> windows(bytes.size() / 4);
    if (!windows.empty())
      memcpy(windows.data(), bytes.data(), windows.size() * 4);
    if (windows.empty()) {
      auto *tree = xcb_query_tree_reply(
          candidateConnection,
          xcb_query_tree(candidateConnection, screen->root), nullptr);
      if (tree)
        windows.assign(xcb_query_tree_children(tree),
                       xcb_query_tree_children(tree) +
                           xcb_query_tree_children_length(tree));
      free(tree);
    }
    auto foreground = cardinal(screen->root, "_NET_ACTIVE_WINDOW");
    for (auto window : windows) {
      auto *attrs = xcb_get_window_attributes_reply(
          candidateConnection,
          xcb_get_window_attributes(candidateConnection, window), nullptr);
      bool visible = attrs && attrs->map_state == XCB_MAP_STATE_VIEWABLE &&
                     !attrs->override_redirect;
      free(attrs);
      if (!visible)
        continue;
      auto name = windowText(window, "_NET_WM_NAME");
      if (name.empty())
        name = windowText(window, "WM_NAME");
      auto pid = cardinal(window, "_NET_WM_PID");
      if (!pid || name.empty())
        continue;
      auto *geometry = xcb_get_geometry_reply(
          candidateConnection, xcb_get_geometry(candidateConnection, window),
          nullptr);
      auto *position = xcb_translate_coordinates_reply(
          candidateConnection,
          xcb_translate_coordinates(candidateConnection, window, screen->root,
                                    0, 0),
          nullptr);
      bool fullscreen = geometry && position && position->dst_x <= 0 &&
                        position->dst_y <= 0 &&
                        geometry->width >= screen->width_in_pixels &&
                        geometry->height >= screen->height_in_pixels;
      free(geometry);
      free(position);
      auto candidate = linuxCandidate(window, name, pid, foreground == window,
                                      fullscreen);
      if (candidate.is_null())
        continue;
      const auto klass = property(window, "WM_CLASS");
      const auto split = std::find(klass.begin(), klass.end(), uint8_t(0));
      if (split != klass.end()) {
        const std::string value(split + 1, std::find(split + 1, klass.end(), uint8_t(0)));
        if (std::all_of(value.begin(), value.end(), [](char c) { return c > 0x20 && c < 0x7f; }))
          candidate["desktopId"] = value;
      }
      result.push_back(std::move(candidate));
    }
  }
  return result;
}
