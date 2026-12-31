// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "frame-pacing.hpp"
#include <d3d11.h>
#include <graphics/graphics.h>
#include <wrl/client.h>
#include <utility>

namespace acroclip::windows {
/**
 * Every submission to the graphics card interrupts the game, and what that costs hardly depends on the work in it. A replay buffer has no use for low latency,
 * so an encoder on libOBS' own device encodes a few frames at a time, and frames whose pictures stay readable are drawn as usual but submitted together with that.
 * libOBS hands each frame to an encoder on another device through a shared lock, and each handover is a submission. With an encoder on its own device it keeps the lock.
 * Everything here runs inside the graphics context.
 */
namespace frame_batching {
constexpr int batch = 4;

struct State {
  int (*release)(gs_texture_t *, uint64_t) = nullptr;
  int waiting = 0, encoders = 0;
  bool installed = false, readable = false;
};
inline State &state() {
  static State value;
  return value;
}
inline void submit() {
  state().waiting = 0;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  static_cast<ID3D11Device *>(gs_get_device_obj())->GetImmediateContext(&context);
  context->Flush();
}
// The encoder normally submits first, right after the last frame of a batch.
inline void flush() {
  auto &s = state();
  if (!gs_get_context()) return;
  const bool readable = std::exchange(s.readable, false);
  if (!s.encoders || !readable || ++s.waiting > batch) submit();
}
inline int release(gs_texture_t *texture, uint64_t key) {
  auto &s = state();
  if (!gs_get_context()) return -1;
  return s.encoders ? 0 : s.release(texture, key);
}
}

/** Says that the pictures drawn in this frame keep their pixels for at least another batch. It counts for one frame. */
inline void frameStaysReadable() { frame_batching::state().readable = true; }
inline int framesPerSubmission() { return frame_batching::state().encoders ? frame_batching::batch : 1; }
inline bool frameBatchingInstalled() { return frame_batching::state().installed; }

/** Needs the graphics module to be loaded. */
inline std::string installFrameBatching(const char *pinnedVersion) {
  auto &s = frame_batching::state();
  if (s.installed) return {};
  if (const char *choice = std::getenv("ACROCLIP_NATIVE_TEST_BATCHING"); choice && std::string(choice) == "off") return "off as asked";
  if (std::string(obs_get_version_string()) != pinnedVersion) return std::string("libOBS is ") + obs_get_version_string() + ", not " + pinnedVersion;
  const HMODULE obs = GetModuleHandleW(L"obs.dll"), graphics = GetModuleHandleW(L"libobs-d3d11.dll");
  if (!obs || !graphics) return "the graphics module isn't loaded";
  s.release = reinterpret_cast<decltype(s.release)>(GetProcAddress(graphics, "device_texture_release_sync"));
  const auto flush = GetProcAddress(obs, "gs_flush"), release = GetProcAddress(obs, "gs_texture_release_sync");
  if (!s.release || !flush || !release) return "a libOBS function is missing";
  if (!replaceFunction(flush, &frame_batching::flush) || !replaceFunction(release, &frame_batching::release)) return "a libOBS function could not be replaced";
  s.installed = true;
  return {};
}
}
