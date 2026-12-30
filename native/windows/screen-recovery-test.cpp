// SPDX-License-Identifier: GPL-2.0-or-later
#include "screen-recovery.hpp"
#include "graphics-grab.hpp"
#include "screen-pixels.hpp"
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
template <class Duplicable>
Step untilStep(ScreenRecovery &recovery, Time &now, Duplicable &&duplicable) {
  for (int i = 0; i < 400; ++i, now += 250ms)
    if (const auto step = recovery.next(false, false, false, now, duplicable); step != Step::none) return step;
  return Step::none;
}
}
int main() {
  const Time start{};
  {
    // Regression: under a UAC prompt, a long capture switched to graphics capture on the first blank report and never came back.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 2h;
    require(recovery.next(true, false, false, now, yes) == Step::none);
    for (int second = 0; second < 900; ++second)
      require(recovery.next(false, true, false, now += 1s, yes) == Step::none);
    require(recovery.next(false, false, false, now += 250ms, yes) == Step::reopen);
    require(recovery.method() == ScreenMethod::duplication && !recovery.fellBack());
    require(recovery.next(true, false, false, now += 250ms, yes) == Step::none);
    require(recovery.next(false, false, false, now += 250ms, yes) == Step::none);
    now += 1s;
    require(recovery.next(false, false, false, now, yes) == Step::reopen);
  }
  {
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start;
    for (int round = 0; round < 200; ++round) {
      require(recovery.next(true, false, false, now += 250ms, yes) == Step::none);
      require(untilStep(recovery, now, yes) == Step::reopen);
    }
  }
  {
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 1s;
    require(recovery.next(true, false, false, now, no) == Step::none);
    int reopened = 0;
    Step step;
    while ((step = untilStep(recovery, now, no)) == Step::reopen) ++reopened;
    require(step == Step::fallBack && reopened == ScreenRecovery::reopensBeforeFallback);
    require(recovery.fellBack());
    now += 250ms;
    require(untilStep(recovery, now, no) == Step::reopen && recovery.fellBack());
    asked = 0;
    for (int second = 0; second < 600; ++second) require(recovery.next(true, false, false, now += 1s, no) == Step::none);
    require(asked >= 5 && asked <= 8);
    now += ScreenRecovery::returnLimit;
    require(recovery.next(true, false, false, now, yes) == Step::goBack);
    require(recovery.method() == ScreenMethod::duplication && !recovery.fellBack());
  }
  {
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 1s;
    require(recovery.next(true, false, false, now, no) == Step::none);
    while (untilStep(recovery, now, no) != Step::fallBack) {}
    require(recovery.next(false, true, false, now += 1s, yes) == Step::none);
    require(recovery.next(false, false, false, now += 1s, yes) == Step::goBack);
  }
  {
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start;
    require(recovery.next(false, false, false, now += 2999ms, no) == Step::none);
    require(recovery.next(false, false, false, now += 1ms, no) == Step::fallBack);
    asked = 0;
    for (int second = 0; second < 3600; ++second) require(recovery.next(true, false, false, now += 1s, yes) == Step::none);
    require(asked == 0);
    recovery.start(ScreenMethod::duplication, start);
    now = start;
    for (int second = 0; second < 60; ++second) require(recovery.next(false, true, false, now += 1s, no) == Step::none);
    require(recovery.next(false, false, false, now += 1s, no) == Step::reopen && !recovery.fellBack());
  }
  {
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::graphics, start);
    Time now = start;
    asked = 0;
    require(recovery.next(true, false, false, now += 1s, yes) == Step::none);
    require(recovery.next(false, true, false, now += 1s, yes) == Step::none);
    require(recovery.next(false, false, false, now += 1s, yes) == Step::reopen);
    require(untilStep(recovery, now += 250ms, yes) == Step::reopen && !recovery.fellBack() && asked == 0);
    require(recovery.next(true, false, false, now += 1s, yes) == Step::none);
    require(recovery.next(true, true, false, now += 1s, yes) == Step::none);
    require(recovery.next(true, false, false, now += 1s, yes) == Step::none);
    recovery.distrust(now += 1s);
    require(recovery.next(false, false, false, now, yes) == Step::reopen);
    recovery.prefer(ScreenMethod::duplication);
    require(recovery.method() == ScreenMethod::duplication);
  }
  {
    // Regression: a game in exclusive fullscreen ended duplication after every frame, and graphics capture then recorded the desktop behind it.
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 1s;
    require(recovery.next(true, false, false, now, no) == Step::none);
    int reopened = 0;
    for (int second = 0; second < 600; ++second) reopened += recovery.next(false, false, true, now += 1s, no) == Step::reopen;
    require(reopened == 600 && !recovery.fellBack());
    require(recovery.next(true, false, false, now += 1s, no) == Step::none);
    while (untilStep(recovery, now, no) != Step::fallBack) {}
    require(recovery.next(true, false, true, now += 1s, no) == Step::goBack && !recovery.fellBack());
  }
  {
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start;
    while (untilStep(recovery, now, no) != Step::fallBack) {}
    require(recovery.next(true, false, true, now += 1s, yes) == Step::none && recovery.fellBack());
  }
  {
    ScreenRecovery recovery;
    recovery.start(ScreenMethod::duplication, start);
    Time now = start + 1s;
    require(recovery.next(true, false, false, now, yes) == Step::none);
    while (untilStep(recovery, now, no) != Step::fallBack) {}
    const auto untilReturn = [&] {
      const Time fell = now;
      while (recovery.next(true, false, false, now += 250ms, yes) != Step::goBack) require(now - fell < 1h);
      return now - fell;
    };
    const auto first = untilReturn();
    int reopened = 0;
    while (untilStep(recovery, now, yes) == Step::reopen) ++reopened;
    require(reopened == ScreenRecovery::reopensBeforeGivingUpReturn && recovery.fellBack());
    const auto second = untilReturn();
    require(second >= first * 2 - 1s);
    for (int tick = 0; tick < 31; ++tick) require(recovery.next(true, false, false, now += 1s, yes) == Step::none);
    while (untilStep(recovery, now, no) != Step::fallBack) {}
    require(untilReturn() < second);
  }
  {
    ScreenLossLog log;
    Time now = start + 1h;
    require(log.next(0, true, now).empty());
    require(log.next(1, true, now += 250ms) == "Screen duplication ended");
    for (int tick = 0; tick < 8; ++tick) require(log.next(uint64_t(2 + tick), true, now += 250ms).empty());
    require(log.next(9, true, now += 10s) == "Screen duplication ended 9 times in 2000 ms and was opened again");
    require(log.next(9, true, now += 1min).empty());
    require(log.next(9, false, now += 1s) == "The screen has no new picture");
    require(log.next(9, true, now += 1500ms) == "The screen's picture is back after 1500 ms");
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
    watch.reset();
    for (int i = 0; i < 3; ++i) watch.keyframe(400, 320, 180);
    require(!watch.due(now));
  }
  {
    MissingSince hook;
    hook.reset(start);
    require(!hook.missingFor(3s, true, false, start + 2h));
    require(!hook.missingFor(3s, false, false, start + 2h + 1s));
    require(!hook.missingFor(3s, false, true, start + 2h + 30s));
    require(!hook.missingFor(3s, false, false, start + 2h + 33s));
    require(hook.missingFor(3s, false, false, start + 2h + 34s));
  }
  {
    // Regression: at 90 fps on a 240 Hz screen, room for only 80 pictures a second repeated 72 of 387 frames.
    for (const uint32_t refresh : {24, 30, 50, 59, 60, 75, 100, 120, 144, 165, 180, 240, 280, 360, 500})
      for (const uint64_t rate : {24, 30, 60, 120}) {
        const uint64_t frame = 1000000000ULL / rate, refreshNs = 1000000000ULL / refresh;
        const uint64_t interval = uint64_t(grabInterval(refresh, frame)) * 100;
        const uint64_t between = std::max<uint64_t>(1, (interval + refreshNs - 1) / refreshNs) * refreshNs;
        require(between <= std::max(frame / 2, refreshNs));
        require(!interval || interval > refreshNs);
      }
    require(grabInterval(60, 16666667) == 0 && grabInterval(0, 16666667) == 0 && grabInterval(1, 16666667) == 0);
    require(grabInterval(240, 16666667) > 41667 && grabInterval(240, 16666667) < 83333);
  }
  {
    // Regression: only BGRA pictures were read, so the blank RGBA one before every picture of an exclusive game was recorded.
    const auto pixel = [](DXGI_FORMAT format, auto... parts) {
      const std::array data{parts...};
      uint32_t bgra = 0;
      toBgra(format, reinterpret_cast<const uint8_t *>(data.data()), &bgra, 1);
      return bgra;
    };
    const auto half = [](int bits) { return uint16_t(bits); };
    require(comparable(DXGI_FORMAT_R8G8B8A8_UNORM) != DXGI_FORMAT_UNKNOWN && comparable(DXGI_FORMAT_R16G16B16A16_FLOAT) != DXGI_FORMAT_UNKNOWN && comparable(DXGI_FORMAT_B8G8R8A8_TYPELESS) == DXGI_FORMAT_B8G8R8A8_UNORM);
    require(!askedFor(DXGI_FORMAT_R8G8B8A8_UNORM) && askedFor(DXGI_FORMAT_R16G16B16A16_FLOAT) && askedFor(DXGI_FORMAT_B8G8R8A8_UNORM));
    require(pixel(DXGI_FORMAT_R8G8B8A8_UNORM, uint8_t(1), uint8_t(2), uint8_t(3), uint8_t(255)) == 0xFF010203);
    require(pixel(DXGI_FORMAT_B8G8R8A8_UNORM, uint8_t(3), uint8_t(2), uint8_t(1), uint8_t(255)) == 0xFF010203);
    require(pixel(DXGI_FORMAT_R16G16B16A16_FLOAT, half(0), half(0), half(0), half(0x3C00)) == 0xFF000000);
    // White, half as bright as white, and brighter than white.
    require(pixel(DXGI_FORMAT_R16G16B16A16_FLOAT, half(0x3C00), half(0x3800), half(0x4400), half(0x3C00)) == 0xFFFFBCFF);
  }
  std::cout << "Screen loss, security screen, capture method and black picture policy passed\n";
}
