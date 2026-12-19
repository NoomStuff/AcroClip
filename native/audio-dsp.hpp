// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <array>
#include <cmath>
#include <cstddef>
#include <vector>

namespace acroclip::dsp {
struct Biquad {
  double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0;
  double z1 = 0, z2 = 0;
  float process(float input) {
    const double output = b0 * input + z1;
    z1 = b1 * input - a1 * output + z2;
    z2 = b2 * input - a2 * output;
    return static_cast<float>(output);
  }
  // Audio EQ Cookbook high-pass, keeping the filter state so a cutoff change does not click.
  void highPass(double frequency, double q, double rate) {
    const double w = 2 * 3.14159265358979323846 * frequency / rate, alpha = std::sin(w) / (2 * q), c = std::cos(w), a0 = 1 + alpha;
    b0 = (1 + c) / 2 / a0;
    b1 = -(1 + c) / a0;
    b2 = b0;
    a1 = -2 * c / a0;
    a2 = (1 - alpha) / a0;
  }
};

// Butterworth high-pass: one section for 12 dB per octave, two for 24.
class HighPass {
public:
  void configure(double frequency, bool steep, double rate, size_t channels) {
    static constexpr std::array<double, 1> gentle{0.70710678118654752};
    static constexpr std::array<double, 2> steepQ{0.54119610014619698, 1.30656296487637653};
    const double *q = steep ? steepQ.data() : gentle.data();
    const size_t count = steep ? steepQ.size() : gentle.size();
    if (sections.size() != channels * count) sections.assign(channels * count, Biquad{});
    stages = count;
    for (size_t channel = 0; channel < channels; ++channel)
      for (size_t stage = 0; stage < count; ++stage) sections[channel * count + stage].highPass(frequency, q[stage], rate);
  }
  void process(float *const *data, size_t channels, size_t frames) {
    for (size_t channel = 0; channel < channels && channel * stages < sections.size(); ++channel) {
      if (!data[channel]) continue;
      for (size_t stage = 0; stage < stages; ++stage) {
        auto &section = sections[channel * stages + stage];
        for (size_t frame = 0; frame < frames; ++frame) data[channel][frame] = section.process(data[channel][frame]);
      }
    }
  }

private:
  std::vector<Biquad> sections;
  size_t stages = 1;
};

constexpr size_t rnnoiseFrame = 480;
// RNNoise returns each frame one frame late, so the dry signal waits a frame before it is mixed back in.
class AlignedMix {
public:
  void mix(const float *dry, float *wet, float strength) {
    const float keep = 1.f - std::clamp(strength, 0.f, 1.f);
    for (size_t index = 0; index < rnnoiseFrame; ++index) wet[index] = wet[index] * (1.f - keep) + previous[index] * keep;
    std::copy(dry, dry + rnnoiseFrame, previous.begin());
  }
  void reset() { previous.fill(0); }

private:
  std::array<float, rnnoiseFrame> previous{};
};

struct Level {
  float peak = 0, rms = 0;
};
inline Level measure(const float *const *data, size_t channels, size_t frames) {
  Level level;
  if (!frames) return level;
  for (size_t channel = 0; channel < channels; ++channel) {
    if (!data[channel]) continue;
    double sum = 0;
    for (size_t frame = 0; frame < frames; ++frame) {
      const float sample = data[channel][frame];
      level.peak = std::max(level.peak, std::fabs(sample));
      sum += static_cast<double>(sample) * sample;
    }
    level.rms = std::max(level.rms, static_cast<float>(std::sqrt(sum / static_cast<double>(frames))));
  }
  return level;
}
}
