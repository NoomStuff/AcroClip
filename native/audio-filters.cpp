// SPDX-License-Identifier: GPL-2.0-or-later
#include "audio-filters.hpp"
#include "audio-dsp.hpp"
#include <obs-module.h>
#include <rnnoise.h>
#include <util/platform.h>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <mutex>
#include <set>
#include <stdexcept>
#ifdef _WIN32
#include <windows.h>
#endif

extern "C" {
extern struct obs_source_info gain_filter;
extern struct obs_source_info noise_gate_filter;
extern struct obs_source_info compressor_filter;
extern struct obs_source_info limiter_filter;
extern struct obs_source_info expander_filter;
extern struct obs_source_info upward_compressor_filter;
extern struct obs_source_info eq_filter;
extern struct obs_source_info invert_polarity_filter;
#ifdef _WIN32
extern struct obs_source_info nvidia_audiofx_filter;
bool load_nvidia_afx(void);
#endif
// Vendored filters look up names through obs_module_text, which has no OBS locale here.
const char *obs_module_text(const char *value) { return value; }
}

namespace acroclip::filters {
namespace {
using nlohmann::json;
struct Parameter {
  const char *key;
  double minimum, maximum, fallback;
  bool integer;
};
struct Choice {
  const char *key;
  std::vector<std::string> values;
};
struct Fixed {
  const char *key, *value;
};
struct Kind {
  const char *name, *type;
  std::vector<Parameter> parameters;
  std::vector<Choice> choices;
  std::vector<Fixed> fixed;
};
const char *nvidiaType = "nvidia_audiofx_filter";
const std::vector<Kind> &kinds() {
  static const std::vector<Kind> value{
      {"gain", "gain_filter", {{"db", -30, 30, 0, false}}, {}, {}},
      {"noise-suppression",
       "acroclip_rnnoise_filter",
       {{"strength", 0, 1, 1, false}},
       {{"engine", {"rnnoise", "nvidia"}}, {"method", {"denoiser", "dereverb_denoiser", "dereverb"}}},
       {}},
      {"high-pass", "acroclip_high_pass_filter", {{"cutoff", 20, 300, 80, true}}, {{"slope", {"24", "12"}}}, {}},
      {"noise-gate",
       "noise_gate_filter",
       {{"open_threshold", -96, 0, -26, false},
        {"close_threshold", -96, 0, -32, false},
        {"attack_time", 0, 10000, 25, true},
        {"hold_time", 0, 10000, 200, true},
        {"release_time", 0, 10000, 150, true}},
       {},
       {}},
      {"compressor",
       "compressor_filter",
       {{"ratio", 1, 32, 4, false},
        {"threshold", -60, 0, -20, false},
        {"attack_time", 1, 500, 6, true},
        {"release_time", 1, 1000, 100, true},
        {"output_gain", -32, 32, 0, false}},
       {},
       {{"sidechain_source", "none"}}},
      {"limiter", "limiter_filter", {{"threshold", -60, 0, -2, false}, {"release_time", 1, 1000, 60, true}}, {}, {}},
      // OBS resets all settings when the preset field changes, so that field must stay fixed.
      {"expander",
       "expander_filter",
       {{"ratio", 1, 20, 2, false},
        {"threshold", -60, 0, -40, false},
        {"attack_time", 1, 100, 10, true},
        {"release_time", 1, 1000, 50, true},
        {"output_gain", -32, 32, 0, false}},
       {{"detector", {"RMS", "peak"}}},
       {{"presets", "expander"}}},
      {"upward-compressor",
       "upward_compressor_filter",
       {{"ratio", 0, 1, 0.5, false},
        {"threshold", -60, 0, -20, false},
        {"attack_time", 1, 100, 10, true},
        {"release_time", 1, 1000, 50, true},
        {"output_gain", -32, 32, 0, false},
        {"knee_width", 0, 20, 10, true}},
       {},
       {{"detector", "RMS"}}},
      {"equalizer", "basic_eq_filter", {{"low", -20, 20, 0, false}, {"mid", -20, 20, 0, false}, {"high", -20, 20, 0, false}}, {}, {}},
      {"invert-polarity", "invert_polarity_filter", {}, {}, {}},
  };
  return value;
}
const Kind &kind(const std::string &name) {
  for (const auto &item : kinds())
    if (name == item.name) return item;
  throw std::runtime_error("This audio filter is unavailable");
}
// Noise suppression runs on this when its engine is NVIDIA and the runtime loads.
const Kind nvidiaKind{"", nvidiaType, {{"intensity", 0, 1, 1, false}}, {{"method", {"denoiser", "dereverb_denoiser", "dereverb"}}}, {}};
const Kind &kindForType(const std::string &type) {
  if (type == nvidiaType) return nvidiaKind;
  for (const auto &item : kinds())
    if (type == item.type) return item;
  throw std::runtime_error("This audio filter is unavailable");
}
const char *signatureKey = "acroclip_signature";
const char *tapType = "acroclip_level_tap";
std::string signature(const Filter &filter) { return filter.settings.dump(); }
using Data = std::unique_ptr<obs_data_t, decltype(&obs_data_release)>;
Data settingsData(const Filter &filter) {
  const auto &definition = kindForType(filter.type);
  Data data(obs_data_create(), &obs_data_release);
  for (const auto &parameter : definition.parameters) {
    const double value = filter.settings.at(parameter.key).get<double>();
    if (parameter.integer)
      obs_data_set_int(data.get(), parameter.key, static_cast<long long>(value));
    else
      obs_data_set_double(data.get(), parameter.key, value);
  }
  for (const auto &choice : definition.choices)
    obs_data_set_string(data.get(), choice.key, filter.settings.at(choice.key).get<std::string>().c_str());
  for (const auto &fixed : definition.fixed) obs_data_set_string(data.get(), fixed.key, fixed.value);
  obs_data_set_string(data.get(), signatureKey, signature(filter).c_str());
  return data;
}
struct Current {
  std::vector<obs_source_t *> filters;
  ~Current() {
    for (auto *filter : filters) obs_source_release(filter);
  }
};

uint32_t outputChannels() { return std::min<uint32_t>(audio_output_get_channels(obs_get_audio()), MAX_AUDIO_CHANNELS); }
uint32_t outputRate() { return audio_output_get_sample_rate(obs_get_audio()); }

// A FIFO of samples that compacts lazily, so audio callbacks rarely allocate.
class Samples {
public:
  void push(const float *data, size_t count) { buffer.insert(buffer.end(), data, data + count); }
  void push(const std::array<float, dsp::rnnoiseFrame> &data) { push(data.data(), data.size()); }
  size_t size() const { return buffer.size() - head; }
  void pop(float *data, size_t count) {
    std::memcpy(data, buffer.data() + head, count * sizeof(float));
    head += count;
    if (head > buffer.size() / 2) {
      buffer.erase(buffer.begin(), buffer.begin() + static_cast<std::ptrdiff_t>(head));
      head = 0;
    }
  }
  void clear() {
    buffer.clear();
    head = 0;
  }

private:
  std::vector<float> buffer;
  size_t head = 0;
};

LevelSink levelSink;
float decibels(float value) { return value > 0.001f ? std::clamp(20.f * std::log10(value), -60.f, 0.f) : -60.f; }
// Windows follow audio timestamps rather than the clock, so the taps around a filter measure the same packets.
constexpr uint64_t levelWindowNs = 25000000;
struct Tap {
  std::string id;
  float peak = 0, rms = 0;
  uint64_t window = 0;
};
obs_source_info tapInfo() {
  obs_source_info info{};
  info.id = tapType;
  info.type = OBS_SOURCE_TYPE_FILTER;
  info.output_flags = OBS_SOURCE_AUDIO;
  info.get_name = [](void *) { return "AcroClip level tap"; };
  info.create = [](obs_data_t *settings, obs_source_t *) -> void * { return new Tap{obs_data_get_string(settings, "tap")}; };
  info.destroy = [](void *data) { delete static_cast<Tap *>(data); };
  info.filter_audio = [](void *data, obs_audio_data *audio) {
    auto *tap = static_cast<Tap *>(data);
    const uint64_t window = audio->timestamp / levelWindowNs;
    if (window != tap->window) {
      if (tap->window && levelSink) levelSink(tap->id, decibels(tap->peak), decibels(tap->rms), tap->window * levelWindowNs);
      tap->window = window;
      tap->peak = tap->rms = 0;
    }
    const auto level = dsp::measure(reinterpret_cast<float *const *>(audio->data), outputChannels(), audio->frames);
    tap->peak = std::max(tap->peak, level.peak);
    tap->rms = std::max(tap->rms, level.rms);
    return audio;
  };
  return info;
}

struct HighPassData {
  dsp::HighPass filter;
  std::atomic<int> cutoff{80};
  std::atomic<bool> steep{true};
  int appliedCutoff = 0;
  bool appliedSteep = false;
};
obs_source_info highPassInfo() {
  obs_source_info info{};
  info.id = "acroclip_high_pass_filter";
  info.type = OBS_SOURCE_TYPE_FILTER;
  info.output_flags = OBS_SOURCE_AUDIO;
  info.get_name = [](void *) { return "High-pass"; };
  info.update = [](void *data, obs_data_t *settings) {
    auto *filter = static_cast<HighPassData *>(data);
    filter->cutoff = static_cast<int>(obs_data_get_int(settings, "cutoff"));
    filter->steep = std::strcmp(obs_data_get_string(settings, "slope"), "12") != 0;
  };
  info.create = [](obs_data_t *settings, obs_source_t *) -> void * {
    auto *filter = new HighPassData;
    filter->cutoff = static_cast<int>(obs_data_get_int(settings, "cutoff"));
    filter->steep = std::strcmp(obs_data_get_string(settings, "slope"), "12") != 0;
    return filter;
  };
  info.destroy = [](void *data) { delete static_cast<HighPassData *>(data); };
  info.filter_audio = [](void *data, obs_audio_data *audio) {
    auto *filter = static_cast<HighPassData *>(data);
    const int cutoff = filter->cutoff;
    const bool steep = filter->steep;
    // Coefficients change on the audio thread, so an update never races the samples using them.
    if (cutoff != filter->appliedCutoff || steep != filter->appliedSteep) {
      filter->filter.configure(cutoff, steep, outputRate(), outputChannels());
      filter->appliedCutoff = cutoff;
      filter->appliedSteep = steep;
    }
    filter->filter.process(reinterpret_cast<float *const *>(audio->data), outputChannels(), audio->frames);
    return audio;
  };
  return info;
}

// RNNoise with a strength that mixes the aligned dry signal back in. Buffering follows OBS's noise suppression filter.
struct RnnoiseData {
  obs_source_t *context = nullptr;
  std::atomic<float> strength{1};
  size_t channels = 0;
  std::vector<DenoiseState *> states;
  std::vector<dsp::AlignedMix> mixes;
  std::vector<Samples> input, output;
  struct Packet {
    uint32_t frames;
    uint64_t timestamp;
  };
  std::vector<Packet> packets;
  size_t packetHead = 0;
  std::vector<float> outputData;
  obs_audio_data result{};
  uint64_t lastTimestamp = 0;
  ~RnnoiseData() {
    for (auto *state : states) rnnoise_destroy(state);
  }
  void reset() {
    for (auto &samples : input) samples.clear();
    for (auto &samples : output) samples.clear();
    for (auto &mix : mixes) mix.reset();
    packets.clear();
    packetHead = 0;
  }
};
obs_source_info rnnoiseInfo() {
  obs_source_info info{};
  info.id = "acroclip_rnnoise_filter";
  info.type = OBS_SOURCE_TYPE_FILTER;
  info.output_flags = OBS_SOURCE_AUDIO;
  info.get_name = [](void *) { return "Noise suppression"; };
  info.update = [](void *data, obs_data_t *settings) {
    static_cast<RnnoiseData *>(data)->strength = static_cast<float>(obs_data_get_double(settings, "strength"));
  };
  info.create = [](obs_data_t *settings, obs_source_t *context) -> void * {
    auto *filter = new RnnoiseData;
    filter->context = context;
    filter->strength = static_cast<float>(obs_data_get_double(settings, "strength"));
    // RNNoise only runs at 48 kHz, which is the recorder's fixed rate; any other rate passes audio through.
    filter->channels = outputRate() == 48000 ? outputChannels() : 0;
    for (size_t channel = 0; channel < filter->channels; ++channel) filter->states.push_back(rnnoise_create(nullptr));
    filter->mixes.resize(filter->channels);
    filter->input.resize(filter->channels);
    filter->output.resize(filter->channels);
    return filter;
  };
  info.destroy = [](void *data) { delete static_cast<RnnoiseData *>(data); };
  info.filter_audio = [](void *data, obs_audio_data *audio) -> obs_audio_data * {
    auto *filter = static_cast<RnnoiseData *>(data);
    if (!filter->channels) return audio;
    if (filter->lastTimestamp && std::llabs(static_cast<long long>(filter->lastTimestamp - audio->timestamp)) > 1000000000LL) filter->reset();
    filter->lastTimestamp = audio->timestamp;
    obs_source_t *parent = obs_filter_get_parent(filter->context);
    // A mono source fills both channels with the same samples, so denoising one is enough.
    const bool mono = parent && obs_source_get_speaker_layout(parent) == SPEAKERS_MONO && filter->channels == 2;
    filter->packets.push_back({audio->frames, audio->timestamp});
    for (size_t channel = 0; channel < filter->channels; ++channel)
      filter->input[channel].push(reinterpret_cast<const float *>(audio->data[channel]), audio->frames);
    std::array<float, dsp::rnnoiseFrame> dry{}, wet{};
    const float strength = filter->strength;
    while (filter->input[0].size() >= dsp::rnnoiseFrame) {
      for (size_t channel = 0; channel < filter->channels; ++channel) {
        filter->input[channel].pop(dry.data(), dry.size());
        if (mono && channel == 1) {
          filter->output[1].push(wet);
          continue;
        }
        for (size_t index = 0; index < dry.size(); ++index) wet[index] = dry[index] * 32768.f;
        rnnoise_process_frame(filter->states[channel], wet.data(), wet.data());
        for (auto &sample : wet) sample /= 32768.f;
        filter->mixes[channel].mix(dry.data(), wet.data(), strength);
        filter->output[channel].push(wet);
      }
    }
    const auto packet = filter->packets[filter->packetHead];
    if (filter->output[0].size() < packet.frames) return nullptr;
    if (++filter->packetHead > filter->packets.size() / 2) {
      filter->packets.erase(filter->packets.begin(), filter->packets.begin() + static_cast<std::ptrdiff_t>(filter->packetHead));
      filter->packetHead = 0;
    }
    filter->outputData.resize(static_cast<size_t>(packet.frames) * filter->channels);
    filter->result = {};
    for (size_t channel = 0; channel < filter->channels; ++channel) {
      float *target = filter->outputData.data() + channel * packet.frames;
      filter->output[channel].pop(target, packet.frames);
      filter->result.data[channel] = reinterpret_cast<uint8_t *>(target);
    }
    filter->result.frames = packet.frames;
    filter->result.timestamp = packet.timestamp - 10000000ULL;
    return &filter->result;
  };
  return info;
}

#ifdef _WIN32
std::string nvidiaRuntime() {
  char buffer[MAX_PATH]{};
  if (GetEnvironmentVariableA("NVAFX_SDK_DIR", buffer, MAX_PATH)) return buffer;
  if (!GetEnvironmentVariableA("ProgramFiles", buffer, MAX_PATH)) return {};
  return std::string(buffer) + "\\NVIDIA Corporation\\NVIDIA Audio Effects SDK";
}
// Loading the runtime costs memory and GPU setup, so it waits until a chain asks for it.
bool loadNvidia() {
  static std::once_flag once;
  static bool loaded = false;
  std::call_once(once, [] {
    loaded = nvidiaAvailable() && load_nvidia_afx();
    if (loaded) obs_register_source(&nvidia_audiofx_filter);
  });
  return loaded;
}
#else
bool loadNvidia() { return false; }
#endif
}

bool nvidiaAvailable() {
#ifdef _WIN32
  const auto runtime = nvidiaRuntime();
  return !runtime.empty() && GetFileAttributesA((runtime + "\\NVAudioEffects.dll").c_str()) != INVALID_FILE_ATTRIBUTES;
#else
  return false;
#endif
}

void registerAudioFilters(LevelSink sink) {
  levelSink = std::move(sink);
  for (auto *info : {&gain_filter, &noise_gate_filter, &compressor_filter, &limiter_filter, &expander_filter, &upward_compressor_filter, &eq_filter,
                     &invert_polarity_filter})
    obs_register_source(info);
  static const auto tap = tapInfo(), highPass = highPassInfo(), rnnoise = rnnoiseInfo();
  for (const auto *info : {&tap, &highPass, &rnnoise}) obs_register_source(info);
}

Chain parseChain(const json &value) {
  Chain chain;
  if (value.is_null()) return chain;
  if (!value.is_array() || value.size() > 8) throw std::runtime_error("Each audio source supports up to eight filters");
  std::set<std::string> identities;
  for (const auto &item : value) {
    if (!item.is_object()) throw std::runtime_error("The audio filter is invalid");
    const auto id = item.value("id", std::string{});
    if (id.empty() || id.size() > 200 || !identities.insert(id).second) throw std::runtime_error("The audio filter identity is invalid");
    const auto &definition = kind(item.value("kind", std::string{}));
    const auto &settings = item.contains("settings") ? item.at("settings") : json::object();
    if (!settings.is_object()) throw std::runtime_error("The audio filter settings are invalid");
    Filter filter{id, definition.type, item.value("enabled", true), json::object()};
    for (const auto &[key, entry] : settings.items()) {
      bool known = false;
      for (const auto &parameter : definition.parameters) known = known || key == parameter.key;
      for (const auto &choice : definition.choices) known = known || key == choice.key;
      if (!known) throw std::runtime_error("The audio filter settings are invalid");
    }
    for (const auto &parameter : definition.parameters) {
      const auto found = settings.find(parameter.key);
      const double number = found == settings.end() ? parameter.fallback : found->is_number() ? found->get<double>() : NAN;
      if (!std::isfinite(number) || number < parameter.minimum || number > parameter.maximum ||
          (parameter.integer && std::floor(number) != number))
        throw std::runtime_error("An audio filter setting is out of range");
      filter.settings[parameter.key] = number;
    }
    for (const auto &choice : definition.choices) {
      const auto found = settings.find(choice.key);
      const auto text = found == settings.end() ? choice.values.front() : found->is_string() ? found->get<std::string>() : std::string{};
      bool allowed = false;
      for (const auto &option : choice.values) allowed = allowed || option == text;
      if (!allowed) throw std::runtime_error("An audio filter setting is out of range");
      filter.settings[choice.key] = text;
    }
    // Settings can move between PCs, so a PC without the NVIDIA runtime keeps the standard engine.
    if (filter.settings.value("engine", "") == "nvidia" && loadNvidia())
      filter = {filter.id, nvidiaType, filter.enabled, {{"intensity", filter.settings.at("strength")}, {"method", filter.settings.at("method")}}};
    chain.push_back(std::move(filter));
  }
  return chain;
}

void applyChain(obs_source_t *source, const Chain &chain) {
  if (!source) return;
  Current current;
  obs_source_enum_filters(
      source, [](obs_source_t *, obs_source_t *filter, void *param) { static_cast<Current *>(param)->filters.push_back(obs_source_get_ref(filter)); },
      &current);
  // Each filter follows a tap measuring the level that reaches it, and one more tap measures what leaves the last.
  const auto tapName = [](const Filter &filter) { return filter.id + "#input"; };
  const std::string tailName = chain.empty() ? std::string{} : chain.back().id + "#output";
  bool same = current.filters.size() == (chain.empty() ? 0 : chain.size() * 2 + 1);
  for (size_t index = 0; same && index < chain.size(); ++index) {
    auto *tap = current.filters[index * 2], *filter = current.filters[index * 2 + 1];
    same = tapName(chain[index]) == obs_source_get_name(tap) && std::string(tapType) == obs_source_get_id(tap) &&
           chain[index].id == obs_source_get_name(filter) && chain[index].type == obs_source_get_id(filter);
  }
  if (same && !chain.empty()) same = tailName == obs_source_get_name(current.filters.back()) && std::string(tapType) == obs_source_get_id(current.filters.back());
  if (same) {
    for (size_t index = 0; index < chain.size(); ++index) {
      auto *filter = current.filters[index * 2 + 1];
      Data existing(obs_source_get_settings(filter), &obs_data_release);
      // Rebuilding a filter resets its envelope or noise model, so only changed settings are sent.
      if (signature(chain[index]) != obs_data_get_string(existing.get(), signatureKey)) obs_source_update(filter, settingsData(chain[index]).get());
      if (obs_source_enabled(filter) != chain[index].enabled) obs_source_set_enabled(filter, chain[index].enabled);
    }
    return;
  }
  // Build the whole chain first so a failure keeps the previous filters.
  std::vector<obs_source_t *> created;
  try {
    for (const auto &filter : chain) {
      Data tapSettings(obs_data_create(), &obs_data_release);
      obs_data_set_string(tapSettings.get(), "tap", filter.id.c_str());
      auto *tap = obs_source_create_private(tapType, tapName(filter).c_str(), tapSettings.get());
      if (!tap) throw std::runtime_error("The audio filter could not be created");
      created.push_back(tap);
      auto *next = obs_source_create_private(filter.type.c_str(), filter.id.c_str(), settingsData(filter).get());
      if (!next) throw std::runtime_error("The audio filter could not be created");
      obs_source_set_enabled(next, filter.enabled);
      created.push_back(next);
    }
    if (!chain.empty()) {
      Data tapSettings(obs_data_create(), &obs_data_release);
      obs_data_set_string(tapSettings.get(), "tap", tailName.c_str());
      auto *tail = obs_source_create_private(tapType, tailName.c_str(), tapSettings.get());
      if (!tail) throw std::runtime_error("The audio filter could not be created");
      created.push_back(tail);
    }
  } catch (...) {
    for (auto *filter : created) obs_source_release(filter);
    throw;
  }
  for (auto *filter : current.filters) obs_source_filter_remove(source, filter);
  for (auto *filter : created) {
    obs_source_filter_add(source, filter);
    obs_source_release(filter);
  }
}
}
