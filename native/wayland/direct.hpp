// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>
#include <memory>
#include <obs.h>
#include <string>
#include <vector>

/**
 * Wayland desktops that let AcroClip list and capture screens and windows
 * itself, so its own source list works like it does on Windows. Desktops
 * without a provider fall back to the screen sharing portal and its picker.
 */
namespace acroclip::wayland {
struct DirectScreen {
  // The connector, such as "DP-1". It survives restarts, unlike a Wayland global.
  std::string id, name;
  // Position in the desktop's logical layout, and size in pixels.
  int x = 0, y = 0, width = 0, height = 0;
};
struct DirectWindow {
  // Identifies this window and never a later one. Fits a JavaScript number.
  uint64_t handle = 0;
  std::string title, appId;
  // Always the window's own process. Windows without a known process are left out.
  uint32_t pid = 0;
  // Zero when the desktop doesn't report a size.
  int width = 0, height = 0;
  bool foreground = false, fullscreen = false;
};
/** One running capture. Destroying it ends the capture and releases the source. */
class DirectCapture {
public:
  virtual ~DirectCapture() = default;
  virtual obs_source_t *source() const = 0;
  /** An image has arrived and the desktop hasn't ended the capture. */
  virtual bool working() const = 0;
  /** Why it isn't working, in the app's words. Empty while it works. */
  virtual std::string message() const = 0;
};
/** Every method is safe on any thread. */
class DirectProvider {
public:
  virtual ~DirectProvider() = default;
  virtual const char *name() const = 0;
  /** Whether windows can be listed and captured too, not only screens. */
  virtual bool capturesWindows() const = 0;
  virtual std::vector<DirectScreen> screens() = 0;
  virtual std::vector<DirectWindow> windows() = 0;
  /** Whether this window still exists and belongs to the process. */
  virtual bool windowAvailable(uint64_t handle, uint32_t pid) = 0;
  /** Throws when the target is gone. The first image arrives later. */
  virtual std::shared_ptr<DirectCapture> openScreen(const std::string &id, int fps) = 0;
  virtual std::shared_ptr<DirectCapture> openWindow(uint64_t handle, int fps) = 0;
};
/** A handle for a desktop's own window identifier, stable for as long as the identifier is. */
uint64_t directHandle(const std::string &identifier);
// Each returns null when this desktop doesn't offer its protocols. Call after
// obs_reset_video and the module loads, and destroy before obs_shutdown.
std::unique_ptr<DirectProvider> connectImageCopy();
std::unique_ptr<DirectProvider> connectPlasma();
} // namespace acroclip::wayland
