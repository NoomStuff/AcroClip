// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>
#include <filesystem>
#include <optional>
struct WindowsProcessImage {
  std::filesystem::path executable;
  std::filesystem::path runtimeExecutable;
};
// Only a Wine loader's leading PE executable qualifies, since later .exe arguments could misclassify other apps.
std::optional<WindowsProcessImage>
wineProcessImage(uint32_t pid, const std::filesystem::path &runtime);
// Truncated cmdlines would match the wrong catalog entries, so oversized ones are omitted.
std::string linuxProcessArguments(uint32_t pid,
                                  const std::filesystem::path &runtime);
