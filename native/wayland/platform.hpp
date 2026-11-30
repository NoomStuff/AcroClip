// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <memory>
#include <obs.h>
#include <string>

namespace acroclip::wayland {
bool requested();
bool enabled();
// Must precede obs_startup. Keep this object alive through obs_shutdown.
class Platform {
public:
  Platform();
  ~Platform();
  Platform(const Platform &) = delete;
  Platform &operator=(const Platform &) = delete;
};
void loadModule(const std::string &file, const std::string &data);
/** What the portal can share: 1 for screens, 2 for windows. */
uint32_t sharedTypes();
struct Health {
  bool authorized = false, closed = false, failed = false, valid = false;
  int state = 0;
  bool working() const;
  /** Delivers images once something shows it. Its stream pauses while nothing does. */
  bool usable() const { return authorized && valid && !closed && !failed; }
  std::string message(bool window) const;
};
class Capture {
public:
  Capture(obs_source_t *source, bool window);
  ~Capture();
  obs_source_t *source() const;
  bool window() const { return ofWindow; }
  Health health() const;
  // The portal's latest restore token, empty until the user has chosen.
  std::string restoreToken() const;
  void closeSession();

private:
  obs_source_t *value;
  const bool ofWindow;
};
// A restore token from an earlier session lets the portal skip its picker.
std::shared_ptr<Capture> createPortal(bool window, const std::string &restoreToken);
} // namespace acroclip::wayland
