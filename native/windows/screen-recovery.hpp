// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <array>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <string>

namespace acroclip::windows {
enum class ScreenMethod { duplication = 1, graphics = 2 };

enum class ScreenStep { none, reopen, fallBack, goBack };

// Desktop duplication stops during UAC, lock screen or mode changes. A graphics capture session opened then can deliver black frames, so duplication is reopened rather than replaced.
// While a game owns the screen, graphics capture shows the desktop behind it, so only duplication will do.
class ScreenRecovery {
public:
  using Clock = std::chrono::steady_clock;
  static constexpr std::chrono::milliseconds firstPicture{3000}, reopenEvery{1000};
  static constexpr int reopensBeforeFallback = 15;
  static constexpr int reopensBeforeGivingUpReturn = 3;
  static constexpr std::chrono::seconds returnEvery{10}, returnLimit{300}, returnSettles{30};

  void start(ScreenMethod method, Clock::time_point now) {
    preferred = current = method;
    delivered = wasCovered = returning = false;
    reopens = 0;
    since = returnAt = now;
    returnDelay = returnEvery;
  }
  void prefer(ScreenMethod method) {
    if (method == preferred) return;
    preferred = current = method;
    delivered = returning = false;
    reopens = 0;
  }
  ScreenMethod method() const { return current; }
  bool fellBack() const { return current != preferred; }
  void distrust(Clock::time_point now) { since = now - firstPicture; }
  template <class Duplicable>
  ScreenStep next(bool picture, bool covered, bool owned, Clock::time_point now, Duplicable &&duplicable) {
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
    if (owned && fellBack() && delivered) return goBack(now);
    if (picture) {
      since = now;
      if (!fellBack()) {
        delivered = true;
        if (returning && now - returnAt < returnSettles) return ScreenStep::none;
        if (returning) returnDelay = returnEvery;
        returning = false;
        reopens = 0;
        return ScreenStep::none;
      }
      reopens = 0;
      // A switch ends the buffered history, so a screen duplication never worked on stays put.
      if (!delivered || now - returnAt < returnDelay) return ScreenStep::none;
      returnAt = now;
      if (duplicable()) return goBack(now);
      waitLonger();
      return ScreenStep::none;
    }
    if (now - since < (delivered && !fellBack() ? reopenEvery : firstPicture)) return ScreenStep::none;
    since = now;
    if (fellBack()) return duplicable() ? goBack(now) : ScreenStep::reopen;
    if (owned) return preferred == ScreenMethod::duplication ? ScreenStep::reopen : ScreenStep::none;
    if (preferred == ScreenMethod::duplication && (!delivered || reopens >= (returning ? reopensBeforeGivingUpReturn : reopensBeforeFallback))) {
      if (returning) waitLonger();
      returning = false;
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
    since = returnAt = now;
    returning = true;
    return ScreenStep::goBack;
  }
  void waitLonger() { returnDelay = std::min(returnDelay * 2, returnLimit); }
  ScreenMethod preferred = ScreenMethod::duplication, current = ScreenMethod::duplication;
  bool delivered = false, wasCovered = false, returning = false;
  int reopens = 0;
  Clock::time_point since{}, returnAt{};
  std::chrono::seconds returnDelay{returnEvery};
};

class ScreenLossLog {
public:
  using Clock = std::chrono::steady_clock;
  static constexpr std::chrono::seconds quiet{10}, repeat{60};
  std::string next(uint64_t losses, bool shown, Clock::time_point now) {
    std::string note;
    if (losses != seen) {
      if (!counted) note = "Screen duplication ended";
      if (!counted) countedAt = now;
      counted += losses - seen;
      seen = losses;
      lossAt = now;
    }
    if (hidden && shown) note = "The screen's picture is back after " + std::to_string(milliseconds(now - hiddenAt)) + " ms";
    else if (!hidden && !shown && wasShown && note.empty()) note = "The screen has no new picture";
    else if (note.empty() && counted > 1 && (now - lossAt >= quiet || now - countedAt >= repeat))
      note = "Screen duplication ended " + std::to_string(counted) + " times in " + std::to_string(milliseconds(lossAt - countedAt)) + " ms and was opened again";
    if (!shown && !hidden) hiddenAt = now;
    hidden = !shown;
    wasShown |= shown;
    if (counted && (now - lossAt >= quiet || now - countedAt >= repeat)) counted = 0;
    return note;
  }
private:
  static long long milliseconds(Clock::duration value) { return std::chrono::duration_cast<std::chrono::milliseconds>(value).count(); }
  uint64_t seen = 0, counted = 0;
  bool hidden = false, wasShown = false;
  Clock::time_point countedAt{}, lossAt{}, hiddenAt{};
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
