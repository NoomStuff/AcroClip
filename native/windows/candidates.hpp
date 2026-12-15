// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <json.hpp>
#include <string>
#include <windows.h>

std::string utf8(const std::wstring &value);
std::string processArguments(HANDLE process);
nlohmann::json captureCandidates();
