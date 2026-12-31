// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <windows.h>
#include <obs.h>
#include <util/platform.h>
#include <cstdint>
#include <cstring>
#include <string>

namespace acroclip::windows {
/** Sends every call of a library's function to another one. */
template <class Function>
bool replaceFunction(FARPROC function, Function *replacement) {
  uint8_t jump[12] = {0x48, 0xB8, 0, 0, 0, 0, 0, 0, 0, 0, 0xFF, 0xE0};
  const auto target = reinterpret_cast<uint64_t>(replacement);
  std::memcpy(jump + 2, &target, sizeof(target));
  const auto entry = reinterpret_cast<uint8_t *>(function);
  DWORD previous = 0;
  if (!VirtualProtect(entry, sizeof(jump), PAGE_EXECUTE_READWRITE, &previous)) return false;
  std::memcpy(entry, jump, sizeof(jump));
  VirtualProtect(entry, sizeof(jump), previous, &previous);
  FlushInstructionCache(GetCurrentProcess(), entry, sizeof(jump));
  return true;
}

/**
 * libOBS spins on the CPU for the last millisecond of each frame wait, costing about 40 ms of
 * CPU a second at 60 fps. A high-resolution waitable timer avoids the spin. The export is
 * patched in memory only for the pinned libOBS version, since obs.dll is a prebuilt release.
 */
namespace frame_pacing {
constexpr uint64_t settleNs = 200'000;

inline bool sleepTo(uint64_t target) {
  uint64_t now = os_gettime_ns();
  if (target <= now) return false;
  thread_local HANDLE timer = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
  while (now + settleNs < target) {
    LARGE_INTEGER due;
    due.QuadPart = -static_cast<LONGLONG>((target - now) / 100);
    if (!timer || !SetWaitableTimerEx(timer, &due, 0, nullptr, nullptr, nullptr, 0) || WaitForSingleObject(timer, INFINITE) != WAIT_OBJECT_0) Sleep(1);
    now = os_gettime_ns();
  }
  return true;
}
}

inline std::string installFramePacing(const char *pinnedVersion) {
  if (const char *choice = std::getenv("ACROCLIP_NATIVE_OBS_SLEEP"); choice && std::string(choice) == "spin") return "kept libOBS pacing as asked";
  if (std::string(obs_get_version_string()) != pinnedVersion) return std::string("libOBS is ") + obs_get_version_string() + ", not " + pinnedVersion;
  HANDLE probe = CreateWaitableTimerExW(nullptr, nullptr, CREATE_WAITABLE_TIMER_HIGH_RESOLUTION, TIMER_ALL_ACCESS);
  if (!probe) return "this Windows has no high-resolution timer";
  CloseHandle(probe);
  const auto entry = GetProcAddress(GetModuleHandleW(L"obs.dll"), "os_sleepto_ns");
  if (!entry) return "obs.dll has no os_sleepto_ns";
  return replaceFunction(entry, &frame_pacing::sleepTo) ? "" : "os_sleepto_ns could not be replaced";
}
}
