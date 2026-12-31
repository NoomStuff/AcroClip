// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <windows.h>
#include <d3d11.h>
#include <wrl/client.h>
#include <cstdint>
#include <memory>

namespace acroclip::windows {
// Windows Graphics Capture of one screen. Takes a game's frame rate down less than desktop duplication, but shows the desktop behind a game in exclusive fullscreen.
// Every picture costs the game a copy, so Windows gets one more buffer than the pictures held here. It can only make one new picture after each call to newest().
class GraphicsGrab {
public:
  /** Whether Windows can leave out its yellow border and the cursor. Asks once, away from the calling thread. */
  static bool supported();
  /** Giving a picture back submits everything its device has pending, so Windows needs a device that is used for nothing else. Throws when it can't be made. */
  static Microsoft::WRL::ComPtr<ID3D11Device> makeDevice(ID3D11Device *reader);
  /** Pictures come from the idle device and are read on the other. Throws when Windows refuses. Call with a COM apartment on the thread. */
  GraphicsGrab(ID3D11Device *reader, ID3D11Device *idle, HMONITOR monitor, bool hdr, int heldPictures);
  ~GraphicsGrab();
  GraphicsGrab(const GraphicsGrab &) = delete;
  GraphicsGrab &operator=(const GraphicsGrab &) = delete;
  /** The first picture since the last one was taken, or nothing. It keeps its pixels until as many others as asked for were taken. */
  Microsoft::WRL::ComPtr<ID3D11Texture2D> newest();
  /** The screen changed size or went away. */
  bool ended() const;

private:
  struct Session;
  std::unique_ptr<Session> session;
};
}
