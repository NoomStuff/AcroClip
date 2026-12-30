// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <windows.h>
#include <d3d11.h>
#include <wrl/client.h>
#include <cstdint>
#include <memory>

namespace acroclip::windows {
/** How long Windows should wait between pictures, in 100 ns, or 0 for every refresh. Each picture costs the game a copy, but Windows holds back one that comes too early, so anything under twice the recorded rate repeats frames of a game running in between. */
constexpr int64_t grabInterval(uint32_t refreshRate, uint64_t frameNs) {
  if (refreshRate < 2) return 0;
  const uint64_t refreshNs = 1000000000ULL / refreshRate;
  const uint64_t refreshes = frameNs / 2 / refreshNs;
  return refreshes < 2 ? 0 : int64_t((refreshes * refreshNs - refreshNs / 2) / 100);
}

// Windows Graphics Capture of one screen. Takes a game's frame rate down less than desktop duplication, but shows the desktop behind a game in exclusive fullscreen.
class GraphicsGrab {
public:
  /** Whether Windows can leave out its yellow border and the cursor. Asks once, away from the calling thread. */
  static bool supported();
  /** Throws when Windows refuses. Call with a COM apartment on the thread. */
  GraphicsGrab(ID3D11Device *device, HMONITOR monitor, bool hdr, uint64_t frameNs);
  ~GraphicsGrab();
  GraphicsGrab(const GraphicsGrab &) = delete;
  GraphicsGrab &operator=(const GraphicsGrab &) = delete;
  /** The newest picture since the last call, or nothing. Windows reuses it after release. */
  Microsoft::WRL::ComPtr<ID3D11Texture2D> newest();
  void release();
  /** The screen changed size or went away. */
  bool ended() const;
  bool paced() const;

private:
  struct Session;
  std::unique_ptr<Session> session;
};
}
