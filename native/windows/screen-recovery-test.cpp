// SPDX-License-Identifier: GPL-2.0-or-later
#include "screen-recovery.hpp"
#include <iostream>
#include <stdexcept>
#include <string>
using namespace std::chrono_literals;
using namespace acroclip::windows;
#define require(condition) \
  do { if (!(condition)) throw std::runtime_error("Screen recovery assertion failed at line " + std::to_string(__LINE__)); } while (false)
using Step = ScreenStep;
using Time = ScreenRecovery::Clock::time_point;
namespace {
int asked = 0;
const auto yes = [] { ++asked; return true; };
const auto no = [] { ++asked; return false; };
/** Runs the capture without a picture and returns the first step other than waiting. */
template <class Duplicable>
Step untilStep(ScreenRecovery &recovery, Time &now, Duplicable &&duplicable) {
  for (int i = 0; i < 400; ++i, now += 250ms)
    if (const auto step = recovery.next(false, false, now, duplicable); step != Step::none) return step;
  return Step::none;
}
}
int main() {
  const Time start{};
  {
    // The regression: a UAC prompt over a capture that had run for hours switched it to graphics
    // capture on the first report without a picture, and it never came back.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 2h;
    require(recovery.next(true, false, now, yes) == Step::none);
    for (int second = 0; second < 900; ++second)
      require(recovery.next(false, true, now += 1s, yes) == Step::none);
    require(recovery.next(false, false, now += 250ms, yes) == Step::reopen);
    require(recovery.method() == ScreenMethod::duplication && !recovery.fellBack());
    require(recovery.next(true, false, now += 250ms, yes) == Step::none);
    // Lost without a security screen, such as a mode change: opened again within a second or so.
    require(recovery.next(false, false, now += 250ms, yes) == Step::none);
    now += 1s;
    require(recovery.next(false, false, now, yes) == Step::reopen);
  }
  {
    // A picture that comes and goes keeps duplication, since each return starts the count over.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start;
    for (int round = 0; round < 200; ++round) {
      require(recovery.next(true, false, now += 250ms, yes) == Step::none);
      require(untilStep(recovery, now, yes) == Step::reopen);
    }
  }
  {
    // Duplication that worked and stays lost gives way eventually, then returns once it works.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 1s;
    require(recovery.next(true, false, now, no) == Step::none);
    int reopened = 0;
    Step step;
    while ((step = untilStep(recovery, now, no)) == Step::reopen) ++reopened;
    require(step == Step::fallBack && reopened == ScreenRecovery::reopensBeforeFallback);
    require(recovery.fellBack());
    // Without a picture graphics capture reopens too, and duplication is tried first each time.
    now += 250ms;
    require(untilStep(recovery, now, no) == Step::reopen && recovery.fellBack());
    // With a picture, duplication is tried less and less often.
    asked = 0;
    for (int second = 0; second < 600; ++second) require(recovery.next(true, false, now += 1s, no) == Step::none);
    require(asked >= 5 && asked <= 8);
    now += ScreenRecovery::returnLimit;
    require(recovery.next(true, false, now, yes) == Step::goBack);
    require(recovery.method() == ScreenMethod::duplication && !recovery.fellBack());
  }
  {
    // A graphics capture opened under a security screen goes back the moment it ends.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 1s;
    require(recovery.next(true, false, now, no) == Step::none);
    while (untilStep(recovery, now, no) != Step::fallBack) {}
    require(recovery.next(false, true, now += 1s, yes) == Step::none);
    require(recovery.next(false, false, now += 1s, yes) == Step::goBack);
  }
  {
    // A screen duplication never worked on falls back after three seconds, as before, and a good
    // graphics capture is then left alone.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start;
    require(recovery.next(false, false, now += 2999ms, no) == Step::none);
    require(recovery.next(false, false, now += 1ms, no) == Step::fallBack);
    asked = 0;
    for (int second = 0; second < 3600; ++second) require(recovery.next(true, false, now += 1s, yes) == Step::none);
    require(asked == 0);
    // Time under a security screen at login doesn't count toward those three seconds.
    recovery.start(ScreenMethod::duplication, start);
    now = start;
    for (int second = 0; second < 60; ++second) require(recovery.next(false, true, now += 1s, no) == Step::none);
    require(recovery.next(false, false, now += 1s, no) == Step::reopen && !recovery.fellBack());
  }
  {
    // A screen on another adapter only has graphics capture. It reopens and never asks for duplication.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::graphics, start);
    Time now = start;
    asked = 0;
    require(recovery.next(true, false, now += 1s, yes) == Step::none);
    require(recovery.next(false, true, now += 1s, yes) == Step::none);
    require(recovery.next(false, false, now += 1s, yes) == Step::reopen);
    require(untilStep(recovery, now += 250ms, yes) == Step::reopen && !recovery.fellBack() && asked == 0);
    // A session that kept its picture through the security screen isn't interrupted.
    require(recovery.next(true, false, now += 1s, yes) == Step::none);
    require(recovery.next(true, true, now += 1s, yes) == Step::none);
    require(recovery.next(true, false, now += 1s, yes) == Step::none);
    // A false black picture is replaced at once.
    recovery.distrust(now += 1s);
    require(recovery.next(false, false, now, yes) == Step::reopen);
    recovery.prefer(ScreenMethod::duplication);
    require(recovery.method() == ScreenMethod::duplication);
  }
  {
    PictureSamples black, pointer, text, desktop;
    for (int i = 0; i < 256; ++i) {
      black.add(0, 0, 0);
      pointer.add(i < 2 ? 255 : 4, 0, 0);
      text.add(0, i < 5 ? 255 : 0, 0);
      desktop.add(0, 0, i % 4 ? 60 : 10);
    }
    require(black.black() && !black.plainlyLit());
    require(pointer.black());
    // Neither black nor plainly lit, so a nearly black screen never contradicts a capture.
    require(!text.black() && !text.plainlyLit());
    require(!desktop.black() && desktop.plainlyLit());
  }
  {
    // Sizes from real 1080p clips: 1,501 to 1,994 bytes black, 270,909 for a still desktop.
    BlackWatch watch;
    Time now = start + 1h;
    watch.keyframe(1501, 1920, 1080);
    require(!watch.due(now));
    watch.keyframe(1994, 1920, 1080);
    require(watch.due(now) && !watch.due(now + 1999ms) && watch.due(now + 2s));
    int looks = 0;
    for (int second = 0; second < 600; ++second) {
      watch.keyframe(1501, 1920, 1080);
      looks += watch.due(now += 1s);
    }
    require(looks >= 18 && looks <= 24);
    watch.keyframe(270909, 1920, 1080);
    require(!watch.due(now += 1h));
    // The smallest recording still tells a picture from black.
    watch.reset();
    for (int i = 0; i < 3; ++i) watch.keyframe(400, 320, 180);
    require(!watch.due(now));
  }
  {
    // A game hook lost for a moment after hours of capture used to count as lost since the start.
    MissingSince hook;
    hook.reset(start);
    require(!hook.missingFor(3s, true, false, start + 2h));
    require(!hook.missingFor(3s, false, false, start + 2h + 1s));
    require(!hook.missingFor(3s, false, true, start + 2h + 30s));
    require(!hook.missingFor(3s, false, false, start + 2h + 33s));
    require(hook.missingFor(3s, false, false, start + 2h + 34s));
  }
  std::cout << "Screen loss, security screen, capture method and black picture policy passed\n";
}
