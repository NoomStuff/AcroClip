// SPDX-License-Identifier: GPL-2.0-or-later
#include "candidates.hpp"
#include "capture-window.hpp"
#include <objbase.h>
#include <psapi.h>
#include <util/dstr.h>
#include <util/windows/window-helpers.h>

using json = nlohmann::json;
std::string utf8(const std::wstring &value) {
  if (value.empty())
    return {};
  int size = WideCharToMultiByte(CP_UTF8, 0, value.data(), int(value.size()),
                                 nullptr, 0, nullptr, nullptr);
  std::string result(size, '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.data(), int(value.size()),
                      result.data(), size, nullptr, nullptr);
  return result;
}
std::string processArguments(HANDLE process) {
  using QueryProcess = LONG(NTAPI *)(HANDLE, ULONG, PVOID, ULONG, PULONG);
  static const auto query = reinterpret_cast<QueryProcess>(GetProcAddress(
      GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess"));
  if (!query)
    return {};
  struct UnicodeText {
    USHORT length, maximumLength;
    PWSTR buffer;
  };
  ULONG required = 0;
  constexpr ULONG commandLineInformation = 60;
  query(process, commandLineInformation, nullptr, 0, &required);
  if (required < sizeof(UnicodeText) || required > 128 * 1024)
    return {};
  std::vector<uint8_t> bytes(required);
  if (query(process, commandLineInformation, bytes.data(), required,
            &required) < 0)
    return {};
  UnicodeText text{};
  memcpy(&text, bytes.data(), sizeof(text));
  const auto start = reinterpret_cast<uintptr_t>(bytes.data());
  const auto address = reinterpret_cast<uintptr_t>(text.buffer);
  if (address < start || address - start > bytes.size() ||
      text.length > bytes.size() - (address - start) ||
      text.length % sizeof(wchar_t))
    return {};
  return utf8(std::wstring(text.buffer, text.length / sizeof(wchar_t)));
}
json captureCandidates() {
  json windows = json::array();
  EnumWindows(
      [](HWND window, LPARAM data) -> BOOL {
        if (!acroclip::windows::userCaptureWindow(window))
          return TRUE;
        int length = GetWindowTextLengthW(window);
        if (!length)
          return TRUE;
        std::wstring title(size_t(length) + 1, L'\0');
        title.resize(GetWindowTextW(window, title.data(), int(title.size())));
        DWORD pid = 0;
        GetWindowThreadProcessId(window, &pid);
        HANDLE process =
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (!process)
          return TRUE;
        std::wstring executable(32768, L'\0');
        DWORD size = DWORD(executable.size());
        bool identified =
            QueryFullProcessImageNameW(process, 0, executable.data(), &size);
        auto arguments = identified ? processArguments(process) : std::string{};
        CloseHandle(process);
        if (!identified)
          return TRUE;
        executable.resize(size);
        RECT rect{};
        MONITORINFO monitor{};
        monitor.cbSize = sizeof(monitor);
        bool fullscreen =
            !IsIconic(window) && GetWindowRect(window, &rect) &&
            GetMonitorInfo(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST),
                           &monitor) &&
            rect.left <= monitor.rcMonitor.left &&
            rect.top <= monitor.rcMonitor.top &&
            rect.right >= monitor.rcMonitor.right &&
            rect.bottom >= monitor.rcMonitor.bottom;
        auto &result = *reinterpret_cast<json *>(data);
        result.push_back(
            {{"id",
              "window:" + std::to_string(reinterpret_cast<uintptr_t>(window)) +
                  ":0"},
             {"name", utf8(title)},
             {"executable", utf8(executable)},
             {"pid", pid},
             {"arguments", arguments},
             {"pixelSize", [&] { RECT area{}; GetClientRect(window, &area); return json{{"width", area.right - area.left}, {"height", area.bottom - area.top}}; }()},
             {"foreground", window == GetForegroundWindow()},
             {"fullscreen", fullscreen},
             {"monitor", monitor.cbSize && monitor.rcMonitor.right > monitor.rcMonitor.left ? json{{"left", monitor.rcMonitor.left}, {"top", monitor.rcMonitor.top}, {"right", monitor.rcMonitor.right}, {"bottom", monitor.rcMonitor.bottom}} : json(nullptr)}});
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&windows));
  return windows;
}
