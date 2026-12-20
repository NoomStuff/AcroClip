// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <functional>
#include <json.hpp>
#include <obs.h>
#include <string>
#include <vector>
namespace acroclip::filters {
struct Filter {
  std::string id, type;
  bool enabled = true;
  nlohmann::json settings;
};
using Chain = std::vector<Filter>;
// Receives the level reaching a filter, in dB from -60 to 0, from the audio thread.
using LevelSink = std::function<void(const std::string &filter, float peak, float rms, uint64_t window)>;
void registerAudioFilters(LevelSink sink);
// Whether NVIDIA's noise removal runtime is installed; it only loads once a chain uses it.
bool nvidiaAvailable();
Chain parseChain(const nlohmann::json &value);
void applyChain(obs_source_t *source, const Chain &chain);
}
