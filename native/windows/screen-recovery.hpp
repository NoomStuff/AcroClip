// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>

namespace acroclip::windows {
enum class ScreenMethod { duplication = 1, graphics = 2 };

enum class ScreenStep { none, reopen, fallBack, goBack };

// Desktop duplication stops during UAC, lock screen or mode changes. A graphics capture session opened then can deliver black frames, so duplication is reopened rather than replaced.
class ScreenRecovery {
public:
  using Clock = std::chrono::steady_clock;
  static constexpr std::chrono::milliseconds firstPicture{3000}, reopenEvery{1000};
  static constexpr int reopensBeforeFallback = 15;
  static constexpr std::chrono::seconds returnEvery{10}, returnLimit{300};

  void start(ScreenMethod method, Clock::time_point now) {
    preferred = current = method;
    delivered = wasCovered = false;
    reopens = 0;
    since = returnAt = now;
    returnDelay = returnEvery;
  }
  void prefer(ScreenMethod method) {
    if (method == preferred) return;
    preferred = current = method;
    delivered = false;
    reopens = 0;
  }
  ScreenMethod method() const { return current; }
  bool fellBack() const { return current != preferred; }
  void distrust(Clock::time_point now) { since = now - firstPicture; }
  template <class Duplicable>
  ScreenStep next(bool picture, bool covered, Clock::time_point now, Duplicable &&duplicable) {
    if (covered) {
      wasCovered = true;
      return ScreenStep::none;
    }
    if (wasCovered) {
      wasCovered = false;
      reopens = 0;
      if (!picture) {
        since = now;
        return fellBack() && duplicable() ? goBack(now) : ScreenStep::reopen;
      }
    }
    if (picture) {
      since = now;
      reopens = 0;
      if (!fellBack()) {
        delivered = true;
        return ScreenStep::none;
      }
      // A switch ends the buffered history, so a screen duplication never worked on stays put.
      if (!delivered || now - returnAt < returnDelay) return ScreenStep::none;
      returnAt = now;
      if (duplicable()) return goBack(now);
      returnDelay = std::min(returnDelay * 2, std::chrono::duration_cast<std::chrono::seconds>(returnLimit));
      return ScreenStep::none;
    }
    if (now - since < (delivered && !fellBack() ? reopenEvery : firstPicture)) return ScreenStep::none;
    since = now;
    if (fellBack()) return duplicable() ? goBack(now) : ScreenStep::reopen;
    if (preferred == ScreenMethod::duplication && (!delivered || reopens >= reopensBeforeFallback)) {
      current = ScreenMethod::graphics;
      reopens = 0;
      returnAt = now;
      return ScreenStep::fallBack;
    }
    ++reopens;
    return ScreenStep::reopen;
  }
private:
  ScreenStep goBack(Clock::time_point now) {
    current = preferred;
    reopens = 0;
    since = now;
    returnDelay = returnEvery;
    return ScreenStep::goBack;
  }
  ScreenMethod preferred = ScreenMethod::duplication, current = ScreenMethod::duplication;
  bool delivered = false, wasCovered = false;
  int reopens = 0;
  Clock::time_point since{}, returnAt{};
  std::chrono::seconds returnDelay{returnEvery};
};

struct PictureSamples {
  static constexpr int side = 16;
  int lit = 0, bright = 0;
  void add(uint8_t a, uint8_t b, uint8_t c) {
    const int level = std::max({int(a), int(b), int(c)});
    lit += level > 24;
    bright += level > 40;
  }
  bool black() const { return lit <= 2; }
  bool plainlyLit() const { return bright >= 8; }
};

// Black 1080p keyframes cost about 1.5 bits per macroblock, a still desktop over 250, so keyframe size flags possibly black video cheaply.
class BlackWatch {
public:
  using Clock = std::chrono::steady_clock;
  static constexpr std::chrono::seconds first{2}, limit{30};
  void reset() {
    tiny = 0;
    delay = first;
    lookAt = {};
  }
  void keyframe(std::size_t bytes, int width, int height) {
    const double blocks = double((width + 15) / 16) * double((height + 15) / 16);
    if (double(bytes) * 8. < blocks * 4.) {
      if (tiny < 1000) ++tiny;
    } else reset();
  }
  bool due(Clock::time_point now) {
    if (tiny < 2 || now < lookAt) return false;
    lookAt = now + delay;
    delay = std::min(delay * 2, limit);
    return true;
  }
private:
  int tiny = 0;
  std::chrono::seconds delay{first};
  Clock::time_point lookAt{};
};

class MissingSince {
public:
  using Clock = std::chrono::steady_clock;
  void reset(Clock::time_point now) { since = now; }
  bool missingFor(std::chrono::milliseconds limit, bool present, bool held, Clock::time_point now) {
    if (present || held) since = now;
    return now - since > limit;
  }
private:
  Clock::time_point since{};
};
}
