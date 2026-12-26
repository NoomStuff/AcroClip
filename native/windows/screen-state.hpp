// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include "exclusive-fullscreen.hpp"
#include "screen-recovery.hpp"
#include <windows.h>
#include <psapi.h>
#include <shellapi.h>
#include <filesystem>
#include <optional>
#include <string>
#include <vector>

namespace acroclip::windows {
inline bool desktopCovered() {
  HDESK input = OpenInputDesktop(0, FALSE, DESKTOP_READOBJECTS);
  // Windows denies ordinary processes the secure desktop; other failures say nothing about the screen.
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
inline HMONITOR monitorHandle(const std::string &identity) {
  struct Match {
    const std::string *wanted;
    HMONITOR handle = nullptr;
  } match{&identity};
  EnumDisplayMonitors(
      nullptr, nullptr,
      [](HMONITOR monitor, HDC, LPRECT, LPARAM data) -> BOOL {
        auto *match = reinterpret_cast<Match *>(data);
        MONITORINFOEXA info{};
        info.cbSize = sizeof(info);
        if (!GetMonitorInfoA(monitor, &info)) return TRUE;
        DISPLAY_DEVICEA device{};
        device.cb = sizeof(device);
        const std::string current = EnumDisplayDevicesA(info.szDevice, 0, &device, EDD_GET_DEVICE_INTERFACE_NAME) ? device.DeviceID : info.szDevice;
        if (current != *match->wanted) return TRUE;
        match->handle = monitor;
        return FALSE;
      },
      reinterpret_cast<LPARAM>(&match));
  return match.handle;
}
inline float sdrWhiteLevel(HMONITOR monitor) {
  constexpr float usual = 80.f;
  MONITORINFOEXW info{};
  info.cbSize = sizeof(info);
  UINT32 pathCount = 0, modeCount = 0;
  if (!GetMonitorInfoW(monitor, &info) || GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &pathCount, &modeCount) != ERROR_SUCCESS) return usual;
  std::vector<DISPLAYCONFIG_PATH_INFO> paths(pathCount);
  std::vector<DISPLAYCONFIG_MODE_INFO> modes(modeCount);
  if (QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &pathCount, paths.data(), &modeCount, modes.data(), nullptr) != ERROR_SUCCESS) return usual;
  paths.resize(pathCount);
  for (const auto &path : paths) {
    DISPLAYCONFIG_SOURCE_DEVICE_NAME name{};
    name.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, sizeof(name), path.sourceInfo.adapterId, path.sourceInfo.id};
    if (DisplayConfigGetDeviceInfo(&name.header) != ERROR_SUCCESS || lstrcmpW(name.viewGdiDeviceName, info.szDevice)) continue;
    DISPLAYCONFIG_SDR_WHITE_LEVEL level{};
    level.header = {DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL, sizeof(level), path.targetInfo.adapterId, path.targetInfo.id};
    if (DisplayConfigGetDeviceInfo(&level.header) == ERROR_SUCCESS && level.SDRWhiteLevel) return float(level.SDRWhiteLevel) * usual / 1000.f;
  }
  return usual;
}
inline std::string foregroundState(HMONITOR monitor) {
  const HWND window = GetForegroundWindow();
  DWORD pid = 0;
  GetWindowThreadProcessId(window, &pid);
  std::string name = "unknown";
  if (const HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid)) {
    wchar_t path[MAX_PATH]{};
    DWORD length = MAX_PATH;
    if (QueryFullProcessImageNameW(process, 0, path, &length)) name = std::filesystem::path(path).filename().u8string();
    CloseHandle(process);
  }
  RECT area{};
  GetWindowRect(window, &area);
  QUERY_USER_NOTIFICATION_STATE state{};
  SHQueryUserNotificationState(&state);
  return "exclusive fullscreen " + std::string(exclusivelyOwned(monitor) ? "yes" : "no") + ", foreground " + name + " " +
         std::to_string(area.right - area.left) + "x" + std::to_string(area.bottom - area.top) +
         (MonitorFromWindow(window, MONITOR_DEFAULTTONULL) == monitor ? " on this screen" : " on another screen") + ", notification state " +
         std::to_string(int(state));
}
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
