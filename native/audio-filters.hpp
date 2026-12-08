// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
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
void registerAudioFilters();
Chain parseChain(const nlohmann::json &value);
void applyChain(obs_source_t *source, const Chain &chain);
}
