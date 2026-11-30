// SPDX-License-Identifier: GPL-2.0-or-later
#include "direct.hpp"

namespace acroclip::wayland {
uint64_t directHandle(const std::string &identifier) {
  uint64_t hash = 14695981039346656037ULL;
  for (const unsigned char byte : identifier)
    hash = (hash ^ byte) * 1099511628211ULL;
  // JavaScript reads handles as numbers, and zero means no window.
  hash &= (1ULL << 53) - 1;
  return hash ? hash : 1;
}
// Replaced by plasma.cpp.
std::unique_ptr<DirectProvider> connectPlasma() { return nullptr; }
} // namespace acroclip::wayland
