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

// Cut video frames, converted to a track's ticks through the video timebase so a video track moves by whole frames.
inline int64_t gapTicks(int64_t frames, int64_t videoNum, int64_t videoDen, int64_t trackNum, int64_t trackDen) {
  const int64_t num = (videoNum ? videoNum : 1) * trackDen;
  const int64_t den = videoDen * (trackNum ? trackNum : 1);
  return frames && den ? (frames * num + den / 2) / den : 0;
}

} // namespace acroclip
