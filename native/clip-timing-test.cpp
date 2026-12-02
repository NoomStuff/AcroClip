// SPDX-License-Identifier: GPL-2.0-or-later
#include "clip-timing.hpp"
#include <iostream>
#include <stdexcept>
#include <string>
using acroclip::clipOrigin;
#define require(condition) \
  do { if (!(condition)) throw std::runtime_error("Clip timing assertion failed at line " + std::to_string(__LINE__)); } while (false)
int main() {
  // The regression: 1535 frames into a session, the video track was written one frame late.
  require(clipOrigin(1535, 60, 60) == 1535);
  for (const int64_t fps : {24, 30, 60, 120, 144, 165, 240})
    for (int64_t frame = 0; frame < fps * 30; frame++) {
      // A track in frame ticks starts at exactly zero.
      require(clipOrigin(frame, fps, fps) == frame);
      // Audio keeps its distance to the first frame to within a sample, never a negative one.
      const int64_t audio = clipOrigin(frame, fps, 48000);
      require(audio * fps <= frame * 48000 && (audio + 1) * fps > frame * 48000);
    }
  // A session that has run for a month still fits.
  require(clipOrigin(240LL * 86400 * 31, 240, 48000) == 48000LL * 86400 * 31);
  std::cout << "Clip timing: every track of a clip keeps its place next to the first frame\n";
}
