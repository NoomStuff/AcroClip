// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>
#include <memory>
#include <obs.h>
#include <string>
#include <vector>

namespace acroclip::wayland {
struct DirectScreen {
  // The connector, such as "DP-1". It survives restarts, unlike a Wayland global.
  std::string id, name;
  int x = 0, y = 0, width = 0, height = 0;
};
struct DirectWindow {
  // Identifies this window and never a later one. Fits a JavaScript number.
  uint64_t handle = 0;
  std::string title, appId;
  uint32_t pid = 0;
  int width = 0, height = 0;
  bool foreground = false, fullscreen = false;
};
class DirectCapture {
public:
  virtual ~DirectCapture() = default;
  virtual obs_source_t *source() const = 0;
  virtual bool working() const = 0;
  virtual std::string message() const = 0;
};
class DirectProvider {
public:
  virtual ~DirectProvider() = default;
  virtual const char *name() const = 0;
  virtual bool capturesWindows() const = 0;
  virtual std::vector<DirectScreen> screens() = 0;
  virtual std::vector<DirectWindow> windows() = 0;
  virtual bool windowAvailable(uint64_t handle, uint32_t pid) = 0;
  virtual std::shared_ptr<DirectCapture> openScreen(const std::string &id, int fps) = 0;
  virtual std::shared_ptr<DirectCapture> openWindow(uint64_t handle, int fps) = 0;
};
uint64_t directHandle(const std::string &identifier);
// Each returns null when this desktop doesn't offer its protocols. Call after
// obs_reset_video and the module loads, and destroy before obs_shutdown.
std::unique_ptr<DirectProvider> connectImageCopy();
std::unique_ptr<DirectProvider> connectPlasma();
} // namespace acroclip::wayland
