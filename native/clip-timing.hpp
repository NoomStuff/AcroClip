// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <cstdint>

namespace acroclip {

// The default 1 ms movie timescale makes tracks from one session disagree when clips are joined.
inline constexpr const char *mp4MuxerSettings = "movie_timescale=48000";

// Derive from the frame number: microsecond packet times round down, so 60 fps frames land early unless divisible by three.
inline int64_t clipOrigin(int64_t frame, int64_t frameTicksPerSecond,
                          int64_t trackTicksPerSecond) {
  const int64_t whole = frame / frameTicksPerSecond;
  const int64_t rest = frame % frameTicksPerSecond;
  return whole * trackTicksPerSecond +
         rest * trackTicksPerSecond / frameTicksPerSecond;
}

} // namespace acroclip
