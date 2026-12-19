// SPDX-License-Identifier: GPL-2.0-or-later
#include "audio-dsp.hpp"
#include <rnnoise.h>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <vector>

namespace {
constexpr double rate = 48000, pi = 3.14159265358979323846;
void require(bool condition, const char *message) {
  if (condition) return;
  std::fprintf(stderr, "Audio DSP test failed: %s\n", message);
  std::exit(1);
}
double highPassGain(double frequency, double cutoff, bool steep) {
  acroclip::dsp::HighPass filter;
  filter.configure(cutoff, steep, rate, 1);
  std::vector<float> samples(static_cast<size_t>(rate * 2));
  for (size_t index = 0; index < samples.size(); ++index) samples[index] = static_cast<float>(0.5 * std::sin(2 * pi * frequency * index / rate));
  float *channels[] = {samples.data()};
  filter.process(channels, 1, samples.size());
  double sum = 0;
  const size_t settled = samples.size() / 2;
  for (size_t index = settled; index < samples.size(); ++index) sum += samples[index] * samples[index];
  return 20 * std::log10(std::sqrt(sum / (samples.size() - settled)) / (0.5 / std::sqrt(2.0)));
}
// A voiced, syllable-shaped signal RNNoise keeps, so its output still lines up with the input.
std::vector<float> voice(size_t frames) {
  std::vector<float> samples(frames);
  for (size_t index = 0; index < frames; ++index) {
    const double time = index / rate, envelope = 0.5 + 0.5 * std::sin(2 * pi * 3 * time);
    double value = 0;
    for (int harmonic = 1; harmonic <= 20; ++harmonic) value += std::sin(2 * pi * 140 * harmonic * time + harmonic) / harmonic;
    samples[index] = static_cast<float>(0.15 * envelope * value);
  }
  return samples;
}
}

int main() {
  require(std::fabs(highPassGain(80, 80, false) + 3.01) < 0.1, "a gentle high-pass is 3 dB down at its cutoff");
  require(std::fabs(highPassGain(80, 80, true) + 3.01) < 0.1, "a steep high-pass is 3 dB down at its cutoff");
  require(std::fabs(highPassGain(2000, 80, true)) < 0.05, "speech passes a high-pass untouched");
  require(highPassGain(20, 80, false) < -22, "a gentle high-pass cuts two octaves down by about 24 dB");
  require(highPassGain(20, 80, true) < -46, "a steep high-pass cuts two octaves down by about 48 dB");

  const auto input = voice(static_cast<size_t>(rate * 2));
  std::vector<float> output(input.size());
  DenoiseState *state = rnnoise_create(nullptr);
  std::vector<float> frame(acroclip::dsp::rnnoiseFrame);
  for (size_t start = 0; start + frame.size() <= input.size(); start += frame.size()) {
    for (size_t index = 0; index < frame.size(); ++index) frame[index] = input[start + index] * 32768.f;
    rnnoise_process_frame(state, frame.data(), frame.data());
    for (size_t index = 0; index < frame.size(); ++index) output[start + index] = frame[index] / 32768.f;
  }
  rnnoise_destroy(state);
  size_t best = 0;
  double bestScore = -1;
  for (size_t lag = 0; lag <= 3 * acroclip::dsp::rnnoiseFrame; ++lag) {
    double score = 0;
    for (size_t index = rate / 2; index + lag < input.size(); ++index) score += input[index] * output[index + lag];
    if (score > bestScore) bestScore = score, best = lag;
  }
  std::printf("RNNoise output trails its input by %zu samples\n", best);
  // RNNoise's input DC filter leads the phase slightly, so the correlation can peak a sample early.
  require(best + 1 >= acroclip::dsp::rnnoiseFrame && best <= acroclip::dsp::rnnoiseFrame + 1, "RNNoise output trails its input by one frame");

  acroclip::dsp::AlignedMix mix;
  std::vector<float> first(input.begin(), input.begin() + acroclip::dsp::rnnoiseFrame), second(input.begin() + acroclip::dsp::rnnoiseFrame, input.begin() + 2 * acroclip::dsp::rnnoiseFrame);
  std::vector<float> wet(acroclip::dsp::rnnoiseFrame, 1.f);
  mix.mix(first.data(), wet.data(), 0);
  mix.mix(second.data(), wet.data(), 0);
  for (size_t index = 0; index < wet.size(); ++index) require(wet[index] == first[index], "zero strength returns the input one frame late");

  const float left[] = {0.5f, -0.25f}, right[] = {0.1f, 0.1f};
  const float *channels[] = {left, right};
  const auto level = acroclip::dsp::measure(channels, 2, 2);
  require(std::fabs(level.peak - 0.5f) < 1e-6f && std::fabs(level.rms - std::sqrt(0.15625f)) < 1e-6f, "levels report the loudest channel");
  std::puts("Audio DSP: high-pass response, RNNoise alignment and level measurement passed");
}
