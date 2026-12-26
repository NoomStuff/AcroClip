// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <windows.h>
#include <winternl.h>
#include <d3dkmthk.h>

namespace acroclip::windows {
// A game in exclusive fullscreen draws past the desktop, so windows never show over it, and graphics capture and GDI keep showing the desktop behind it.
inline bool exclusivelyOwned(HMONITOR monitor) {
  MONITORINFOEXW info{};
  info.cbSize = sizeof(info);
  if (!monitor || !GetMonitorInfoW(monitor, &info)) return false;
  D3DKMT_OPENADAPTERFROMGDIDISPLAYNAME display{};
  lstrcpynW(display.DeviceName, info.szDevice, 32);
  if (D3DKMTOpenAdapterFromGdiDisplayName(&display) < 0) return false;
  D3DKMT_CHECKVIDPNEXCLUSIVEOWNERSHIP ownership{display.hAdapter, display.VidPnSourceId};
  const bool owned = D3DKMTCheckVidPnExclusiveOwnership(&ownership) != 0;
  D3DKMT_CLOSEADAPTER opened{display.hAdapter};
  D3DKMTCloseAdapter(&opened);
  return owned;
}
}
