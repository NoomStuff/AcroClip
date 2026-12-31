// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <dxgiformat.h>
#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <vector>

namespace acroclip::windows {
inline constexpr std::array screenFormats{DXGI_FORMAT_R16G16B16A16_FLOAT, DXGI_FORMAT_B8G8R8A8_UNORM};
inline bool askedFor(DXGI_FORMAT format) { return std::find(screenFormats.begin(), screenFormats.end(), format) != screenFormats.end(); }
// Whichever format Windows hands a picture over in, its pixels are compared as 8 bit BGRA.
inline uint8_t halfToByte(uint16_t half) {
  static const auto bytes = [] {
    std::vector<uint8_t> all(1 << 16);
    for (std::size_t bits = 0; bits < all.size(); ++bits) {
      const int exponent = int(bits >> 10 & 31), fraction = int(bits & 1023);
      const double size = exponent ? std::ldexp(1024 + fraction, exponent - 25) : std::ldexp(fraction, -24);
      const double linear = bits >> 15 ? 0 : std::min(size, 1.);
      all[bits] = uint8_t(std::lround(255 * (linear <= .0031308 ? 12.92 * linear : 1.055 * std::pow(linear, 1 / 2.4) - .055)));
    }
    return all;
  }();
  return bytes[half];
}
inline DXGI_FORMAT comparable(DXGI_FORMAT format) {
  switch (format) {
    case DXGI_FORMAT_B8G8R8A8_UNORM:
    case DXGI_FORMAT_B8G8R8A8_TYPELESS: return DXGI_FORMAT_B8G8R8A8_UNORM;
    case DXGI_FORMAT_R8G8B8A8_UNORM:
    case DXGI_FORMAT_R8G8B8A8_TYPELESS: return DXGI_FORMAT_R8G8B8A8_UNORM;
    case DXGI_FORMAT_R16G16B16A16_FLOAT: return DXGI_FORMAT_R16G16B16A16_FLOAT;
    default: return DXGI_FORMAT_UNKNOWN;
  }
}
inline void toBgra(DXGI_FORMAT format, const uint8_t *from, uint32_t *to, std::size_t count) {
  if (format == DXGI_FORMAT_B8G8R8A8_UNORM) {
    std::memcpy(to, from, count * 4);
  } else if (format == DXGI_FORMAT_R8G8B8A8_UNORM) {
    for (std::size_t i = 0; i < count; ++i, from += 4) to[i] = uint32_t(from[3]) << 24 | uint32_t(from[0]) << 16 | uint32_t(from[1]) << 8 | from[2];
  } else {
    for (std::size_t i = 0; i < count; ++i, from += 8) {
      uint16_t half[4];
      std::memcpy(half, from, sizeof half);
      to[i] = 0xFF000000 | uint32_t(halfToByte(half[0])) << 16 | uint32_t(halfToByte(half[1])) << 8 | halfToByte(half[2]);
    }
  }
}
}
