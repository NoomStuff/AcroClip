// SPDX-License-Identifier: GPL-2.0-or-later
#include "clip-timing.hpp"
#include <iostream>
#include <stdexcept>
#include <string>
using acroclip::clipOrigin;
using acroclip::gapTicks;
#define require(condition) \
  do { if (!(condition)) throw std::runtime_error("Clip timing assertion failed at line " + std::to_string(__LINE__)); } while (false)
int main() {
  require(clipOrigin(1535, 60, 60) == 1535);
  for (const int64_t fps : {24, 30, 60, 120, 144, 165, 240})
    for (int64_t frame = 0; frame < fps * 30; frame++) {
      require(clipOrigin(frame, fps, fps) == frame);
      const int64_t audio = clipOrigin(frame, fps, 48000);
      require(audio * fps <= frame * 48000 && (audio + 1) * fps > frame * 48000);
    }
  require(clipOrigin(240LL * 86400 * 31, 240, 48000) == 48000LL * 86400 * 31);
  require(gapTicks(0, 1, 60, 1, 48000) == 0);
  for (const int64_t fps : {24, 30, 60, 120, 144, 165, 240}) {
    require(gapTicks(7, 1, fps, 1, fps) == 7);
    require(gapTicks(fps * 90, 1, fps, 1, 48000) == 48000 * 90);
  }
  require(gapTicks(10, 1001, 60000, 1, 60000) == 10010);
  std::cout << "Clip timing: every track of a clip keeps its place next to the first frame, and gaps cut whole frames\n";
}
