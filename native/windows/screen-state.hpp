// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "screen-recovery.hpp"
#include <windows.h>
#include <optional>
#include <string>

namespace acroclip::windows {
/**
 * Another desktop has the screen: a UAC prompt, the lock screen or a screen saver. Compared with
 * this thread's own desktop, since those are separate desktops this process can't capture.
 */
inline bool desktopCovered() {
  HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  // Windows refuses an ordinary process its secure desktop. Other failures say nothing about the screen.
  if (!input) return GetLastError() == ERROR_ACCESS_DENIED;
  const auto name = [](HDESK desktop) {
    wchar_t value[256]{};
    DWORD size = 0;
    return GetUserObjectInformationW(desktop, UOI_NAME, value, sizeof(value), &size) ? std::wstring(value) : std::wstring();
  };
  const std::wstring shown = name(input), own = name(GetThreadDesktop(GetCurrentThreadId()));
  CloseDesktop(input);
  return !shown.empty() && !own.empty() && shown != own;
}
/** What Windows shows on a screen, read through GDI so it doesn't depend on either capture method. */
inline std::optional<PictureSamples> screenSamples(HMONITOR monitor) {
  constexpr int side = PictureSamples::side;
  MONITORINFO info{};
  info.cbSize = sizeof(info);
  if (!monitor || !GetMonitorInfoW(monitor, &info)) return std::nullopt;
  std::optional<PictureSamples> result;
  HDC screen = GetDC(nullptr);
  HDC memory = screen ? CreateCompatibleDC(screen) : nullptr;
  BITMAPINFO format{};
  format.bmiHeader.biSize = sizeof(format.bmiHeader);
  format.bmiHeader.biWidth = side;
  format.bmiHeader.biHeight = side;
  format.bmiHeader.biPlanes = 1;
  format.bmiHeader.biBitCount = 32;
  void *pixels = nullptr;
  HBITMAP bitmap = memory ? CreateDIBSection(memory, &format, DIB_RGB_COLORS, &pixels, nullptr, 0) : nullptr;
  if (bitmap && pixels) {
    const HGDIOBJ previous = SelectObject(memory, bitmap);
    SetStretchBltMode(memory, COLORONCOLOR);
    const RECT &area = info.rcMonitor;
    if (StretchBlt(memory, 0, 0, side, side, screen, area.left, area.top, area.right - area.left, area.bottom - area.top, SRCCOPY)) {
      GdiFlush();
      PictureSamples samples;
      const auto *bytes = static_cast<const uint8_t *>(pixels);
      for (int i = 0; i < side * side; ++i) samples.add(bytes[i * 4], bytes[i * 4 + 1], bytes[i * 4 + 2]);
      result = samples;
    }
    SelectObject(memory, previous);
  }
  if (bitmap) DeleteObject(bitmap);
  if (memory) DeleteDC(memory);
  if (screen) ReleaseDC(nullptr, screen);
  return result;
}
}
