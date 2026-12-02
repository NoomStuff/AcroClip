// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <cstdint>

namespace acroclip {

// MP4 stores each track's start in movie ticks, 1 ms by default. Two clips of one session then
// round their audio starts apart, and extending one with the other finds tracks that disagree.
inline constexpr const char *mp4MuxerSettings = "movie_timescale=48000";

// Where a clip's first video frame sits in a track's own ticks. Computed from the frame number:
// packet times in microseconds are already rounded down, so a 60 fps frame converted back from
// them lands one frame early unless its number divides by three.
inline int64_t clipOrigin(int64_t frame, int64_t frameTicksPerSecond,
                          int64_t trackTicksPerSecond) {
  const int64_t whole = frame / frameTicksPerSecond;
  const int64_t rest = frame % frameTicksPerSecond;
  return whole * trackTicksPerSecond +
         rest * trackTicksPerSecond / frameTicksPerSecond;
}

} // namespace acroclip
