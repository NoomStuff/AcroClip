// SPDX-License-Identifier: GPL-3.0-or-later
#pragma once
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <optional>
#include <stdexcept>
namespace acroclip {
struct RecordingSize { int width, height; };
inline RecordingSize fitRecordingSize(RecordingSize requested, RecordingSize source) {
  if (source.width <= 0 || source.height <= 0) return requested;
  double scale = std::min({1.0, double(requested.width) / source.width, double(requested.height) / source.height});
  RecordingSize result{int(std::floor(source.width * scale / 2)) * 2, int(std::floor(source.height * scale / 2)) * 2};
  if (result.width < 64 || result.height < 64) throw std::runtime_error("The source is too small for a recording preset. Use a source at least 64 pixels in each output dimension");
  return result;
}
inline RecordingSize fitResolutionLimit(RecordingSize source, int limit, bool application) {
  if(source.width<=0 || source.height<=0)return {0,0};
  const double scale=application || limit==0 ? 1.0 : std::min(1.0,double(limit)/std::min(source.width,source.height));
  RecordingSize result{int(std::floor(source.width*scale/2))*2,int(std::floor(source.height*scale/2))*2};
  if(result.width<64 || result.height<64 || result.width>7680 || result.height>4320)throw std::runtime_error("The source resolution is outside the supported recorder size");
  return result;
}
/** The size to switch a running recording to, when `measure` finds the source at least a quarter bigger and still recordable. */
template <typename Measure> std::optional<RecordingSize> grownRecordingSize(RecordingSize current, Measure measure) try {
  const RecordingSize next = measure();
  if (int64_t(next.width) * next.height * 4 < int64_t(current.width) * current.height * 5) return std::nullopt;
  return next;
} catch (const std::exception &) {
  return std::nullopt;
}
struct ScreenRect { long left, top, right, bottom; };
// Electron rounds scaled display bounds, so fractional scales like 121% can land a pixel or two off the monitor.
constexpr long screenRectTolerance = 4;
template <typename Rects> int matchScreenRect(const ScreenRect &wanted, const Rects &monitors) {
  int best = -1;
  long bestDistance = 0;
  int index = 0;
  for (const ScreenRect &monitor : monitors) {
    const long edges[] = {monitor.left - wanted.left, monitor.top - wanted.top, monitor.right - wanted.right, monitor.bottom - wanted.bottom};
    long distance = 0;
    bool within = true;
    for (long edge : edges) {
      within = within && std::labs(edge) <= screenRectTolerance;
      distance += std::labs(edge);
    }
    if (within && (best < 0 || distance < bestDistance)) {
      best = index;
      bestDistance = distance;
    }
    index++;
  }
  return best;
}

}
