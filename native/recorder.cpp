#include "recording-preset.hpp"
// SPDX-License-Identifier: GPL-2.0-or-later
// Mux protocol follows OBS Studio's ffmpeg-mux/ffmpeg-mux.h, Copyright Lain
// Bailey.
#include "clip-writer.hpp"
#include "audio-filters.hpp"
#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <json.hpp>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <obs.h>
#include <set>
#include <thread>
#include <util/platform.h>
#include <vector>
#ifdef _WIN32
#include "windows/audio-health.hpp"
#include "windows/desktop-audio.hpp"
#include "windows/listen-safety.hpp"
#include "windows/frame-pacing.hpp"
#include "windows/screen-recovery.hpp"
#include "windows/screen-state.hpp"
#endif
#ifdef __APPLE__
#include "macos/platform.hpp"
#include "macos/desktop-audio.hpp"
#include <mach/mach_time.h>
#endif
#ifdef __linux__
#include "linux-app-audio.hpp"
#include "linux-device-audio.hpp"
#include "linux-preview.hpp"
#include "linux-process.hpp"
#include "wayland/platform.hpp"
#include "wayland/direct.hpp"
#include "x11-compat.hpp"
#include <X11/Xlib.h>
#include <obs-nix-platform.h>
#include <pthread.h>
#include <signal.h>
#include <time.h>
#include <xcb/xcb.h>
#endif
// Separate XCB connections avoid process-wide Xlib error handler changes when a
// captured window disappears. Reply errors simply make that target unavailable.
#ifdef __linux__
xcb_connection_t *candidateConnection = nullptr;
std::mutex xcbMutex;
xcb_atom_t atom(const char *name) {
  auto *reply = xcb_intern_atom_reply(
      candidateConnection,
      xcb_intern_atom(candidateConnection, 0, uint16_t(strlen(name)), name),
      nullptr);
  xcb_atom_t value = reply ? reply->atom : XCB_ATOM_NONE;
  free(reply);
  return value;
}
std::vector<uint8_t> property(xcb_window_t window, const char *name) {
  auto *reply = xcb_get_property_reply(
      candidateConnection,
      xcb_get_property(candidateConnection, 0, window, atom(name),
                       XCB_GET_PROPERTY_TYPE_ANY, 0, 4096),
      nullptr);
  std::vector<uint8_t> result;
  if (reply) {
    auto *data = static_cast<uint8_t *>(xcb_get_property_value(reply));
    result.assign(data, data + xcb_get_property_value_length(reply));
  }
  free(reply);
  return result;
}
uint32_t cardinal(xcb_window_t window, const char *name) {
  auto bytes = property(window, name);
  uint32_t value = 0;
  if (bytes.size() >= 4)
    memcpy(&value, bytes.data(), 4);
  return value;
}
std::string windowText(xcb_window_t window, const char *name) {
  auto bytes = property(window, name);
  if (bytes.empty())
    return {};
  auto end = std::find(bytes.begin(), bytes.end(), uint8_t(0));
  return std::string(bytes.begin(), end);
}
bool x11Available(uintptr_t window, uint32_t pid, bool requireVisible = true) {
  std::lock_guard<std::mutex> lock(xcbMutex);
  if (!candidateConnection || xcb_connection_has_error(candidateConnection))
    return false;
  if (!window)
    return true;
  auto *reply = xcb_get_window_attributes_reply(
      candidateConnection,
      xcb_get_window_attributes(candidateConnection, uint32_t(window)),
      nullptr);
  bool available =
      reply &&
      (!requireVisible || reply->map_state == XCB_MAP_STATE_VIEWABLE) &&
      (!pid || cardinal(uint32_t(window), "_NET_WM_PID") == pid);
  free(reply);
  return available;
}
// Null when the window's process cannot be identified.
nlohmann::json linuxCandidate(uint64_t window, const std::string &name,
                              uint32_t pid, bool foreground, bool fullscreen) {
  std::error_code error;
  auto executable = std::filesystem::read_symlink(
      "/proc/" + std::to_string(pid) + "/exe", error);
  if (error)
    return nullptr;
  nlohmann::json candidate = {
      {"id", "window:" + std::to_string(window) + ":0"},
      {"name", name},
      {"executable", executable.string()},
      {"pid", pid},
      {"foreground", foreground},
      {"fullscreen", fullscreen}};
  auto arguments = linuxProcessArguments(pid, executable);
  if (!arguments.empty()) {
    try {
      // Linux argv is byte-oriented. Invalid UTF-8 must not break the
      // JSON command channel or create a guessed catalog match.
      nlohmann::json(arguments).dump();
      candidate["arguments"] = arguments;
    } catch (const nlohmann::json::exception &) {
    }
  }
  if (auto image = wineProcessImage(pid, executable)) {
    candidate["executable"] = image->executable.string();
    candidate["runtime"] = "wine";
    candidate["runtimeExecutable"] = image->runtimeExecutable.string();
  }
  return candidate;
}
// Set while this desktop lets AcroClip list and capture its screens itself.
std::unique_ptr<acroclip::wayland::DirectProvider> direct;
bool directWindows() { return direct && direct->capturesWindows(); }
bool windowAvailable(uintptr_t window, uint32_t pid,
                     bool requireVisible = true) {
  if (window && directWindows())
    return direct->windowAvailable(window, pid);
  return x11Available(window, pid, requireVisible);
}
nlohmann::json captureCandidates() {
  if (directWindows()) {
    nlohmann::json result = nlohmann::json::array();
    for (const auto &window : direct->windows()) {
      auto candidate = linuxCandidate(window.handle, window.title, window.pid,
                                      window.foreground, window.fullscreen);
      if (candidate.is_null())
        continue;
      candidate["desktopId"] = window.appId;
      if (window.width > 0 && window.height > 0)
        candidate["pixelSize"] = {{"width", window.width},
                                  {"height", window.height}};
      result.push_back(std::move(candidate));
    }
    return result;
  }
  std::lock_guard<std::mutex> lock(xcbMutex);
  nlohmann::json result = nlohmann::json::array();
  if (!candidateConnection || xcb_connection_has_error(candidateConnection) ||
      !xcb_get_setup(candidateConnection))
    return result;
  auto roots = xcb_setup_roots_iterator(xcb_get_setup(candidateConnection));
  for (; roots.rem; xcb_screen_next(&roots)) {
    auto *screen = roots.data;
    auto bytes = property(screen->root, "_NET_CLIENT_LIST");
    std::vector<xcb_window_t> windows(bytes.size() / 4);
    if (!windows.empty())
      memcpy(windows.data(), bytes.data(), windows.size() * 4);
    if (windows.empty()) {
      auto *tree = xcb_query_tree_reply(
          candidateConnection,
          xcb_query_tree(candidateConnection, screen->root), nullptr);
      if (tree)
        windows.assign(xcb_query_tree_children(tree),
                       xcb_query_tree_children(tree) +
                           xcb_query_tree_children_length(tree));
      free(tree);
    }
    auto foreground = cardinal(screen->root, "_NET_ACTIVE_WINDOW");
    for (auto window : windows) {
      auto *attrs = xcb_get_window_attributes_reply(
          candidateConnection,
          xcb_get_window_attributes(candidateConnection, window), nullptr);
      bool visible = attrs && attrs->map_state == XCB_MAP_STATE_VIEWABLE &&
                     !attrs->override_redirect;
      free(attrs);
      if (!visible)
        continue;
      auto name = windowText(window, "_NET_WM_NAME");
      if (name.empty())
        name = windowText(window, "WM_NAME");
      auto pid = cardinal(window, "_NET_WM_PID");
      if (!pid || name.empty())
        continue;
      auto *geometry = xcb_get_geometry_reply(
          candidateConnection, xcb_get_geometry(candidateConnection, window),
          nullptr);
      auto *position = xcb_translate_coordinates_reply(
          candidateConnection,
          xcb_translate_coordinates(candidateConnection, window, screen->root,
                                    0, 0),
          nullptr);
      bool fullscreen = geometry && position && position->dst_x <= 0 &&
                        position->dst_y <= 0 &&
                        geometry->width >= screen->width_in_pixels &&
                        geometry->height >= screen->height_in_pixels;
      free(geometry);
      free(position);
      auto candidate = linuxCandidate(window, name, pid, foreground == window,
                                      fullscreen);
      if (candidate.is_null())
        continue;
      // WM_CLASS is an instance name and a class. The class names the desktop entry.
      const auto klass = property(window, "WM_CLASS");
      const auto split = std::find(klass.begin(), klass.end(), uint8_t(0));
      if (split != klass.end()) {
        const std::string value(split + 1, std::find(split + 1, klass.end(), uint8_t(0)));
        if (std::all_of(value.begin(), value.end(), [](char c) { return c > 0x20 && c < 0x7f; }))
          candidate["desktopId"] = value;
      }
      result.push_back(std::move(candidate));
    }
  }
  return result;
}
#endif
#ifdef _WIN32
#include <objbase.h>
#include <psapi.h>
#include <util/dstr.h>
#include <util/windows/window-helpers.h>
#include <windows.h>
#include "windows/capture-window.hpp"
#endif
using json = nlohmann::json;
#ifdef _WIN32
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
             // The screen the window is on, so a desktop capture only credits a game filling that screen and a clip knows its monitor.
             {"monitor", monitor.cbSize && monitor.rcMonitor.right > monitor.rcMonitor.left ? json{{"left", monitor.rcMonitor.left}, {"top", monitor.rcMonitor.top}, {"right", monitor.rcMonitor.right}, {"bottom", monitor.rcMonitor.bottom}} : json(nullptr)}});
        return TRUE;
      },
      reinterpret_cast<LPARAM>(&windows));
  return windows;
}
#endif
std::mutex stdoutMutex;
std::atomic<bool> captureTextureFailure{false};
// A game rendering on another GPU than libOBS cannot share its texture.
std::atomic<bool> sharedTextureFailure{false};
std::string muxExecutable = "obs-ffmpeg-mux.exe";
bool inputTypeAvailable(const char *id) {
  const char *registered = nullptr;
  for (size_t i = 0; obs_enum_input_types(i, &registered); i++)
    if (std::string(registered) == id)
      return true;
  return false;
}
obs_source_t *createCaptureSource(const char *id, obs_data_t *settings) {
  if (!inputTypeAvailable(id))
    throw std::runtime_error("The selected capture method is unavailable. Its "
                             "OBS module did not initialize on this session");
  return obs_source_create_private(id, "Capture", settings);
}
std::vector<std::string> hardwareEncoders() {
#ifdef __APPLE__
  return acroclip::macos::hardwareEncoders();
#else
  std::vector<std::string> result;
  // These are hardware encoders, including the upload path on a secondary
  // GPU. OBS modules register them only after their device availability probe.
  for (const char *preferred :
       {"obs_nvenc_h264_tex", "obs_nvenc_h264", "h264_texture_amf",
        "h264_fallback_amf", "obs_qsv11_v2", "obs_qsv11_soft_v2",
        "ffmpeg_vaapi"}) {
    const char *id = nullptr;
    for (size_t i = 0; obs_enum_encoder_types(i, &id); i++)
      if (std::string(id) == preferred)
        result.emplace_back(preferred);
  }
  return result;
#endif
}
const char *graphicsModule() {
#ifdef _WIN32
  return "libobs-d3d11.dll";
#elif defined(__APPLE__)
  return acroclip::macos::graphicsModule();
#else
  return "libobs-opengl.so";
#endif
}
const char *microphoneType() {
#ifdef _WIN32
  return "wasapi_input_capture";
#elif defined(__APPLE__)
  return "coreaudio_input_capture";
#else
  return linuxInputAudioType();
#endif
}
const char *desktopType() {
#ifdef _WIN32
  return "acroclip_desktop_audio";
#elif defined(__linux__)
  return linuxDesktopAudioType();
#else
  return "pulse_output_capture";
#endif
}
#ifdef __linux__
// New video settings wait out the current frame, which the idle preview's start and end would show.
constexpr uint32_t idleRate = 10;
#else
constexpr uint32_t idleRate = 1;
#endif
void idleVideo(uint32_t fps = idleRate) {
  obs_video_info info{};
  info.graphics_module = graphicsModule();
  info.fps_num = fps;
  info.fps_den = 1;
  info.base_width = 16;
  info.base_height = 16;
  info.output_width = 16;
  info.output_height = 16;
  info.output_format = VIDEO_FORMAT_NV12;
  info.gpu_conversion = true;
  info.colorspace = VIDEO_CS_709;
  info.range = VIDEO_RANGE_PARTIAL;
  obs_reset_video(&info);
}
#ifdef _WIN32
/** Why libOBS kept its own frame pacing, or empty when the timer wait replaced it. */
std::string framePacing = "not installed";
#endif
void emit(json value) {
  std::lock_guard<std::mutex> lock(stdoutMutex);
  std::cout << value.dump() << std::endl;
}
void logger(int level, const char *format, va_list args, void *) {
  if (strstr(format, "Cannot create EGLImage"))
    captureTextureFailure = true;
  if (strstr(format, "init_shtex_capture: failed to open shared handle"))
    sharedTextureFailure = true;
  if (level <= LOG_INFO) {
    vfprintf(stderr, format, args);
    fputs("\n", stderr);
  }
}
using Packet = acroclip::Packet;
using Request = acroclip::ClipRequest;
using Job = acroclip::ClipJob;
void accumulatePeak(std::atomic<float> &held, float value) {
  float previous = held.load();
  while (previous < value && !held.compare_exchange_weak(previous, value)) {}
}
class Recorder {
private:
  obs_output_t *output = nullptr;
  obs_encoder_t *video = nullptr;
  std::vector<obs_encoder_t *> audio;
  obs_scene_t *scene = nullptr;
  obs_source_t *capture = nullptr;
  obs_source_t *desktop = nullptr;
#ifdef __linux__
  ApplicationAudio *applicationAudio = nullptr;
#endif
  obs_source_t *mic = nullptr;
  struct ExtraMeter {
    Recorder *owner;
    std::string id;
    obs_volmeter_t *meter = nullptr;
    std::atomic<uint64_t> lastEvent{0};
    std::atomic<float> pendingPeak{0};
    ~ExtraMeter() {
      if (meter)
        obs_volmeter_destroy(meter);
    }
  };
  struct AdditionalAudio {
    std::string id, name, kind, deviceId;
    obs_source_t *source = nullptr;
    uintptr_t window = 0;
    uint32_t pid = 0;
    uint32_t isolatedMask = 0;
    uint32_t mixerMask = 0, outputChannel = 0;
    bool managedInput = false;
    uint64_t openedAt = 0;
    /** Why the source didn't open. Its track stays silent until it does. */
    std::string setupFailure;
    // An application source follows its executable, so it outlives the window and process it opened with.
    std::string executable;
    // The app was heard at least once, so losing it means it closed rather than that it is still starting.
    bool hooked = false;
    std::shared_ptr<ExtraMeter> metering;
#ifdef __linux__
    ApplicationAudio *application = nullptr;
#endif
  };
  std::vector<AdditionalAudio> additionalAudio;
  std::mutex audioSourcesMutex;
  // Filter chains by audio source id ("capture" for source audio). Sources are
  // reopened and replaced during capture, so each new source gets its chain.
  std::map<std::string, acroclip::filters::Chain> filterChains;
#ifdef _WIN32
  acroclip::windows::AudioHealth audioHealth;
#endif
  std::vector<std::string> audioNames;
  obs_sceneitem_t *item = nullptr;
  std::mutex mutex;
  std::deque<Packet> ring;
  std::deque<Request> requests;
  std::vector<std::vector<uint8_t>> streamHeaders;
  std::unique_ptr<acroclip::ClipWriter> clipWriter;
  bool captureInterrupted = false;
  bool deliveryInterrupted = false;
  uint64_t lastVideoClock = 0;
  int64_t recoveryBoundary = 0;
  std::atomic<bool> active{false};
  std::atomic<bool> monitoring{false};
  /** The app shows level meters. Level messages are only sent while it does, since reading and
   *  dropping thirty a second cost its main process 3 to 6 ms of CPU a second during a game. */
  std::atomic<bool> metersWanted{true};
  std::string listeningSource, listeningDevice, listeningRequestedDevice, listeningFailure;
  json sessionConfiguration = json::object();
  std::atomic<bool> waitingForPresetSize{false};
  int sessionCQ = 23;
  bool presetRecording = false;
  std::atomic<bool> encoderFailed{false};
  /**
   * OBS times video by frames encoded. After a sleep it encodes every missed frame as a copy of
   * the last one, which can take an hour. Packets meanwhile carry times from before the sleep, so
   * no recovery check would pass until the encoder caught up.
   */
  std::atomic<bool> encoderBehind{false};
  static constexpr int64_t encoderLagLimitUs = 5000000;
  std::atomic<uintptr_t> targetWindow{0};
  std::atomic<uint32_t> targetProcess{0};
  std::atomic<bool> captureEnabled{false};
  std::atomic<bool> gameCapture{false}, gameReady{false};
  std::atomic<bool> captureImageReady{false};
  std::atomic<uint64_t> captureImageSince{0};
  uint64_t captureImageChecked = 0;
#ifdef _WIN32
  acroclip::windows::ScreenRecovery screenRecovery;
  acroclip::windows::MissingSince hookMissing;
  std::mutex blackWatchMutex;
  acroclip::windows::BlackWatch blackWatch;
  /** A security screen, like a UAC prompt or the lock screen, covers the desktop. */
  bool desktopCovered = false;
#endif
  acroclip::RecordingSize initialSize{0, 0};
  uint64_t initialSizeSince = 0;
  std::mutex captureSourceMutex;
  std::atomic<bool> windowCompatibility{false};
  uint64_t gameStarted = 0;
  json gameConfig;
  std::string refreshFailure;
  // After a hook timeout, a hidden game capture keeps trying to hook while
  // window capture records. Games that load slowly return to game capture.
  obs_source_t *hookProbe = nullptr;
  bool hookProbeMultiAdapter = false;
  uint64_t hookProbeChecked = 0;
  obs_volmeter_t *captureMeter = nullptr, *microphoneMeter = nullptr;
  struct MeterContext {
    Recorder *owner;
    bool microphone;
  } captureContext{this, false}, microphoneContext{this, true};
  std::atomic<float> captureLevel{0}, microphoneLevel{0};
  // When each level last came from its meter. A source that goes quiet stops calling back, so
  // its last level would otherwise ride along on every other source's message and freeze its bar.
  std::atomic<uint64_t> captureLevelAt{0}, microphoneLevelAt{0};
  std::atomic<float> capturePendingPeak{0}, microphonePendingPeak{0};
  static float heard(const std::atomic<float> &level, const std::atomic<uint64_t> &at) {
    return os_gettime_ns() - at.load() < 250000000ULL ? level.load() : 0.f;
  }
  float captureHeard() const { return heard(captureLevel, captureLevelAt); }
  float microphoneHeard() const { return heard(microphoneLevel, microphoneLevelAt); }
  std::atomic<uint64_t> lastMeterEvent{0};
  float captureVolume = 1, microphoneVolume = 1;
  bool captureMuted = false, microphoneMuted = false;
  uint64_t microphoneOpenedAt = 0;
  std::atomic<bool> captureAudioEnabled{true};
  std::atomic<bool> screenCapture{true};
  // A window the Linux portal shares has no known process, so it records like a screen.
  std::atomic<bool> portalWindow{false};
  std::mutex displayIdentityMutex;
  std::string selectedDisplayIdentity;
  uint64_t displayIdentityChecked = 0;
  bool displayIdentityAvailable = true;
  size_t bytes = 0;
  // Replay history is held in memory. Saves may briefly retain packets the
  // history has already released while they wait for the writer, up to half
  // the history limit again.
  size_t historyByteLimit = 512ULL * 1024 * 1024;
  size_t savingByteLimit() const { return historyByteLimit / 2; }
  uint64_t historyLimitedAt = 0;
  int seconds = 60, width = 1920, height = 1080, fps = 60;
  bool avoidOverlap = false;
  std::string encoder, sourceName, selectedSourceId;
  std::string bufferedSourceName, bufferedSourceId;
  std::string audioWarningCandidate;
  uint64_t audioWarningSince = 0;
  bool bufferedScreen = false;
#ifdef __linux__
  std::shared_ptr<acroclip::wayland::Capture> portalCapture;
  // Set instead of portalCapture while the desktop's own capture records.
  std::shared_ptr<acroclip::wayland::DirectCapture> directCapture;
  // The last portal screen while another source records. Auto switches back to
  // it without asking the user to pick the screen again. Out of the scene, OBS
  // hides the source, which pauses its stream.
  std::shared_ptr<acroclip::wayland::Capture> parkedPortal;
  // A portal request made while nothing records, until the user answers it.
  std::shared_ptr<acroclip::wayland::Capture> choosingPortal;
  // Bringing back the last choice for the preview. Past this time the desktop is
  // asking the user, who asked for nothing, so the request is withdrawn.
  uint64_t restoreDeadline = 0;
  /** The app's Capture page shows the preview. */
  bool previewWanted = false;
  // While nothing records, the preview shows the chosen screen or window on its own.
  json previewTarget;
  std::shared_ptr<acroclip::wayland::DirectCapture> previewCapture;
  obs_source_t *previewWindow = nullptr;
  bool previewPortal = false;
  /** The portal source the user just chose, while nothing records. Never one that would ask. */
  obs_source_t *parkedPreview() const {
    const std::string id = previewTarget.is_object() ? previewTarget.value("sourceId", "") : "";
    return parkedPortal && !direct && id == (parkedPortal->window() ? "portal:window" : "portal:screen") &&
                   parkedPortal->health().usable()
               ? parkedPortal->source()
               : nullptr;
  }
  uint64_t foregroundChecked = 0;
  bool foregroundFullscreen = false;
  std::shared_ptr<acroclip::wayland::DirectCapture> openDirect(const std::string &kind, const json &c) {
    const std::string id = c.value("sourceId", "");
    if (kind == "screen") {
      if (id.rfind("screen:", 0) != 0)
        throw std::runtime_error("The selected screen is unavailable");
      return direct->openScreen(id.substr(7), fps);
    }
    if (id.rfind("window:", 0) != 0)
      throw std::runtime_error("The selected application is unavailable");
    const uint64_t handle = std::stoull(id.substr(7));
    if (!direct->windowAvailable(handle, c.value("pid", uint32_t(0))))
      throw std::runtime_error("The selected application is unavailable or changed");
    return direct->openWindow(handle, fps);
  }
  void announcePortal(const acroclip::wayland::Capture &shared) {
    emit({{"event", "portal-choice"},
          {"window", shared.window()},
          {"chosen", true},
          {"width", obs_source_get_width(shared.source())},
          {"height", obs_source_get_height(shared.source())},
          {"portalRestoreToken", shared.restoreToken()}});
  }
  void followPortalChoice() {
    if (parkedPortal && !scene) {
      const auto health = parkedPortal->health();
      if (health.failed || health.closed) {
        emit({{"event", "portal-choice"}, {"window", parkedPortal->window()}, {"chosen", false}});
        endIdlePreview();
        parkedPortal.reset();
      }
    }
    if (!choosingPortal)
      return;
    const auto health = choosingPortal->health();
    const bool expired = restoreDeadline && !health.authorized && os_gettime_ns() > restoreDeadline;
    if (health.failed || health.closed || expired) {
      emit({{"event", "portal-choice"}, {"window", choosingPortal->window()}, {"chosen", false}});
      choosingPortal.reset();
    } else if (health.working()) {
      announcePortal(*choosingPortal);
      // Held for the preview and the next start, which then need not ask again.
      parkedPortal = std::move(choosingPortal);
    }
  }
  // A start replaces the video settings itself, so it skips the wait for the idle ones.
  void endIdlePreview(bool starting = false) {
    if (!previewPortal && !previewCapture && !previewWindow)
      return;
    previewPortal = false;
    acroclip::preview::hide();
    previewCapture.reset();
    obs_source_release(previewWindow);
    previewWindow = nullptr;
    obs_wait_for_destroy_queue();
    if (!scene && !starting)
      idleVideo();
  }
  void syncPreview() {
    const bool recording = scene != nullptr;
    auto *parked = previewWanted && !recording ? parkedPreview() : nullptr;
    const bool target = previewWanted && !recording && previewTarget.is_object();
    const bool window = target && !direct && acroclip::wayland::enabled() &&
                        previewTarget.value("sourceId", "").rfind("window:", 0) == 0;
    const bool idle = parked || window || (target && direct);
    if (!idle)
      endIdlePreview();
    // The temporary profile before the source reports its size is not worth showing.
    if (previewWanted && recording && !waitingForPresetSize)
      acroclip::preview::show();
    else if (!idle)
      acroclip::preview::hide();
    if (!idle || previewCapture || previewPortal || previewWindow)
      return;
    if (parked)
      previewPortal = true;
    else if (window) {
      const auto id = std::stoull(previewTarget.value("sourceId", "").substr(7));
      if (!x11Available(uintptr_t(id), previewTarget.value("pid", uint32_t(0))))
        throw std::runtime_error("The selected X11 application is unavailable or changed");
      obs_data_t *settings = obs_data_create();
      obs_data_set_int(settings, "window", int64_t(id));
      obs_data_set_int(settings, "fps", 15);
      previewWindow = obs_source_create_private("acroclip_x11_window", "Preview", settings);
      obs_data_release(settings);
      if (!previewWindow)
        throw std::runtime_error("The X11 application could not be previewed");
    } else
      previewCapture = openDirect(previewTarget.value("sourceKind", "screen"), previewTarget);
    idleVideo(15);
    acroclip::preview::show(parked ? parked : previewWindow ? previewWindow : previewCapture->source());
  }
#endif
public:
#ifdef __linux__
  // Asks the portal while nothing records. The answer arrives through status.
  void choosePortal(const json &c) {
    if (!acroclip::wayland::enabled() || direct)
      throw std::runtime_error("This desktop has no system picker");
    if (scene)
      throw std::runtime_error("Choose while capture is off, or switch the source");
    endIdlePreview();
    parkedPortal.reset();
    const std::string token = c.value("restoreToken", "");
    restoreDeadline = !c.value("silent", false) ? 0 : os_gettime_ns() + 3'000'000'000ULL;
    choosingPortal = acroclip::wayland::createPortal(c.value("window", false), token);
  }
  void preview(const json &c) {
    previewWanted = c.value("shown", false);
    const json target = c.contains("target") ? c["target"] : json();
    if (target != previewTarget)
      endIdlePreview();
    previewTarget = target;
    syncPreview();
  }
  // Nothing shows or records the shared screen anymore. Its token brings it back.
  void releasePortal() {
    if (scene)
      return;
    endIdlePreview();
    parkedPortal.reset();
    choosingPortal.reset();
  }
#endif
  Recorder() {
    captureMeter = obs_volmeter_create(OBS_FADER_LOG);
    microphoneMeter = obs_volmeter_create(OBS_FADER_LOG);
    auto callback = [](void *data, const float *, const float *peak,
                       const float *) {
      auto *context = static_cast<MeterContext *>(data);
      auto *r = context->owner;
      float value = 0;
      for (size_t i = 0; i < 2; i++)
        if (std::isfinite(peak[i]))
          value =
              std::max(value, std::clamp((peak[i] + 60.f) / 60.f, 0.f, 1.f));
      (context->microphone ? r->microphoneLevel : r->captureLevel) = value;
      (context->microphone ? r->microphoneLevelAt : r->captureLevelAt) = os_gettime_ns();
      accumulatePeak(context->microphone ? r->microphonePendingPeak : r->capturePendingPeak, value);
      uint64_t now = os_gettime_ns(), last = r->lastMeterEvent.load();
      if (r->active && r->metersWanted && now - last >= 33000000 &&
          r->lastMeterEvent.compare_exchange_strong(last, now)) {
        emit({{"event", "audio-levels"},
              {"capture", std::max(r->captureHeard(), r->capturePendingPeak.exchange(0))},
              {"microphone", std::max(r->microphoneHeard(), r->microphonePendingPeak.exchange(0))}});
      }
    };
    obs_volmeter_add_callback(captureMeter, callback, &captureContext);
    obs_volmeter_add_callback(microphoneMeter, callback, &microphoneContext);
    clipWriter = std::make_unique<acroclip::ClipWriter>(
        muxExecutable, [](const acroclip::ClipResult &result) {
          if (result.saved)
            emit({{"event", "saved"},
                  {"requestId", result.request.id},
                  {"path", result.request.path},
                  {"previousFootage", result.secondsSinceCapture > 0.25},
                  {"secondsSinceCapture", result.secondsSinceCapture},
                  {"source", result.request.source},
                  {"sourceId", result.request.sourceId},
                  {"overlapSeconds", result.overlapSeconds}});
          else
            emit({{"event", "error"},
                  {"requestId", result.request.id},
                  {"message", result.error}});
        });
  }
  /** Waits for queued clip writes. Exiting straight after keeps every saved file complete. */
  void finishWrites() { clipWriter->finish(); }
  ~Recorder() {
    blog(LOG_INFO, "Recorder shutdown: stopping capture");
    stop(true);
    blog(LOG_INFO, "Recorder shutdown: finishing clip writes");
    clipWriter->finish();
    release();
    obs_volmeter_destroy(captureMeter);
    obs_volmeter_destroy(microphoneMeter);
    blog(LOG_INFO, "Recorder shutdown: resources released");
  }
private:
  void releaseEncoders() {
    if (output) {
      obs_output_release(output);
      output = nullptr;
    }
    if (video) {
      obs_encoder_release(video);
      video = nullptr;
    }
    for (auto *a : audio)
      obs_encoder_release(a);
    audio.clear();
  }
  void release() {
    waitingForPresetSize = false;
    initialSize = {0, 0};
    initialSizeSince = 0;
    listeningSource.clear();
    listeningFailure.clear();
    listeningDevice.clear();
    listeningRequestedDevice.clear();
    monitoring = false;
    audioWarningCandidate.clear();
    audioWarningSince = 0;
    captureEnabled = false;
    gameCapture = false;
    gameReady = false;
    windowCompatibility = false;
    releaseHookProbe();
    obs_volmeter_detach_source(captureMeter);
    obs_volmeter_detach_source(microphoneMeter);
    captureLevel = 0;
    microphoneLevel = 0;
    capturePendingPeak = 0;
    microphonePendingPeak = 0;
#ifdef __linux__
    // Audio monitoring releases sources too, and the idle preview outlives that.
    if (scene || !previewWanted)
      acroclip::preview::hide();
#endif
    releaseEncoders();
    obs_set_output_source(0, nullptr);
    obs_set_output_source(1, nullptr);
    obs_set_output_source(2, nullptr);
    for (uint32_t channel = 3; channel < 8; channel++)
      obs_set_output_source(channel, nullptr);
    {
      std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
      for (auto &extra : additionalAudio) {
        extra.metering.reset();
#ifdef __linux__
        if (extra.application)
          destroyApplicationAudio(extra.application);
        else
#endif
            if (extra.source) {
#ifdef __APPLE__
          acroclip::macos::forgetInput(extra.source);
#endif
#ifdef _WIN32
          audioHealth.forget(extra.source);
#endif
          obs_source_release(extra.source);
        }
      }
      additionalAudio.clear();
      audioNames.clear();
      filterChains.clear();
#ifdef __linux__
      destroyApplicationAudio(applicationAudio);
      applicationAudio = nullptr;
#endif
      if (desktop) {
#ifdef _WIN32
        audioHealth.forget(desktop);
#endif
        obs_source_release(desktop);
        desktop = nullptr;
      }
      if (mic) {
#ifdef __APPLE__
        acroclip::macos::forgetInput(mic);
#endif
#ifdef _WIN32
        audioHealth.forget(mic);
#endif
        obs_source_release(mic);
        mic = nullptr;
      }
    }
    if (scene) {
      obs_scene_release(scene);
      scene = nullptr;
    }
    if (capture) {
      obs_source_release(capture);
      capture = nullptr;
    }
#ifdef __linux__
    std::atomic_store(&portalCapture,
                      std::shared_ptr<acroclip::wayland::Capture>{});
    std::atomic_store(&directCapture,
                      std::shared_ptr<acroclip::wayland::DirectCapture>{});
#endif
    item = nullptr;
    obs_wait_for_destroy_queue();
  }
public:
  void stop(bool shuttingDown = false) {
    // Drain accepted requests to their original timestamps before stopping.
    for (int i = 0; i < 100 && active; i++) {
      {
        std::lock_guard<std::mutex> lock(mutex);
        if (requests.empty())
          break;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(5));
    }
    active = false;
    {
      std::lock_guard<std::mutex> lock(mutex);
      for (auto &r : requests)
        snapshot(r);
      requests.clear();
    }
    if (output && obs_output_active(output))
      obs_output_force_stop(output);
    {
      std::lock_guard<std::mutex> lock(mutex);
      ring.clear();
      bufferedSourceName.clear();
      bufferedSourceId.clear();
      bytes = 0;
      historyLimitedAt = 0;
      streamHeaders.clear();
      encoderFailed = false;
      encoderBehind = false;
      captureInterrupted = false;
      deliveryInterrupted = false;
      lastVideoClock = 0;
      recoveryBoundary = 0;
    }
#ifdef __linux__
    if (shuttingDown)
      endIdlePreview(true);
    // Audio monitoring also releases sources, so only a stop ends a screen share nothing records.
    // One the Capture page is showing stays for the preview.
    parkedPortal.reset();
    choosingPortal.reset();
    if (auto shared = std::atomic_load(&portalCapture);
        shared && previewWanted && !shuttingDown && shared->health().working()) {
      announcePortal(*shared);
      parkedPortal = std::move(shared);
    }
#endif
    release();
    // A normal stop keeps OBS ready for monitoring and another recording.
    // Process shutdown must not initialize a fresh graphics pipeline.
    if (!shuttingDown) {
      idleVideo();
#ifdef __linux__
      try {
        syncPreview();
      } catch (const std::exception &error) {
        blog(LOG_INFO, "Preview: %s", error.what());
      }
#endif
    }
  }
private:
  bool targetAvailable() {
    if (waitingForPresetSize) return false;
    if (!captureEnabled)
      return false;
    if (gameCapture && !gameReady)
      return false;
#ifdef _WIN32
    // Asked first, so a screen source that's reopening isn't asked for its size meanwhile.
    if (!captureImageReady)
      return false;
    {
      std::lock_guard<std::mutex> sourceLock(captureSourceMutex);
      if (!capture || !obs_source_get_width(capture) || !obs_source_get_height(capture)) {
        captureImageReady = false;
        captureImageSince = 0;
        return false;
      }
    }
    if (screenCapture) {
      std::lock_guard<std::mutex> lock(displayIdentityMutex);
      if (!selectedDisplayIdentity.empty()) {
        uint64_t now = os_gettime_ns();
        if (now - displayIdentityChecked < 200000000)
          return displayIdentityAvailable;
        displayIdentityChecked = now;
        displayIdentityAvailable = monitorHandle(selectedDisplayIdentity) != nullptr;
        if (!displayIdentityAvailable)
          return false;
      }
    }
    HWND window = reinterpret_cast<HWND>(targetWindow.load());
    if (window &&
        (!IsWindow(window) || IsIconic(window) || !IsWindowVisible(window)))
      return false;
    if (window) {
      DWORD pid = 0;
      GetWindowThreadProcessId(window, &pid);
      if (pid != targetProcess.load())
        return false;
    }
#endif
#ifdef __APPLE__
    return acroclip::macos::targetAvailable(targetWindow.load());
#endif
#ifdef __linux__
    if (const auto opened = std::atomic_load(&directCapture))
      return opened->working() &&
             (screenCapture ||
              direct->windowAvailable(targetWindow.load(), targetProcess.load()));
    if (acroclip::wayland::enabled() && screenCapture) {
      auto portal = std::atomic_load(&portalCapture);
      return portal && portal->health().working();
    }
    if (!screenCapture && !windowCompatibility && captureTextureFailure)
      return false;
    if (windowCompatibility && !x11CompatibilityAvailable(targetWindow.load()))
      return false;
    return x11Available(targetWindow.load(), targetProcess.load());
#endif
    return true;
  }
  /**
   * Starts the encoders and the video loop over. Footage from before can't share the new stream
   * headers, so accepted saves take it now and the history starts again.
   */
  void restartEncoding(acroclip::RecordingSize size) {
    active=false;
    if(output && obs_output_active(output))obs_output_force_stop(output);
    {
      std::lock_guard<std::mutex> lock(mutex);
      for (auto &request : requests) snapshot(request);
      requests.clear();
      ring.clear();
      bytes = 0;
      historyLimitedAt = 0;
      streamHeaders.clear();
      captureInterrupted = false;
      deliveryInterrupted = false;
      lastVideoClock = 0;
      recoveryBoundary = 0;
      bufferedSourceName.clear();
      bufferedSourceId.clear();
    }
    encoderBehind = false;
    releaseEncoders();
    obs_wait_for_destroy_queue();
    width=size.width;height=size.height;
    configureVideoOutput();
    captureImageSince = 0;
    captureImageReady = false;
#ifdef _WIN32
    resetBlackWatch();
#endif
    vec2 bounds{float(width),float(height)},pos{width/2.f,height/2.f};
    obs_sceneitem_set_bounds(item,&bounds);obs_sceneitem_set_pos(item,&pos);
    startEncoding(sessionConfiguration,sessionCQ);
  }
  void refreshCapture() {
#ifdef _WIN32
    desktopCovered = acroclip::windows::desktopCovered();
    refreshImageState();
#endif
    if (active && waitingForPresetSize && capture && obs_source_get_width(capture) >= 64 && obs_source_get_height(capture) >= 64) {
      const acroclip::RecordingSize pixels{int(obs_source_get_width(capture)), int(obs_source_get_height(capture))};
      const auto now = os_gettime_ns();
      if (pixels.width != initialSize.width || pixels.height != initialSize.height) {
        initialSize = pixels;
        initialSizeSince = now;
        return;
      }
      if (now - initialSizeSince < 500000000ULL) return;
      bool imageReady = true;
#ifdef _WIN32
      // An imageless source falls through to the capture-method fallback below.
      imageReady = captureImageReady;
#endif
      if (imageReady) try {
#ifdef __linux__
        if (const auto opened = std::atomic_load(&directCapture)) {
          if (!opened->working()) return;
        } else if (acroclip::wayland::enabled() && screenCapture) {
          auto portal=std::atomic_load(&portalCapture);
          if (!portal || !portal->health().working()) return;
        }
#endif
        const auto size=recordingSize(sessionConfiguration,{int(obs_source_get_width(capture)),int(obs_source_get_height(capture))});
        if (video && size.width == width && size.height == height) {
          // A source switch that fits the current canvas keeps its encoders.
          waitingForPresetSize = false;
          return;
        }
        waitingForPresetSize=false;
        restartEncoding(size);
      } catch(const std::exception &error) {
        const std::string message=error.what();stop();emit({{"event","fatal"},{"message",message}});
      }
      if (imageReady) return;
    }
    if (active && encoderBehind) try {
      blog(LOG_WARNING, "The encoder fell behind real time, likely after sleep. Starting it again");
      restartEncoding({width, height});
    } catch(const std::exception &error) {
      const std::string message=error.what();stop();emit({{"event","fatal"},{"message",message}});
      return;
    }

#ifdef _WIN32
    if (!capture)
      return;
    refreshImageState();
    if (screenCapture) {
      recoverScreen();
      return;
    }
    // A chosen window that closed is the app's to follow: Auto moves on to the next game or
    // waits. Trying another capture method on it would only fail.
    if (const auto window = reinterpret_cast<HWND>(targetWindow.load()); window && !IsWindow(window))
      return;
    if (!gameCapture) {
      if (hookProbe) {
        checkHookProbe();
        return;
      }
      if (!gameConfig.contains("captureMethod") &&
          selectedWindowFullscreen(
              reinterpret_cast<HWND>(targetWindow.load()))) {
        json fullscreen = gameConfig;
        fullscreen["captureMethod"] = "game";
        source(fullscreen);
        emit({{"event", "capture-method"},
              {"method", "game"},
              {"reason",
               "Using game capture for the selected fullscreen application"}});
      }
      return;
    }
    calldata_t data{};
    calldata_init(&data);
    bool called = proc_handler_call(obs_source_get_proc_handler(capture),
                                    "get_hooked", &data);
    gameReady = called && calldata_bool(&data, "hooked");
    calldata_free(&data);
    if (!gameConfig.value("multiAdapter", false) && sharedTextureFailure.exchange(false)) {
      // Retry before giving up on game capture. Window capture can show black
      // for exclusive fullscreen games.
      json multiAdapter = gameConfig;
      multiAdapter["multiAdapter"] = true;
      multiAdapter["captureMethod"] = "game";
      source(multiAdapter);
      emit({{"event", "capture-method"},
            {"method", "game"},
            {"reason", "This game renders on another GPU. Using multi-adapter game capture"}});
      return;
    }
    // A game that ran fine and is hooking again, as after a resolution change, gets the full wait too.
    if (hookMissing.missingFor(std::chrono::seconds(3), gameReady, desktopCovered, std::chrono::steady_clock::now())) {
      json fallback = gameConfig;
      fallback["captureMethod"] = "window";
      fallback["hookFallback"] = true;
      source(fallback);
      emit({{"event", "capture-method"},
            {"method", "window"},
            {"reason", "Game capture could not hook this application. "
                       "Capturing the same application window"}});
    }
#endif
  }
#ifdef _WIN32
  void startHookProbe(obs_data_t *base, bool multiAdapter) {
    std::unique_ptr<obs_data_t, decltype(&obs_data_release)> settings(obs_data_create(), &obs_data_release);
    obs_data_apply(settings.get(), base);
    releaseHookProbe();
    obs_data_set_string(settings.get(), "capture_mode", "window");
    obs_data_set_bool(settings.get(), "capture_cursor", true);
    obs_data_set_bool(settings.get(), "anti_cheat_hook", true);
    obs_data_set_bool(settings.get(), "sli_compatibility", multiAdapter);
    sharedTextureFailure = false;
    hookProbe = obs_source_create_private("game_capture", "Capture probe", settings.get());
    if (!hookProbe)
      return;
    // Silent until promoted. Game capture only hooks while its source shows.
    obs_source_set_audio_mixers(hookProbe, 0);
    obs_source_inc_showing(hookProbe);
    hookProbeMultiAdapter = multiAdapter;
    hookProbeChecked = 0;
  }
  void checkHookProbe() {
    if (!hookProbeMultiAdapter && sharedTextureFailure.exchange(false)) {
      std::unique_ptr<obs_data_t, decltype(&obs_data_release)> settings(obs_source_get_settings(hookProbe), &obs_data_release);
      startHookProbe(settings.get(), true);
      return;
    }
    const uint64_t now = os_gettime_ns();
    if (now - hookProbeChecked < 1000000000ULL)
      return;
    hookProbeChecked = now;
    calldata_t data{};
    calldata_init(&data);
    const bool hooked = proc_handler_call(obs_source_get_proc_handler(hookProbe), "get_hooked", &data) && calldata_bool(&data, "hooked");
    calldata_free(&data);
    if (!hooked || !sourceDrawsImage(hookProbe, obs_source_get_width(hookProbe), obs_source_get_height(hookProbe)))
      return;
    promoteHookProbe();
  }
  // The probe captures the same application, so the history stays continuous.
  // A full source switch would end it.
  void promoteHookProbe() {
    obs_source_t *next = hookProbe;
    hookProbe = nullptr;
    obs_source_set_audio_mixers(next, 3);
    obs_source_set_volume(next, captureVolume);
    obs_source_set_muted(next, captureMuted || !captureAudioEnabled);
    {
      std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
      applyFilters("capture", next);
    }
    obs_volmeter_detach_source(captureMeter);
    obs_sceneitem_t *previous = item;
    item = obs_scene_add(scene, next);
    placeItem();
    if (previous)
      obs_sceneitem_remove(previous);
    obs_source_dec_showing(next);
    {
      std::lock_guard<std::mutex> sourceLock(captureSourceMutex);
      if (capture)
        obs_source_release(capture);
      capture = next;
    }
    gameCapture = true;
    gameReady = true;
    captureImageSince = os_gettime_ns();
    captureImageReady = true;
    gameStarted = os_gettime_ns();
    hookMissing.reset(std::chrono::steady_clock::now());
    gameConfig["captureMethod"] = "game";
    gameConfig.erase("hookFallback");
    if (hookProbeMultiAdapter)
      gameConfig["multiAdapter"] = true;
    obs_volmeter_attach_source(captureMeter, next);
    emit({{"event", "capture-method"},
          {"method", "game"},
          {"reason", "The game finished loading. Using game capture"}});
  }
#endif
  void releaseHookProbe() {
    if (!hookProbe)
      return;
    obs_source_dec_showing(hookProbe);
    obs_source_release(hookProbe);
    hookProbe = nullptr;
  }
  void placeItem() {
    obs_sceneitem_set_bounds_type(item, OBS_BOUNDS_SCALE_INNER);
    vec2 bounds{float(width), float(height)};
    obs_sceneitem_set_bounds(item, &bounds);
    obs_sceneitem_set_bounds_alignment(item, OBS_ALIGN_CENTER);
    obs_sceneitem_set_alignment(item, OBS_ALIGN_CENTER);
    vec2 pos{width / 2.f, height / 2.f};
    obs_sceneitem_set_pos(item, &pos);
  }
#ifdef _WIN32
  /** Draws the source small and reads it back. Empty when it drew nothing. */
  std::optional<acroclip::windows::PictureSamples> sampleSource(obs_source_t *source, uint32_t sourceWidth, uint32_t sourceHeight) {
    if (!sourceWidth || !sourceHeight) return std::nullopt;
    // A drawable black frame is valid. Clearing to a distinct transparent color
    // lets us detect drawing without mistaking a missing texture for black video.
    constexpr uint32_t side = acroclip::windows::PictureSamples::side;
    std::optional<acroclip::windows::PictureSamples> result;
    obs_enter_graphics();
    {
      std::unique_ptr<gs_texrender_t, decltype(&gs_texrender_destroy)> target(gs_texrender_create(GS_RGBA, GS_ZS_NONE), &gs_texrender_destroy);
      std::unique_ptr<gs_stagesurf_t, decltype(&gs_stagesurface_destroy)> surface(gs_stagesurface_create(side, side, GS_RGBA), &gs_stagesurface_destroy);
      if (target && surface) for (int pass = 0; pass < 2 && !result; ++pass) {
        gs_texrender_reset(target.get());
        if (!gs_texrender_begin(target.get(), side, side)) break;
        vec4 clear;
        vec4_set(&clear, pass == 0 ? 1.f : 0.f, pass == 0 ? 0.f : 1.f, 1.f, 0.f);
        gs_clear(GS_CLEAR_COLOR, &clear, 0, 0);
        gs_ortho(0, float(sourceWidth), 0, float(sourceHeight), -100, 100);
        gs_blend_state_push();
        gs_reset_blend_state();
        obs_source_video_render(source);
        gs_blend_state_pop();
        gs_texrender_end(target.get());
        gs_stage_texture(surface.get(), gs_texrender_get_texture(target.get()));
        uint8_t *pixels = nullptr;
        uint32_t stride = 0;
        if (gs_stagesurface_map(surface.get(), &pixels, &stride)) {
          bool drawn = false;
          acroclip::windows::PictureSamples samples;
          for (uint32_t y = 0; y < side; ++y)
            for (uint32_t x = 0; x < side; ++x) {
              const auto *pixel = pixels + y * stride + x * 4;
              if (pixel[0] == (pass == 0 ? 255 : 0) && pixel[1] == (pass == 0 ? 0 : 255) && pixel[2] == 255 && pixel[3] == 0) continue;
              drawn = true;
              samples.add(pixel[0], pixel[1], pixel[2]);
            }
          if (drawn) result = samples;
          gs_stagesurface_unmap(surface.get());
        }
      }
    }
    obs_leave_graphics();
    return result;
  }
  bool sourceDrawsImage(obs_source_t *source, uint32_t sourceWidth, uint32_t sourceHeight) {
    return sampleSource(source, sourceWidth, sourceHeight).has_value();
  }
  std::string displayIdentity() {
    std::lock_guard<std::mutex> lock(displayIdentityMutex);
    return selectedDisplayIdentity;
  }
  /**
   * The capture is black while Windows plainly shows something on that screen. A loading screen or
   * a black desktop is black in both. The capture is sampled on both sides of the screen, so a
   * picture that changes in between never counts. This reads the screen back, so it isn't cheap.
   */
  bool falselyBlack(obs_source_t *source) {
    const auto black = [&] {
      const auto samples = sampleSource(source, obs_source_get_width(source), obs_source_get_height(source));
      return samples && samples->black();
    };
    if (!black()) return false;
    const auto shown = acroclip::windows::screenSamples(monitorHandle(displayIdentity()));
    return shown && shown->plainlyLit() && black();
  }
  void refreshImageState() {
    const uint64_t now = os_gettime_ns();
    std::unique_ptr<obs_source_t, decltype(&obs_source_release)> source(nullptr, &obs_source_release);
    {
      std::lock_guard<std::mutex> sourceLock(captureSourceMutex);
      if (!capture || !obs_source_get_width(capture) || !obs_source_get_height(capture)) {
        captureImageSince = 0;
        captureImageReady = false;
        captureImageChecked = 0;
        return;
      }
      if (captureImageReady || now - captureImageChecked < 250000000ULL) return;
      source.reset(obs_source_get_ref(capture));
    }
    captureImageChecked = now;
    // Never hold captureSourceMutex while acquiring the graphics context.
    // Encoder callbacks may check availability from a graphics-owned thread.
    const auto samples = sampleSource(source.get(), obs_source_get_width(source.get()), obs_source_get_height(source.get()));
    if (!samples) return;
    // Accepting a picture starts a new history, so a false one would also cost the good footage.
    if (screenCapture && samples->black() && (desktopCovered || falselyBlack(source.get()))) return;
    captureImageSince = now;
    captureImageReady = true;
  }
  /** Stops taking footage from the capture until it shows a picture again. */
  void forgetPicture() {
    std::lock_guard<std::mutex> sourceLock(captureSourceMutex);
    captureImageReady = false;
    captureImageSince = 0;
    captureImageChecked = 0;
  }
  void resetBlackWatch() {
    std::lock_guard<std::mutex> lock(blackWatchMutex);
    blackWatch.reset();
  }
  bool blackLookDue() {
    std::lock_guard<std::mutex> lock(blackWatchMutex);
    return blackWatch.due(std::chrono::steady_clock::now());
  }
  void recoverScreen() {
    using acroclip::windows::ScreenMethod;
    using acroclip::windows::ScreenStep;
    const auto now = std::chrono::steady_clock::now();
    HMONITOR monitor = nullptr;
    const auto connected = [&] { return (monitor = monitorHandle(displayIdentity())) != nullptr; };
    // A disconnected screen has nothing to reopen. The source finds it again by its identity.
    if (!captureImageReady && !desktopCovered && !connected()) return;
    if (captureImageReady && !desktopCovered && blackLookDue() && falselyBlack(capture)) {
      blog(LOG_WARNING, "The screen capture is black but the screen isn't. Opening it again");
      forgetPicture();
      resetBlackWatch();
      screenRecovery.distrust(now);
    }
    const auto step = screenRecovery.next(captureImageReady, desktopCovered, now, [&] { return connected() && duplicable(monitor); });
    if (step == ScreenStep::none) return;
    // Only an upgrade. Windows can leave a screen out for a moment while displays change.
    if (step == ScreenStep::reopen && screenMethod(monitor) == ScreenMethod::duplication) screenRecovery.prefer(ScreenMethod::duplication);
    const ScreenMethod method = screenRecovery.method();
    // Updating the source reopens it where it is. Replacing it would also reset its audio and canvas.
    forgetPicture();
    resetBlackWatch();
    std::unique_ptr<obs_data_t, decltype(&obs_data_release)> settings(obs_data_create(), &obs_data_release);
    obs_data_set_int(settings.get(), "method", int(method));
    obs_source_update(capture, settings.get());
    if (step == ScreenStep::reopen) return;
    blog(LOG_INFO, "Screen capture %s %s", step == ScreenStep::fallBack ? "falls back to" : "returns to",
         method == ScreenMethod::graphics ? "Windows Graphics Capture" : "desktop duplication");
    emit({{"event", "capture-method"},
          {"method", "screen"},
          {"reason", step == ScreenStep::fallBack ? "Trying another capture method for the selected screen"
                                                  : "Returning to the selected screen's usual capture method"}});
  }
  struct ScreenMonitor {
    std::string identity;
    acroclip::RecordingSize pixels;
  };
  // The app sends the screen's pixel bounds. Match them to a live monitor
  // and report its own size, since the app's bounds can be a pixel off.
  static std::optional<ScreenMonitor> screenMonitor(const json &bounds) {
    std::vector<std::pair<acroclip::ScreenRect, std::string>> monitors;
    EnumDisplayMonitors(
        nullptr, nullptr,
        [](HMONITOR h, HDC, LPRECT, LPARAM data) -> BOOL {
          auto *found = reinterpret_cast<std::vector<std::pair<acroclip::ScreenRect, std::string>> *>(data);
          MONITORINFOEXA info{};
          info.cbSize = sizeof(info);
          if (!GetMonitorInfoA(h, &info))
            return TRUE;
          DISPLAY_DEVICEA device{};
          device.cb = sizeof(device);
          const auto &r = info.rcMonitor;
          found->emplace_back(acroclip::ScreenRect{r.left, r.top, r.right, r.bottom},
                              EnumDisplayDevicesA(info.szDevice, 0, &device, EDD_GET_DEVICE_INTERFACE_NAME) ? device.DeviceID : info.szDevice);
          return TRUE;
        },
        reinterpret_cast<LPARAM>(&monitors));
    const long x = bounds.at("x").get<long>(), y = bounds.at("y").get<long>();
    const acroclip::ScreenRect wanted{x, y, x + bounds.at("width").get<long>(), y + bounds.at("height").get<long>()};
    std::vector<acroclip::ScreenRect> rects;
    for (const auto &monitor : monitors)
      rects.push_back(monitor.first);
    const int index = acroclip::matchScreenRect(wanted, rects);
    if (index < 0 || monitors[size_t(index)].second.empty())
      return std::nullopt;
    const auto &match = monitors[size_t(index)];
    return ScreenMonitor{match.second, {int(match.first.right - match.first.left), int(match.first.bottom - match.first.top)}};
  }
  // OBS's automatic choice uses WGC on any battery-powered multi-GPU system.
  // WGC repeated about 15% of frames at 60 fps where DXGI repeated under 1%,
  // so use DXGI whenever this monitor is attached to libOBS's adapter.
  // ScreenRecovery decides when a screen without an image tries the other.
  static acroclip::windows::ScreenMethod screenMethod(HMONITOR monitor) {
    obs_enter_graphics();
    const int index = gs_duplicator_get_monitor_index(monitor);
    obs_leave_graphics();
    return index == -1 ? acroclip::windows::ScreenMethod::graphics : acroclip::windows::ScreenMethod::duplication;
  }
  /** Windows would duplicate this screen now. Only for a screen this process isn't duplicating yet. */
  static bool duplicable(HMONITOR monitor) {
    obs_enter_graphics();
    const int index = gs_duplicator_get_monitor_index(monitor);
    gs_duplicator_t *duplicator = index == -1 ? nullptr : gs_duplicator_create(index);
    if (duplicator) gs_duplicator_destroy(duplicator);
    obs_leave_graphics();
    return duplicator != nullptr;
  }
  static HMONITOR monitorHandle(const std::string &identity) {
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
  static bool selectedWindowFullscreen(HWND window) {
    RECT rect{};
    MONITORINFO monitor{};
    monitor.cbSize = sizeof(monitor);
    return window && window != GetDesktopWindow() &&
           window != GetShellWindow() && !IsIconic(window) &&
           GetWindowRect(window, &rect) &&
           GetMonitorInfo(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST),
                          &monitor) &&
           rect.left <= monitor.rcMonitor.left &&
           rect.top <= monitor.rcMonitor.top &&
           rect.right >= monitor.rcMonitor.right &&
           rect.bottom >= monitor.rcMonitor.bottom;
  }
#endif
  /** `present` requires the device to be connected now. Otherwise Windows capture waits for it to connect. */
  obs_source_t *openMicrophone(const std::string &device, const std::string &name, bool present = true) {
    const char *type = microphoneType();
    if (device == "test-tone" && std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE")) {
      auto *source = obs_source_create_private("acroclip_test_tone", name.c_str(), nullptr);
      if (!source) throw std::runtime_error("The controlled microphone source could not be created");
      return source;
    }
#ifdef __APPLE__
    acroclip::macos::requireMicrophonePermission();
#endif
    std::unique_ptr<obs_properties_t, decltype(&obs_properties_destroy)> properties(
        obs_get_source_properties(type), &obs_properties_destroy);
    auto *devices = properties ? obs_properties_get(properties.get(), "device_id") : nullptr;
    bool found = false;
    if (devices)
      for (size_t index = 0; index < obs_property_list_item_count(devices); ++index)
        if (device == obs_property_list_item_string(devices, index) &&
            !obs_property_list_item_disabled(devices, index)) found = true;
#ifdef _WIN32
    if (!found && !present) blog(LOG_INFO, "Microphone %s isn't connected. Its track starts when it is", name.c_str());
#else
    present = true;
#endif
    if (!found && present) throw std::runtime_error("The microphone is unavailable. Choose an available input device");
    std::unique_ptr<obs_data_t, decltype(&obs_data_release)> settings(obs_data_create(), &obs_data_release);
    obs_data_set_string(settings.get(), "device_id", device.c_str());
    auto *source = obs_source_create_private(type, name.c_str(), settings.get());
    if (!source) throw std::runtime_error("The microphone could not be opened");
#ifdef __APPLE__
    acroclip::macos::watchInput(source);
#endif
#ifdef _WIN32
    audioHealth.watch(source);
#endif
    return source;
  }
  static bool inputWarming(const std::string &error, uint64_t openedAt) {
    // Opening a microphone is asynchronous. Its expected startup silence must
    // not interrupt video or erase history, but persistent failure still does.
    return openedAt && os_gettime_ns() - openedAt < 3000000000ULL &&
           (error == "Audio capture is starting" || error == "Audio capture is reconnecting");
  }
  void closeMicrophone(obs_source_t *&source, obs_volmeter_t *meter, uint32_t channel, const std::string &id) {
    if (!source) return;
    obs_source_set_muted(source, true);
    obs_source_set_monitoring_type(source, OBS_MONITORING_TYPE_NONE);
    if (listeningSource == id) {
      listeningSource.clear();
      listeningFailure.clear();
      listeningDevice.clear();
      listeningRequestedDevice.clear();
    }
    if (meter) obs_volmeter_detach_source(meter);
    obs_set_output_source(channel, nullptr);
#ifdef __APPLE__
    acroclip::macos::forgetInput(source);
#endif
#ifdef _WIN32
    audioHealth.forget(source);
#endif
    obs_source_release(source);
    source = nullptr;
  }
public:
  void setAudio(const json &c) {
    std::string source = c.at("source");
    float volume = c.at("volume");
    bool muted = c.at("muted");
    if (!std::isfinite(volume) || volume < 0 || volume > 4)
      throw std::runtime_error(
          "Audio volume must be between 0 and 400 percent");
    std::optional<acroclip::filters::Chain> filters;
    if (c.contains("filters")) filters = acroclip::filters::parseChain(c.at("filters"));
    std::unique_lock<std::mutex> audioLock(audioSourcesMutex);
    bool releasedInput = false;
    if (source == "capture") {
      captureVolume = volume;
      captureMuted = muted;
      obs_source_t *source =
#ifdef __APPLE__
          screenCapture ? desktop : capture;
#elif defined(__linux__)
          screenCapture ? desktop : applicationAudioSource(applicationAudio);
#else
          screenCapture ? desktop : capture;
#endif
      if (source) {
        obs_source_set_volume(source, volume);
        obs_source_set_muted(source, muted || !captureAudioEnabled);
      }
    } else if (source == "microphone") {
      microphoneVolume = volume;
      microphoneMuted = muted;
      if (muted && mic) {
        closeMicrophone(mic, microphoneMeter, 2, "microphone");
        microphoneLevel = 0;
        microphonePendingPeak = 0;
        releasedInput = true;
      } else if (!muted && !mic && sessionConfiguration.value("microphone", false)) {
        mic = openMicrophone(sessionConfiguration.value("microphoneDevice", std::string("default")), "Microphone");
        microphoneOpenedAt = os_gettime_ns();
        obs_source_set_volume(mic, volume);
        obs_source_set_audio_mixers(mic, 5);
        obs_volmeter_attach_source(microphoneMeter, mic);
        obs_set_output_source(2, mic);
      }
      if (mic) {
        obs_source_set_volume(mic, volume);
        obs_source_set_muted(mic, muted);
      }
    } else {
      auto found = std::find_if(
          additionalAudio.begin(), additionalAudio.end(),
          [&](const AdditionalAudio &value) { return value.id == source; });
      if (found == additionalAudio.end())
        throw std::runtime_error("Unknown audio source");
      if (found->managedInput) {
        if (muted) {
          releasedInput = found->source != nullptr;
          closeMicrophone(found->source, found->metering ? found->metering->meter : nullptr, found->outputChannel, found->id);
          found->setupFailure.clear();
          if (found->metering) found->metering->pendingPeak = 0;
          emit({{"event", "audio-levels"}, {"capture", captureHeard()}, {"microphone", microphoneHeard()}, {"additional", {{found->id, 0.f}}}});
        } else if (!found->source) {
          found->source = openMicrophone(found->deviceId, found->name);
          found->openedAt = os_gettime_ns();
          found->setupFailure.clear();
          if (!found->metering) found->metering = createMeter(found->id);
          obs_source_set_volume(found->source, volume);
          obs_source_set_audio_mixers(found->source, found->mixerMask);
          if (found->metering) obs_volmeter_attach_source(found->metering->meter, found->source);
          obs_set_output_source(found->outputChannel, found->source);
        }
      }
      if (found->source) {
        obs_source_set_volume(found->source, volume);
        obs_source_set_muted(found->source, muted);
      }
    }
    if (filters) filterChains[source] = std::move(*filters);
    applySourceFilters(source);
    audioLock.unlock();
    // Device destruction can join an audio thread. Do not hold the source lock
    // while waiting, and acknowledge mute only once OBS has released the input.
    if (releasedInput) obs_wait_for_destroy_queue();
  }
private:
  // Callers hold audioSourcesMutex.
  void applyFilters(const std::string &id, obs_source_t *source) {
    const auto found = filterChains.find(id);
    if (found != filterChains.end()) acroclip::filters::applyChain(source, found->second);
  }
  void applySourceFilters(const std::string &id) {
    const auto found = filterChains.find(id);
    if (found == filterChains.end()) return;
    if (id == "capture") {
#ifdef __linux__
      // PulseAudio application audio mixes verified streams in a scene, and
      // scenes do not run filters, so each stream carries the chain.
      if (!screenCapture) {
        setApplicationAudioFilters(applicationAudio, found->second);
        return;
      }
#endif
      acroclip::filters::applyChain(screenCapture ? desktop : capture, found->second);
    } else if (id == "microphone") {
      acroclip::filters::applyChain(mic, found->second);
    } else {
      for (auto &extra : additionalAudio) {
        if (extra.id != id) continue;
#ifdef __linux__
        if (extra.application) {
          setApplicationAudioFilters(extra.application, found->second);
          continue;
        }
#endif
        acroclip::filters::applyChain(extra.source, found->second);
      }
    }
  }
  std::string deviceAudioError(obs_source_t *source, uint64_t openedAt = 0) {
    if (!source || obs_source_muted(source)) return {};
    std::string error;
#ifdef __linux__
    error = linuxDeviceAudioError(source);
#elif defined(_WIN32)
    error = acroclip::windows::filteredDesktop(source) ? acroclip::windows::desktopAudioError(source) : audioHealth.error(source);
#elif defined(__APPLE__)
    error = acroclip::macos::audioError(source, 0, 0);
#endif
    return inputWarming(error, openedAt) ? std::string{} : error;
  }
  std::string additionalSourceError(AdditionalAudio &extra) {
#ifndef __APPLE__
    auto physical = deviceAudioError(extra.source, extra.openedAt);
    if (!physical.empty()) return physical;
#endif
#ifdef _WIN32
    if (extra.kind == "application" && !extra.executable.empty()) {
      // The source matches by executable, so whatever it hooked is this app, even after a restart.
      if (_stricmp(hookedExecutable(extra.source).c_str(), extra.executable.c_str()) == 0) {
        extra.hooked = true;
        return {};
      }
      return extra.hooked ? extra.name + " closed. The track stays silent until it opens again" : "Waiting for " + extra.name + " to open";
    }
#elif defined(__linux__)
    if (extra.application) {
      auto error = applicationAudioError(extra.application);
      if (!error.empty()) return error;
      if (!windowAvailable(extra.window, extra.pid, false)) return extra.name + " is unavailable";
    }
#elif defined(__APPLE__)
    auto error = acroclip::macos::audioError(extra.source, extra.window, extra.pid);
    if (!error.empty() && !inputWarming(error, extra.openedAt)) return error;
#endif
    return {};
  }
  // Problems that belong to one mixer track go to `issues` by track id ("capture" for source audio).
  // The mixer shows them on the track, so they stay out of the general audio warning.
  std::string additionalAudioError(std::map<std::string, std::string> *issues = nullptr) {
    std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
    std::string warning;
    std::map<std::string, std::string> found;
    auto route = [&](obs_source_t *source, const std::string &error, uint32_t mask) {
      if (source) obs_source_set_audio_mixers(source, error.empty() ? mask : 0);
    };
    const auto microphoneError = deviceAudioError(mic, microphoneOpenedAt);
    route(mic, microphoneError, 5);
    if (!microphoneError.empty()) warning = "Microphone: " + microphoneError;
    if (desktop && screenCapture && captureAudioEnabled) {
      const auto error = deviceAudioError(desktop);
#ifdef _WIN32
      // Filtered Desktop audio drops any stream it can't capture safely by itself. Unrouting it
      // for one process it can't open silenced every other app on the track.
      route(desktop, acroclip::windows::filteredDesktop(desktop) ? std::string{} : error, 3);
#else
      route(desktop, error, 3);
#endif
      if (!error.empty()) found["capture"] = error;
    }
    for (auto &extra : additionalAudio) {
      if (!extra.source) {
        if (!extra.setupFailure.empty()) found[extra.id] = extra.setupFailure;
        continue;
      }
      // Retain a silent encoded track while its source is unavailable. Recovery
      // restores routing, without pausing video or changing the user's mute.
      const auto error = obs_source_muted(extra.source) ? std::string{} : additionalSourceError(extra);
      route(extra.source, error, extra.mixerMask);
      if (!error.empty()) found[extra.id] = error;
    }
    if (issues) *issues = std::move(found);
    return warning;
  }
  std::string captureAudioError() {
#ifdef __linux__
    std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
    return applicationAudioError(applicationAudio);
#else
    return {};
#endif
  }
  std::shared_ptr<ExtraMeter> createMeter(const std::string &id) {
    auto metering = std::make_shared<ExtraMeter>();
    metering->owner = this;
    metering->id = id;
    metering->meter = obs_volmeter_create(OBS_FADER_LOG);
    obs_volmeter_add_callback(
        metering->meter,
        [](void *data, const float *, const float *peak, const float *) {
          auto *meter = static_cast<ExtraMeter *>(data);
          float value = 0;
          for (size_t channel = 0; channel < 2; channel++)
            if (std::isfinite(peak[channel]))
              value = std::max(
                  value, std::clamp((peak[channel] + 60.f) / 60.f, 0.f, 1.f));
          accumulatePeak(meter->pendingPeak, value);
          uint64_t now = os_gettime_ns(), last = meter->lastEvent.load();
          if ((meter->owner->active || meter->owner->monitoring) && meter->owner->metersWanted && now - last >= 33000000 &&
              meter->lastEvent.compare_exchange_strong(last, now))
            emit({{"event", "audio-levels"},
                  {"capture", meter->owner->captureHeard()},
                  {"microphone", meter->owner->microphoneHeard()},
                  {"additional", {{meter->id, meter->pendingPeak.exchange(0)}}}});
        },
        metering.get());
    return metering;
  }
#ifdef _WIN32
  /**
   * The match OBS's process audio capture expects. It matches by executable, so the source follows
   * the app rather than one window: a closed window or a restarted app is found again, and a window
   * of another app is never picked up in its place.
   */
  static std::string applicationAudioWindow(uintptr_t handle, uint32_t pid, std::string &executable) {
    auto window = reinterpret_cast<HWND>(handle);
    DWORD actual = 0;
    GetWindowThreadProcessId(window, &actual);
    if (!IsWindow(window) || actual != pid)
      throw std::runtime_error("The application audio target changed");
    dstr title{}, klass{}, exe{};
    ms_get_window_title(&title, window);
    ms_get_window_class(&klass, window);
    const bool identified = ms_get_window_exe(&exe, window) && exe.array && *exe.array;
    if (identified) executable = exe.array;
    for (auto *part : {&title, &klass, &exe}) {
      dstr_replace(part, "#", "#22");
      dstr_replace(part, ":", "#3A");
    }
    std::string match = std::string(title.array ? title.array : "") + ":" +
                        (klass.array ? klass.array : "") + ":" +
                        (exe.array ? exe.array : "");
    dstr_free(&title);
    dstr_free(&klass);
    dstr_free(&exe);
    if (!identified)
      throw std::runtime_error("The application audio target cannot be identified");
    return match;
  }
  /** Asks a process audio source which executable it hears now. Empty while it hears none. */
  static std::string hookedExecutable(obs_source_t *source, HWND *window = nullptr) {
    calldata_t state{};
    calldata_init(&state);
    std::string executable;
    if (proc_handler_call(obs_source_get_proc_handler(source), "get_hooked", &state) && calldata_bool(&state, "hooked")) {
      const char *exe = calldata_string(&state, "executable");
      const char *klass = calldata_string(&state, "class");
      const char *title = calldata_string(&state, "title");
      if (exe) executable = exe;
      if (window && exe && klass) *window = ms_find_window(INCLUDE_MINIMIZED, WINDOW_PRIORITY_EXE, klass, title ? title : "", exe);
    }
    calldata_free(&state);
    return executable;
  }
  uint64_t applicationAudioFollowedAt = 0;
  /**
   * When an application source hooks its restarted app, Desktop audio leaves the new process out
   * and Master routing sees its new identity, as it did for the first one. Every two seconds at most.
   */
  void followApplicationAudio() {
    const uint64_t now = os_gettime_ns();
    if (now - applicationAudioFollowedAt < 2000000000ULL) return;
    applicationAudioFollowedAt = now;
    bool moved = false;
    {
      std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
      for (auto &extra : additionalAudio) {
        if (extra.kind != "application" || !extra.source || extra.executable.empty()) continue;
        HWND window = nullptr;
        if (_stricmp(hookedExecutable(extra.source, &window).c_str(), extra.executable.c_str()) != 0 || !window) continue;
        DWORD pid = 0;
        if (!GetWindowThreadProcessId(window, &pid) || !pid || pid == extra.pid) continue;
        blog(LOG_INFO, "Audio source %s follows its app to a new process", extra.name.c_str());
        extra.pid = pid;
        extra.window = reinterpret_cast<uintptr_t>(window);
        if (sessionConfiguration.contains("audioSources") && sessionConfiguration["audioSources"].is_array())
          for (auto &configured : sessionConfiguration["audioSources"])
            if (configured.value("id", std::string()) == extra.id) configured["pid"] = pid;
        moved = true;
      }
    }
    if (!moved) return;
    configureDesktopExclusions(sessionConfiguration);
    routeMaster();
  }
#endif
public:
  /**
   * Fills the silent track of an application source that wasn't open when capture started, once
   * the app is. The track already exists, so the buffer keeps running. Windows only.
   */
  void attachAudio(const json &c) {
#ifdef _WIN32
    // Commands run one at a time on this thread, so start and stop can't interleave. The packet
    // lock stays free, since opening the source can take a moment.
    if (!active) throw std::runtime_error("Capture isn't running");
    const json &settings = c.at("settings");
    const std::string id = settings.at("id").get<std::string>();
    const std::string identity = settings.value("sourceId", "");
    if (identity.rfind("window:", 0) != 0) throw std::runtime_error("Choose an available application audio source");
    const uintptr_t handle = std::stoull(identity.substr(7));
    const uint32_t pid = settings.at("pid").get<uint32_t>();
    AdditionalAudio *extra = nullptr;
    for (auto &value : additionalAudio)
      if (value.id == id) extra = &value;
    if (!extra || extra->kind != "application") throw std::runtime_error("Unknown audio source");
    if (extra->source) return;
    std::string executable;
    const std::string match = applicationAudioWindow(handle, pid, executable);
    std::unique_ptr<obs_data_t, decltype(&obs_data_release)> data(obs_data_create(), &obs_data_release);
    obs_data_set_string(data.get(), "window", match.c_str());
    obs_data_set_int(data.get(), "priority", WINDOW_PRIORITY_EXE);
    obs_source_t *created = obs_source_create_private("wasapi_process_output_capture", extra->name.c_str(), data.get());
    if (!created) throw std::runtime_error("The additional audio source could not be opened");
    {
      std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
      extra->window = handle;
      extra->pid = pid;
      extra->executable = executable;
      extra->source = created;
      extra->setupFailure.clear();
      obs_source_set_audio_mixers(created, extra->mixerMask);
      audioHealth.watch(created);
      if (!extra->metering) extra->metering = createMeter(extra->id);
      obs_volmeter_attach_source(extra->metering->meter, created);
    }
    // Desktop audio now leaves this app to its own track, so Master doesn't hear it twice.
    if (sessionConfiguration.contains("audioSources") && sessionConfiguration["audioSources"].is_array())
      for (auto &configured : sessionConfiguration["audioSources"])
        if (configured.value("id", std::string()) == id) {
          configured["enabled"] = true;
          configured["pid"] = pid;
          configured["sourceId"] = identity;
        }
    configureDesktopExclusions(sessionConfiguration);
    routeMaster();
    obs_set_output_source(extra->outputChannel, created);
    setAudio({{"source", id},
              {"volume", settings.value("volume", 1.f)},
              {"muted", settings.value("muted", false)},
              {"filters", settings.value("filters", json::array())}});
    blog(LOG_INFO, "Audio source %s attached after its app opened", extra->name.c_str());
#else
    (void)c;
    throw std::runtime_error("Attaching application audio during capture is available on Windows only");
#endif
  }
private:
  void configureDesktopExclusions(const json &config) {
#if defined(_WIN32) || defined(__linux__) || defined(__APPLE__)
    std::vector<uint32_t> excluded;
    if (config.value("applicationPid", 0u)) excluded.push_back(config.value("applicationPid", 0u));
    for (const auto &extra : config.value("audioSources", json::array()))
      if (extra.value("enabled", true) && extra.value("kind", std::string{}) == "application") excluded.push_back(extra.value("pid", 0u));
    if (!monitoring && captureEnabled && !screenCapture && captureAudioEnabled && targetProcess) excluded.push_back(targetProcess);
#ifdef _WIN32
    acroclip::windows::setDesktopExclusions(excluded);
#elif defined(__linux__)
    setLinuxDesktopExclusions(excluded);
#else
    acroclip::macos::setDesktopExclusions(excluded);
#endif
#endif
  }
  void setupAdditionalAudio(const json &config) {
    configureDesktopExclusions(config);
    auto sources = config.value("audioSources", json::array());
    const bool automatic=config.value("automaticMaster",false);
    if (!sources.is_array() || sources.size() > (monitoring ? 5u : automatic ? (config.value("sourceAudioPresent",false)?4u:5u) : 3u))
      throw std::runtime_error("The recorder supports up to five audio sources");
    std::set<std::string> identities;
    audioNames = {"Master"};
    if(!automatic || config.value("sourceAudioPresent",false))audioNames.emplace_back(config.value("sourceKind",std::string("screen")) == "screen" ? "Desktop" : "Application");
    if (config.value("microphone", false))
      audioNames.emplace_back("Microphone");
    for (const auto &settings : sources) {
      auto add = [&]() {
        AdditionalAudio extra;
        auto discard = [this](AdditionalAudio *value) {
#ifdef __linux__
          if (value->application) {
            destroyApplicationAudio(value->application);
            return;
          }
#endif
          if (value->source) {
#ifdef __APPLE__
            acroclip::macos::forgetInput(value->source);
#endif
#ifdef _WIN32
            audioHealth.forget(value->source);
#endif
            obs_source_release(value->source);
          }
        };
        std::unique_ptr<AdditionalAudio, decltype(discard)> extraOwner(&extra, discard);
        extra.id = settings.at("id").get<std::string>();
        extra.name = settings.at("name").get<std::string>();
        if (extra.id.empty() || extra.id == "capture" ||
            extra.id == "microphone" || !identities.insert(extra.id).second ||
            extra.name.empty() || extra.name.size() > 400)
          throw std::runtime_error(
              "The additional audio source identity is invalid");
        extra.kind=settings.at("kind").get<std::string>();
#ifdef __APPLE__
        // No macOS output but System audio can ever be captured, so this is a bad request, not a
        // missing device, and it's refused before the source gets a track.
        if (extra.kind == "output" && settings.value("enabled", true) && settings.value("deviceId", std::string("default")) != "system")
          throw std::runtime_error("Choose System audio. Individual output-device capture is unavailable on macOS");
#endif
        uint32_t mixer = uint32_t(audioNames.size());
        if(!monitoring && mixer>=6)throw std::runtime_error("The recorder audio track limit was reached");
        extra.isolatedMask=1u<<mixer;
        audioNames.push_back(extra.name);
        uint32_t mask = monitoring
                            ? 0u
                            : (((automatic || settings.value("includeInMaster", true)) ? 1u : 0u) |
                               extra.isolatedMask);
        extra.mixerMask = mask;
        extra.outputChannel = uint32_t(additionalAudio.size() + 3);
        extra.deviceId = settings.value("deviceId", "default");
        extra.managedInput = extra.kind == "input" && settings.value("enabled", true);
        if (!settings.value("enabled", true)) {
          additionalAudio.push_back(std::move(extra));
          extraOwner.release();
          return;
        }
        std::string kind = settings.at("kind");
        extra.kind = kind;
        extra.deviceId = settings.value("deviceId", "default");
        std::unique_ptr<obs_data_t, decltype(&obs_data_release)> data(
            obs_data_create(), &obs_data_release);
        const char *type = nullptr;
        if (kind == "application") {
          std::string identity = settings.value("sourceId", "");
          if (identity.rfind("window:", 0) != 0) {
            data.reset();
            throw std::runtime_error(
                "Choose an available application audio source");
          }
          extra.window = std::stoull(identity.substr(7));
          extra.pid = settings.at("pid");
#ifdef _WIN32
          const std::string match = applicationAudioWindow(extra.window, extra.pid, extra.executable);
          obs_data_set_string(data.get(), "window", match.c_str());
          obs_data_set_int(data.get(), "priority", WINDOW_PRIORITY_EXE);
          type = "wasapi_process_output_capture";
#elif defined(__linux__)
          data.reset();
          if (!windowAvailable(extra.window, extra.pid, false))
            throw std::runtime_error("The application audio target changed");
          extra.application = createApplicationAudio(extra.pid, mask);
          extra.source = applicationAudioSource(extra.application);
#elif defined(__APPLE__)
          data.reset();
          extra.source = acroclip::macos::createApplicationAudio(
              extra.window, extra.pid, extra.name);
#else
          data.reset();
          throw std::runtime_error("Additional application audio is not "
                                   "available on this platform yet");
#endif
        } else if (kind == "input") {
          // Reserve the track without opening a microphone while muted.
          if (!settings.value("muted", false)) {
            extra.source = openMicrophone(extra.deviceId, extra.name, false);
            extra.openedAt = os_gettime_ns();
          }
        } else if (kind == "output") {
#ifdef __APPLE__
          data.reset();
          extra.source = acroclip::macos::createSystemAudio(extra.name);
#else
          type = desktopType();
#ifndef _WIN32
          // Windows Desktop audio waits for its output itself, so a missing one still opens there.
          auto *properties = obs_get_source_properties(
#ifdef __linux__
              linuxOutputAudioType()
#else
              type
#endif
          );
          auto *devices = properties ? obs_properties_get(properties, "device_id") : nullptr;
          bool found = false;
          if (devices)
            for (size_t index = 0; index < obs_property_list_item_count(devices); ++index)
              if (extra.deviceId == obs_property_list_item_string(devices, index) &&
                  !obs_property_list_item_disabled(devices, index)) found = true;
          obs_properties_destroy(properties);
          if (!found) throw std::runtime_error("The additional audio device is unavailable");
#endif
          obs_data_set_string(data.get(), "device_id", extra.deviceId.c_str());
#endif
        } else {
          data.reset();
          throw std::runtime_error("The additional audio source kind is invalid");
        }
        if (type) {
          bool registered = false;
          const char *candidate = nullptr;
          for (size_t index = 0; obs_enum_input_types(index, &candidate); index++)
            if (std::string(candidate) == type)
              registered = true;
          if (!registered) {
            data.reset();
            throw std::runtime_error(
                "This additional audio source is unavailable on this platform");
          }
          extra.source =
              obs_source_create_private(type, extra.name.c_str(), data.get());
          data.reset();
          if (!extra.source)
            throw std::runtime_error(
                "The additional audio source could not be opened");
          obs_source_set_audio_mixers(extra.source, mask);
        }
        if (extra.source) obs_source_set_audio_mixers(extra.source, mask);
#ifdef __APPLE__
        if (extra.source) {
          acroclip::macos::watchInput(extra.source);
        }
#endif
#ifdef _WIN32
        audioHealth.watch(extra.source);
#endif
        additionalAudio.push_back(std::move(extra));
        extraOwner.release();
#ifdef __linux__
        if (additionalAudio.back().application) {
          std::string identity = additionalAudio.back().id;
          setApplicationAudioLevelCallback(
              additionalAudio.back().application, [this, identity](float value) {
                if ((active || monitoring) && metersWanted)
                  emit({{"event", "audio-levels"},
                        {"capture", captureHeard()},
                        {"microphone", microphoneHeard()},
                        {"additional", {{identity, value}}}});
              });
        }
#endif
        auto metering = createMeter(additionalAudio.back().id);
        if (additionalAudio.back().source)
          obs_volmeter_attach_source(metering->meter, additionalAudio.back().source);
        additionalAudio.back().metering = std::move(metering);
        obs_set_output_source(uint32_t(additionalAudio.size() + 2),
                              additionalAudio.back().source);
        setAudio({{"source", additionalAudio.back().id},
                  {"volume", settings.value("volume", 1.f)},
                  {"muted", settings.value("muted", false)},
                  {"filters", settings.value("filters", json::array())}});
      };
      const size_t named = audioNames.size(), added = additionalAudio.size();
      try {
        add();
      } catch (const std::exception &error) {
        // A source rejected before it got a track is a bad request, and capture refuses it.
        if (audioNames.size() == named) {
          if (!monitoring) throw;
          blog(LOG_WARNING, "Monitoring skipped an audio source: %s", error.what());
          continue;
        }
        // A device or app that can't open, like an unplugged microphone, must not cost the
        // footage or the other sources. Its track stays silent and the warning names it.
        const std::string name = settings.value("name", std::string("An audio source"));
        blog(LOG_WARNING, "Audio source %s is silent: %s", name.c_str(), error.what());
        if (additionalAudio.size() != added) {
          additionalAudio.back().setupFailure = error.what();
          continue;
        }
        AdditionalAudio silent;
        silent.id = settings.at("id").get<std::string>();
        silent.name = name;
        silent.kind = settings.at("kind").get<std::string>();
        silent.deviceId = settings.value("deviceId", "default");
        silent.isolatedMask = 1u << uint32_t(named);
        silent.mixerMask = monitoring ? 0u : silent.isolatedMask | 1u;
        silent.outputChannel = uint32_t(additionalAudio.size() + 3);
        // Unmuting a microphone opens it again, so one plugged back in recovers.
        silent.managedInput = silent.kind == "input";
        silent.setupFailure = error.what();
        additionalAudio.push_back(std::move(silent));
      }
    }
    routeMaster();
  }
  // Which device or process a source hears, so two sources that hear the same thing are known.
  std::string audioIdentity(const std::string &kind, const std::string &deviceId) {
#ifdef _WIN32
    try {
      acroclip::windows::ListenRouting routing;
      return kind + ":" + utf8(acroclip::windows::ListenRouting::identity(routing.device(deviceId, kind == "input" ? eCapture : eRender).Get()));
    } catch (const std::exception &) {
      // An unavailable device is silent anyway. Its own id still tells it apart.
    }
#endif
    return kind + ":" + deviceId;
  }
  /**
   * Master holds every source once. A source that hears what Source audio or an earlier source
   * already holds, such as Discord added while capturing Discord, keeps its own track and stays
   * out of Master, so nothing plays twice there.
   */
  void routeMaster() {
    if (monitoring || !sessionConfiguration.value("automaticMaster", false)) return;
    std::set<std::string> heard;
    if (captureEnabled && captureAudioEnabled) {
      if (screenCapture) heard.insert(audioIdentity("output",
#ifdef __APPLE__
                                                   "system"
#else
                                                   "default"
#endif
                                                   ));
      else if (targetProcess) heard.insert("application:" + std::to_string(targetProcess.load()));
    }
    for (auto &extra : additionalAudio) {
      const std::string identity = extra.kind == "application" ? "application:" + std::to_string(extra.pid) : audioIdentity(extra.kind, extra.deviceId);
      const bool duplicate = !heard.insert(identity).second;
      if (duplicate) blog(LOG_INFO, "Audio source %s repeats another source. It keeps its own track outside Master", extra.name.c_str());
      extra.mixerMask = extra.isolatedMask | (duplicate ? 0u : 1u);
      if (extra.source) obs_source_set_audio_mixers(extra.source, extra.mixerMask);
    }
  }
public:
  void testListenerSource(bool desktop = false) {
    if (!active) { release(); monitoring=true; }
    AdditionalAudio extra;extra.id="test-listener";extra.name="Controlled listen tone";extra.kind="input";
    extra.source=obs_source_create_private("acroclip_test_tone",extra.name.c_str(),nullptr);
    if(!extra.source)throw std::runtime_error("Test tone source failed");
    extra.mixerMask = active ? 1u : 0u;
    obs_source_set_audio_mixers(extra.source,extra.mixerMask);obs_set_output_source(3,extra.source);additionalAudio.push_back(std::move(extra));
    setAudio({{"source","test-listener"},{"volume",1.f},{"muted",true}});
    if(desktop)setupAdditionalAudio({{"audioSources",json::array({{{"id","test-desktop"},{"name","Idle desktop meter"},{"kind","output"},{"deviceId","default"},{"enabled",true},{"includeInMaster",false},{"volume",1.f},{"muted",false}}})}});
  }
  void testListenerTone() {
    auto found=std::find_if(additionalAudio.begin(),additionalAudio.end(),[](const auto &extra){return extra.id=="test-listener";});
    if(found==additionalAudio.end())throw std::runtime_error("Create the isolated tone first");
    std::vector<float> samples(480);
    for(size_t block=0;block<50;block++) {
      for(size_t index=0;index<samples.size();index++)samples[index]=.03f*std::sin(2*3.141592653589793*1733.*double(block*480+index)/48000.);
      obs_source_audio data{};data.data[0]=reinterpret_cast<uint8_t*>(samples.data());data.data[1]=data.data[0];data.frames=480;data.speakers=SPEAKERS_STEREO;data.format=AUDIO_FORMAT_FLOAT_PLANAR;data.samples_per_sec=48000;data.timestamp=os_gettime_ns();obs_source_output_audio(found->source,&data);os_sleep_ms(10);
    }
  }
  struct ListenTarget {
    obs_source_t *source = nullptr;
    std::string kind, deviceId;
    uint32_t pid = 0;
  };
  ListenTarget listenTarget(const std::string &id) {
    if (active && id == "capture" && captureAudioEnabled)
      return {screenCapture ? desktop : capture, screenCapture ? "output" : "application", "default", targetProcess.load()};
    if (active && id == "microphone") return {mic, "input", "default", 0};
    for (const auto &extra : additionalAudio)
      if (extra.id == id) return {extra.source, extra.kind, extra.deviceId, extra.pid};
    return {};
  }
  void listenAudio(const json &config) {
    const std::string id=config.value("source","");
    if (!id.empty() && !active && !monitoring)throw std::runtime_error("Open Recording and enable the audio source to listen");
    std::lock_guard<std::mutex> lock(audioSourcesMutex);
    if (capture)obs_source_set_monitoring_type(capture,OBS_MONITORING_TYPE_NONE);
    if (desktop)obs_source_set_monitoring_type(desktop,OBS_MONITORING_TYPE_NONE);
    if (mic)obs_source_set_monitoring_type(mic,OBS_MONITORING_TYPE_NONE);
    for(auto &extra:additionalAudio)if(extra.source)obs_source_set_monitoring_type(extra.source,OBS_MONITORING_TYPE_NONE);
    listeningSource.clear();
    listeningFailure.clear();
    if(id.empty())return;
#ifndef _WIN32
    throw std::runtime_error("Source listening is currently available on Windows only");
#else
    if(!obs_audio_monitoring_available())throw std::runtime_error("Audio listening is unavailable in this session");
    const auto found=listenTarget(id);
    if(!found.source)throw std::runtime_error(found.kind == "input" ? "Unmute the microphone before listening" : "Enable the audio source before listening");
    const std::string requested=config.value("deviceId","default");
    acroclip::windows::ListenRouting routing;
    const std::string output=utf8(acroclip::windows::ListenRouting::identity(routing.device(requested).Get()));
    if(!obs_set_audio_monitoring_device("Listening output",output.c_str()))throw std::runtime_error("The listening output could not be opened");
    // AND_OUTPUT keeps the existing mixer masks, recording gain and record mute.
    obs_source_set_monitoring_type(found.source,active ? OBS_MONITORING_TYPE_MONITOR_AND_OUTPUT : OBS_MONITORING_TYPE_MONITOR_ONLY);
    if(!acroclip::windows::filteredDesktop(found.source) && !routing.audible(GetCurrentProcessId(),output,false)){obs_source_set_monitoring_type(found.source,OBS_MONITORING_TYPE_NONE);throw std::runtime_error("The listening output did not start");}
    listeningSource=id;
    listeningDevice=output;
    listeningRequestedDevice=requested;
#endif
  }
  void monitorAudio(const json &config) {
    // A stale UI teardown must never release an active recording.
    if (active)
      return;
    release();
    if (!config.value("enabled", false))
      return;
    sessionConfiguration = config;
    monitoring = true;
    try {
      setupAdditionalAudio(config);
    } catch (...) {
      release();
      throw;
    }
  }
  void packets(encoder_packet *p) {
    if (!p) {
      active = false;
      encoderFailed = true;
      {
        std::lock_guard<std::mutex> lock(mutex);
        // Accepted requests retain their valid history and copied codec headers.
        for (auto &r : requests)
          snapshot(r);
        requests.clear();
      }
      emit({{"event", "fatal"},
            {"message", "The recording encoder stopped producing footage"}});
      return;
    }
    if (!active)
      return;
    if (p->type == OBS_ENCODER_VIDEO && int64_t(os_gettime_ns() / 1000) - p->sys_dts_usec > encoderLagLimitUs)
      encoderBehind = true;
    if (encoderBehind)
      return;
    // Keep failed audio out of subsequent mixes between status polls. Audio
    // health never controls whether video packets enter the replay history.
    if (p->type == OBS_ENCODER_AUDIO) additionalAudioError();
    if (!targetAvailable()) {
      std::lock_guard<std::mutex> lock(mutex);
      if (!active)
        return;
      captureInterrupted = true;
      for (auto &r : requests)
        snapshot(r);
      requests.clear();
      return;
    }
#ifdef _WIN32
    if (p->sys_dts_usec < int64_t(captureImageSince / 1000))
      return;
    if (screenCapture && p->type == OBS_ENCODER_VIDEO && p->keyframe) {
      std::lock_guard<std::mutex> lock(blackWatchMutex);
      blackWatch.keyframe(p->size, width, height);
    }
#endif
    std::lock_guard<std::mutex> lock(mutex);
    if (!active)
      return;
    checkDeliveryGap();
    if (streamHeaders.empty())
      readStreamHeaders();
    if (p->type == OBS_ENCODER_VIDEO) {
      lastVideoClock = deliveryClock();
    }
    if (captureInterrupted) {
      // Keep earlier footage available until recovery produces a decodable
      // keyframe. Never join the absent interval into a seemingly continuous
      // clip.
      if (p->type != OBS_ENCODER_VIDEO || !p->keyframe ||
          p->sys_dts_usec < recoveryBoundary)
        return;
      ring.clear();
      bytes = 0;
      captureInterrupted = false;
      deliveryInterrupted = false;
      recoveryBoundary = 0;
      bufferedSourceName.clear();
      bufferedSourceId.clear();
    }
    if (p->type == OBS_ENCODER_VIDEO && bufferedSourceName.empty()) {
      bufferedSourceName = sourceName;
      bufferedSourceId = selectedSourceId;
      bufferedScreen = screenCapture && !portalWindow;
    }
    ring.emplace_back(*p);
    bytes += p->size;
    // Purge only at keyframes, keeping the retained GOP independently
    // decodable.
    // Packets arrive in delivery order, so only the front can be older than
    // the cutoff. Stopping at the first newer packet keeps this cheap on long
    // histories. Slightly interleaved timestamps only keep one more GOP.
    int64_t cutoff = p->sys_dts_usec - int64_t(seconds) * 1000000;
    size_t boundary = 0;
    for (size_t i = 0; i < ring.size() && ring[i].p.sys_dts_usec <= cutoff; i++)
      if (ring[i].p.type == OBS_ENCODER_VIDEO && ring[i].p.keyframe)
        boundary = i;
    while (boundary--) {
      bytes -= ring.front().p.size;
      ring.pop_front();
    }
    while (bytes > historyByteLimit && ring.size() > 1) {
      size_t next = 1;
      while (next < ring.size() &&
             !(ring[next].p.type == OBS_ENCODER_VIDEO && ring[next].p.keyframe))
        next++;
      if (next == ring.size())
        break;
      while (next--) {
        bytes -= ring.front().p.size;
        ring.pop_front();
      }
      historyLimitedAt = os_gettime_ns();
    }
    while (!requests.empty() && p->type == OBS_ENCODER_VIDEO &&
           p->sys_dts_usec >= requests.front().end) {
      snapshot(requests.front());
      requests.pop_front();
    }
  }
  // These monotonic clocks include computer sleep. Wall-clock corrections
  // must not discard healthy footage, while suspend still breaks continuity.
private:
  static uint64_t deliveryClock() {
#ifdef _WIN32
    return GetTickCount64() * uint64_t(1000000);
#elif defined(__APPLE__)
    static const mach_timebase_info_data_t scale = [] {
      mach_timebase_info_data_t result{};
      if (mach_timebase_info(&result) != KERN_SUCCESS || !result.denom)
        throw std::runtime_error("The capture elapsed clock is unavailable");
      return result;
    }();
    return uint64_t(static_cast<long double>(mach_continuous_time()) *
                    scale.numer / scale.denom);
#elif defined(__linux__)
    timespec value{};
    if (clock_gettime(CLOCK_BOOTTIME, &value) != 0)
      throw std::runtime_error("The capture elapsed clock is unavailable");
    return uint64_t(value.tv_sec) * uint64_t(1000000000) +
           uint64_t(value.tv_nsec);
#endif
  }
  static bool deliveryGap(uint64_t last, uint64_t now, uint64_t threshold) {
    return last && now >= last && now - last > threshold;
  }
  // Caller holds mutex. A frozen process or suspended computer can retain a
  // valid texture while its encoded timestamps jump. Preserve accepted saves
  // before waiting for a fresh keyframe instead of joining that gap.
  void checkDeliveryGap() {
    if (!active || !lastVideoClock || captureInterrupted)
      return;
    uint64_t threshold =
        std::max(uint64_t(2000000000), uint64_t(3000000000) / uint64_t(fps));
    if (!deliveryGap(lastVideoClock, deliveryClock(), threshold))
      return;
    captureInterrupted = true;
    deliveryInterrupted = true;
    recoveryBoundary = int64_t(os_gettime_ns() / 1000);
    for (auto &request : requests)
      snapshot(request);
    requests.clear();
  }
  void beginSourceSwitch() {
    if (!active) return;
    std::lock_guard<std::mutex> lock(mutex);
    captureEnabled = false;
    for (auto &request : requests) snapshot(request);
    requests.clear();
    captureInterrupted = true;
    recoveryBoundary = int64_t(os_gettime_ns() / 1000);
  }
  void readStreamHeaders() {
    std::vector<std::vector<uint8_t>> headers;
    std::vector<obs_encoder_t *> encoders{video};
    encoders.insert(encoders.end(), audio.begin(), audio.end());
    for (auto *encoder : encoders) {
      uint8_t *data = nullptr;
      size_t size = 0;
      if (!obs_encoder_get_extra_data(encoder, &data, &size) || !data || !size)
        return;
      headers.emplace_back(data, data + size);
    }
    streamHeaders = std::move(headers);
  }
  void snapshot(const Request &r) {
    int64_t end = r.end;
    for (auto i = ring.rbegin(); i != ring.rend(); ++i)
      if (i->p.type == OBS_ENCODER_VIDEO) {
        end = std::min(end, i->p.sys_dts_usec);
        break;
      }
    int64_t begin = end - int64_t(seconds) * 1000000;
    size_t start = ring.size();
    // Stream-copy boundaries must start on a keyframe. Keep at most one
    // preceding GOP.
    for (size_t i = 0; i < ring.size(); i++)
      if (ring[i].p.type == OBS_ENCODER_VIDEO && ring[i].p.keyframe &&
          ring[i].p.sys_dts_usec <= begin)
        start = i;
    if (start == ring.size())
      for (size_t i = 0; i < ring.size(); i++)
        if (ring[i].p.type == OBS_ENCODER_VIDEO && ring[i].p.keyframe) {
          start = i;
          break;
        }
    Job j;
    j.request = r;
    j.request.source = bufferedSourceName;
    j.request.sourceId = bufferedSourceId;
    j.request.tag = clipTag(r.tag, bufferedSourceName, bufferedSourceId);
    j.end = end;
    j.reduceOverlap = avoidOverlap;
    j.width = width;
    j.height = height;
    j.fps = fps;
    j.secondsSinceCapture = std::max(0., double(r.end - end) / 1000000.);
    for (size_t i = start; i < ring.size(); i++)
      if (ring[i].p.sys_dts_usec <= end)
        j.packets.emplace_back(ring[i]);
    if (j.packets.empty()) {
      clipWriter->reject(r, "No recorded footage is available yet");
      return;
    }
    if (streamHeaders.empty()) {
      clipWriter->reject(r, "The encoder did not provide the clip's playback headers");
      return;
    }
    j.headers = streamHeaders;
    j.audioNames = audioNames;
    if ((!sessionConfiguration.value("automaticMaster", false) || sessionConfiguration.value("sourceAudioPresent", false)) && j.audioNames.size() > 1)
      j.audioNames[1] = bufferedScreen ? "Desktop" : "Application";
    clipWriter->submit(std::move(j));
  }
  /**
   * The app describes the application it expects. The footage may predate a source switch, so the
   * application only stays when the buffered source is the one the app named, and the source name
   * always comes from the footage itself.
   */
  static std::string clipTag(const std::string &requested, const std::string &source, const std::string &sourceId) {
    try {
      json tag = json::parse(requested, nullptr, false);
      if (!tag.is_object()) return {};
      if (tag.value("sourceId", std::string()) != sourceId) tag.erase("application");
      tag.erase("sourceId");
      tag["source"] = source;
      return tag.dump();
    } catch (const std::exception &) {
      return {};
    }
  }
public:
  void save(const json &c) {
    std::lock_guard<std::mutex> lock(mutex);
    if (!active)
      throw std::runtime_error("Start recording before saving a clip");
    checkDeliveryGap();
    if (clipWriter->pending() >= 3)
      throw std::runtime_error(
          "Three clips are already saving. Wait for a save to finish");
    // Saved jobs reference the history's packets rather than copying them.
    // Count only what queued saves still hold after the history moved on.
    const int64_t oldestShared =
        ring.empty() ? INT64_MAX : ring.front().p.sys_dts_usec;
    if (bytes + clipWriter->retainedBytes(oldestShared) >
        historyByteLimit + savingByteLimit())
      throw std::runtime_error("The clip save queue has reached its memory "
                               "limit. Wait for a save to finish");
    auto wallMs = std::chrono::duration_cast<std::chrono::milliseconds>(
                      std::chrono::system_clock::now().time_since_epoch())
                      .count();
    int64_t age =
        c.contains("requestedAt")
            ? std::max(int64_t(0),
                       int64_t(wallMs) - c.at("requestedAt").get<int64_t>())
            : c.value("requestAgeMs", int64_t(0));
    Request r{c.at("requestId"), c.at("path"), sourceName,
              int64_t(os_gettime_ns() / 1000) - age * 1000};
    r.tag = c.value("tag", std::string());
    clipWriter->accept();
    requests.push_back(r);
    emit({{"event", "saving"}, {"requestId", r.id}});
    if (!targetAvailable() || captureInterrupted) {
      snapshot(requests.back());
      requests.pop_back();
    }
  }
  acroclip::RecordingSize requestedPresetSize(const json &c) {
    const std::string quality = c.value("quality", "standard");
    int w = quality == "low" ? 1280 : quality == "high" ? 2560 : 1920;
    int h = quality == "low" ? 720 : quality == "high" ? 1440 : 1080;
    if (c.value("recordingPresetVersion", 0) == 1) {
      w = c.value("customWidth", w);
      h = c.value("customHeight", h);
    }
    return {w, h};
  }
  acroclip::RecordingSize recordingSize(const json &c, acroclip::RecordingSize pixels) {
    if(c.value("recordingSizeVersion",0)==2) {
      std::string kind=c.value("sourceKind","screen");if(kind=="auto")kind=c.value("resolvedKind","waiting");
      return acroclip::fitResolutionLimit(pixels,c.value("resolutionLimit",1080),kind=="app");
    }
    return acroclip::fitRecordingSize(requestedPresetSize(c),pixels);
  }
  void source(const json &c) {
    // The first usable source establishes the encoded canvas. Later sources and
    // window resizes fit that canvas without restarting encoders or cancelling saves.
    for(auto &[key,value]:c.items())if(key!="audioSources"&&key!="hookFallback")sessionConfiguration[key]=value;
    releaseHookProbe();
    if (waitingForPresetSize) {
      initialSize = {0, 0};
      initialSizeSince = 0;
    }
    if (!listeningSource.empty()) {
      listenAudio({{"source", ""}});
      listeningFailure = "Listening stopped because the capture source changed";
    }
    std::string kind = c.value("sourceKind", "screen");
    if (kind == "auto")
      kind = c.value("resolvedKind", "waiting");
#ifdef __linux__
    const bool sharedWindow = acroclip::wayland::enabled() && !direct && kind == "app" &&
                              c.value("sourceId", "") == "portal:window";
    if (sharedWindow)
      kind = "screen";
    if (acroclip::wayland::enabled() && !direct) {
      if (kind == "screen" && !sharedWindow && c.value("sourceId", "") != "portal:screen")
        throw std::runtime_error(
            "Wayland screen recording requires the system screen picker");
      if (kind != "screen" && (!candidateConnection ||
                               xcb_connection_has_error(candidateConnection)))
        throw std::runtime_error(
            "XWayland application capture is unavailable in this session");
    }
#endif
    if (kind == "waiting") {
      captureEnabled = false;
      gameCapture = false;
      gameReady = false;
      targetWindow = 0;
      targetProcess = 0;
      obs_volmeter_detach_source(captureMeter);
      captureLevel = 0;
      if (item)
        obs_sceneitem_remove(item);
      item = nullptr;
      {
        std::lock_guard<std::mutex> sourceLock(captureSourceMutex);
        if (capture)
          obs_source_release(capture);
        capture = nullptr;
      }
#ifdef __linux__
      std::atomic_store(&directCapture,
                        std::shared_ptr<acroclip::wayland::DirectCapture>{});
#endif
      {
        std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
#ifdef __linux__
        obs_set_output_source(1, nullptr);
        destroyApplicationAudio(applicationAudio);
        applicationAudio = nullptr;
#endif
        if (desktop)
          obs_source_set_muted(desktop, true);
#ifdef _WIN32
        if(desktop){obs_set_output_source(1,nullptr);audioHealth.forget(desktop);obs_source_release(desktop);desktop=nullptr;}
#endif
#ifdef __linux__
        if (desktop)
          obs_source_release(desktop);
        desktop = nullptr;
#endif
      }
      screenCapture = false;
      std::lock_guard<std::mutex> lock(mutex);
      sourceName = c.value("sourceName", "Waiting for game");
      selectedSourceId.clear();
      return;
    }
    std::unique_ptr<obs_data_t, decltype(&obs_data_release)> sourceSettings(
        obs_data_create(), &obs_data_release);
    auto *s = sourceSettings.get();
    obs_source_t *next = nullptr;
    bool compatibility = false;
    std::string nextDisplayIdentity;
#ifdef _WIN32
    auto nextScreenMethod = acroclip::windows::ScreenMethod::duplication;
#endif
#ifdef __linux__
    std::shared_ptr<acroclip::wayland::Capture> nextPortal;
    std::shared_ptr<acroclip::wayland::DirectCapture> nextDirect;
#endif
#ifdef _WIN32
    if (kind == "screen") {
      auto *props = obs_get_source_properties("monitor_capture");
      auto *p = obs_properties_get(props, "monitor_id");
      int index = c.value("screenIndex", 0);
      std::string monitor;
      if (c.contains("bounds") && c["bounds"].is_object()) {
        if (const auto match = screenMonitor(c["bounds"]))
          monitor = match->identity;
        if (monitor.empty()) {
          obs_properties_destroy(props);
          throw std::runtime_error("The selected screen changed or was "
                                   "disconnected. Select it again");
        }
      }
      for (size_t i = 0; monitor.empty() && i < obs_property_list_item_count(p);
           i++)
        if (!obs_property_list_item_disabled(p, i)) {
          if (index-- == 0) {
            monitor = obs_property_list_item_string(p, i);
            break;
          }
        }
      obs_properties_destroy(props);
      if (monitor.empty())
        throw std::runtime_error("The selected screen is unavailable");
      obs_data_set_string(s, "monitor_id", monitor.c_str());
      nextScreenMethod = screenMethod(monitorHandle(monitor));
      obs_data_set_int(s, "method", int(nextScreenMethod));
      nextDisplayIdentity = monitor;
      obs_data_set_bool(s, "capture_cursor", true);
      obs_data_set_bool(s, "force_sdr", true);
      next = createCaptureSource("monitor_capture", s);
    } else if (kind == "app") {
      std::string window = c.value("window", "");
      std::string sourceId = c.value("sourceId", "");
      if (sourceId.rfind("window:", 0) == 0) {
        HWND hwnd = reinterpret_cast<HWND>(std::stoull(sourceId.substr(7)));
        if (!acroclip::windows::userCaptureWindow(hwnd) || IsIconic(hwnd))
          throw std::runtime_error("The selected application is unavailable");
        DWORD pid = 0;
        GetWindowThreadProcessId(hwnd, &pid);
        if (c.contains("pid") && c.at("pid").get<uint32_t>() != pid)
          throw std::runtime_error(
              "The selected application changed. Select it again");
        dstr title{}, klass{}, exe{};
        ms_get_window_title(&title, hwnd);
        ms_get_window_class(&klass, hwnd);
        if (!ms_get_window_exe(&exe, hwnd)) {
          dstr_free(&title);
          dstr_free(&klass);
          throw std::runtime_error(
              "The selected application cannot be identified safely");
        }
        if (ms_find_window(INCLUDE_MINIMIZED, WINDOW_PRIORITY_TITLE,
                           klass.array, title.array, exe.array) != hwnd) {
          dstr_free(&title);
          dstr_free(&klass);
          dstr_free(&exe);
          throw std::runtime_error(
              "Another application has the same window title. Rename the "
              "selected window or choose another source");
        }
        for (auto *value : {&title, &klass, &exe}) {
          dstr_replace(value, "#", "#22");
          dstr_replace(value, ":", "#3A");
        }
        window = std::string(title.array ? title.array : "") + ":" +
                 (klass.array ? klass.array : "") + ":" +
                 (exe.array ? exe.array : "");
        dstr_free(&title);
        dstr_free(&klass);
        dstr_free(&exe);
        auto *props = obs_get_source_properties("window_capture");
        auto *p = obs_properties_get(props, "window");
        int matches = 0;
        for (size_t i = 0; i < obs_property_list_item_count(p); i++)
          if (window == obs_property_list_item_string(p, i))
            matches++;
        obs_properties_destroy(props);
        if (matches != 1)
          throw std::runtime_error(
              "The selected application cannot be distinguished safely. Rename "
              "its window or choose another source");
      }
      if (window.empty())
        throw std::runtime_error("The selected application is unavailable");
      obs_data_set_string(s, "window", window.c_str());
      obs_data_set_int(s, "method", 2);
      obs_data_set_int(s, "priority", 0);
      obs_data_set_bool(s, "cursor", true);
      obs_data_set_bool(s, "capture_audio", c.value("captureAudio", sessionConfiguration.value("captureAudio",true)));
      obs_data_set_bool(s, "force_sdr", true);
      bool preferGame =
          c.value("captureMethod",
                  c.value("sourceKind", "") == "auto" ? "game" : "window") ==
          "game";
      if (!c.contains("captureMethod") && sourceId.rfind("window:", 0) == 0)
        preferGame =
            preferGame || selectedWindowFullscreen(reinterpret_cast<HWND>(
                              std::stoull(sourceId.substr(7))));
      if (preferGame) {
        obs_data_set_string(s, "capture_mode", "window");
        obs_data_set_bool(s, "capture_cursor", true);
        obs_data_set_bool(s, "anti_cheat_hook", true);
        // Shared memory crosses GPUs, e.g. a dGPU game on a laptop panel.
        obs_data_set_bool(s, "sli_compatibility", c.value("multiAdapter", false));
        sharedTextureFailure = false;
        next = createCaptureSource("game_capture", s);
      } else {
        next = createCaptureSource("window_capture", s);
        if (c.value("hookFallback", false))
          startHookProbe(s, c.value("multiAdapter", false));
      }
    } else
      throw std::runtime_error(
          "Automatic game detection is not available in this recording backend "
          "yet. Choose Screen or App");
#elif defined(__APPLE__)
    next = acroclip::macos::createCapture(c);
#elif defined(__linux__)
    if (direct && (kind == "screen" || (kind == "app" && directWindows()))) {
      nextDirect = openDirect(kind, c);
      next = obs_source_get_ref(nextDirect->source());
    } else if (acroclip::wayland::enabled() && kind == "screen") {
      // Choosing another screen asks the portal again, without the old token.
      const bool choose = c.value("portalChoose", false);
      auto reusable = choose ? nullptr : std::atomic_load(&portalCapture);
      if ((!reusable || reusable->window() != sharedWindow) && !choose)
        reusable = parkedPortal;
      if (reusable && reusable->window() == sharedWindow) {
        const auto health = reusable->health();
        if (!health.closed && !health.failed)
          nextPortal = reusable;
      }
      parkedPortal.reset();
      if (!nextPortal)
        nextPortal = acroclip::wayland::createPortal(
            sharedWindow,
            choose ? std::string()
                   : c.value(sharedWindow ? "portalWindowToken" : "portalRestoreToken", std::string()));
      next = obs_source_get_ref(nextPortal->source());
    } else if (kind == "app") {
      std::string id = c.value("sourceId", "");
      if (id.rfind("window:", 0) != 0)
        throw std::runtime_error(
            "The selected X11 window has no capture identity");
      uint32_t window = uint32_t(std::stoull(id.substr(7)));
      if (!x11Available(window, c.value("pid", uint32_t(0))))
        throw std::runtime_error(
            "The selected X11 application is unavailable or changed");
      std::string name, klass;
      {
        std::lock_guard<std::mutex> lock(xcbMutex);
        name = windowText(window, "_NET_WM_NAME");
        if (name.empty())
          name = windowText(window, "WM_NAME");
        klass = windowText(window, "WM_CLASS");
      }
      std::string identity =
          std::to_string(window) + "\r\n" + name + "\r\n" + klass;
      obs_data_set_string(s, "capture_window", identity.c_str());
      obs_data_set_bool(s, "show_cursor", true);
      // OBS's XComposite texture import needs an X11 graphics context. A Wayland
      // output uses EGL on Wayland, so read this application's own pixmap with
      // our source, which imports it when it can and copies it otherwise.
      captureTextureFailure = acroclip::wayland::enabled();
      next = captureTextureFailure ? nullptr
                                   : createCaptureSource("xcomposite_input", s);
      if (captureTextureFailure) {
        obs_source_release(next);
        obs_wait_for_destroy_queue();
        obs_data_set_int(s, "window", window);
        obs_data_set_int(s, "fps", fps);
        next = createCaptureSource("acroclip_x11_window", s);
        auto deadline =
            std::chrono::steady_clock::now() + std::chrono::seconds(2);
        while ((!obs_source_get_width(next) || !obs_source_get_height(next)) &&
               std::chrono::steady_clock::now() < deadline)
          std::this_thread::sleep_for(std::chrono::milliseconds(10));
        if (!obs_source_get_width(next) || !obs_source_get_height(next)) {
          obs_source_release(next);
          throw std::runtime_error(
              "This X11 session could not capture the application's pixels. No "
              "desktop capture was substituted");
        }
        compatibility = true;
        emit({{"event", "capture-method"},
              {"method", "compatibility"},
              {"reason",
               acroclip::wayland::enabled()
                   ? "XWayland application capture uses compatibility mode"
                   : "Application capture uses CPU compatibility mode because "
                     "this graphics driver cannot import its window texture"}});
      }
    } else if (kind == "screen") {
      int screen = c.value("screenIndex", 0);
      obs_data_set_int(s, "screen", screen);
      obs_data_set_bool(s, "show_cursor", true);
      const char *screenType = inputTypeAvailable("xshm_input_v2")
                                   ? "xshm_input_v2"
                                   : "xshm_input";
      next = createCaptureSource(screenType, s);
      if (!next)
        throw std::runtime_error(
            "The X11 capture module could not create a source");
      auto *props = obs_source_properties(next);
      auto *screens = props ? obs_properties_get(props, "screen") : nullptr;
      bool found = false;
      if (screens)
        for (size_t i = 0; i < obs_property_list_item_count(screens); i++) {
          if (obs_property_list_item_disabled(screens, i))
            continue;
          int candidate = int(obs_property_list_item_int(screens, i));
          if (c.contains("bounds") && c["bounds"].is_object()) {
            std::string label = obs_property_list_item_name(screens, i);
            auto bracket = label.find('(');
            int w = 0, h = 0, x = 0, y = 0;
            if (bracket == std::string::npos ||
                sscanf(label.c_str() + bracket, "(%dx%d @ %d,%d)", &w, &h, &x,
                       &y) != 4)
              continue;
            auto b = c["bounds"];
            // DIP rounding can lose one pixel at fractional scales. The exact
            // native origin still identifies the selected physical monitor.
            if (std::abs(int64_t(w) - b.value("width", int64_t(0))) > 1 ||
                std::abs(int64_t(h) - b.value("height", int64_t(0))) > 1 ||
                x != b.value("x", 0) || y != b.value("y", 0))
              continue;
          } else if (candidate != screen)
            continue;
          obs_data_set_int(s, "screen", candidate);
          found = true;
          break;
        }
      obs_properties_destroy(props);
      if (!found) {
        obs_source_release(next);
        throw std::runtime_error(
            "The selected X11 display could not be matched safely");
      }
      obs_source_update(next, s);
    } else
      throw std::runtime_error("The resolved X11 capture source is invalid");
#else
    throw std::runtime_error(
        "Native capture on this platform is not yet implemented");
#endif
    if (!next)
      throw std::runtime_error("The capture source could not be created");
    uintptr_t target = 0;
    if (kind == "app") {
      std::string id = c.value("sourceId", "");
      if (id.rfind("window:", 0) == 0)
        target = std::stoull(id.substr(7));
    }
    uint32_t targetPid = 0;
#ifdef _WIN32
    if (target) {
      DWORD pid = 0;
      GetWindowThreadProcessId(reinterpret_cast<HWND>(target), &pid);
      targetPid = pid;
    }
#endif
#ifdef __linux__
    if (target && nextDirect) {
      for (const auto &window : direct->windows())
        if (window.handle == target)
          targetPid = window.pid;
    } else if (target) {
      std::lock_guard<std::mutex> lock(xcbMutex);
      targetPid = cardinal(uint32_t(target), "_NET_WM_PID");
    }
#endif
#ifdef __APPLE__
    if (target) targetPid = acroclip::macos::captureProcess(target);
#endif
#ifdef __linux__
    std::unique_ptr<ApplicationAudio, decltype(&destroyApplicationAudio)> nextAudio(
        nullptr, &destroyApplicationAudio);
    std::unique_ptr<obs_source_t, decltype(&obs_source_release)> nextDesktop(
        nullptr, &obs_source_release);
    const bool wantsDesktop = kind == "screen" && c.value("captureAudio", sessionConfiguration.value("captureAudio", true));
    try {
      if (target && c.value("captureAudio", sessionConfiguration.value("captureAudio",true)))
        nextAudio.reset(createApplicationAudio(targetPid));
      bool needsDesktop = false;
      {
        std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
        needsDesktop = wantsDesktop && !desktop;
      }
      if (needsDesktop) {
        std::unique_ptr<obs_data_t, decltype(&obs_data_release)> settings(
            obs_data_create(), &obs_data_release);
        obs_data_set_string(settings.get(), "device_id", "default");
        nextDesktop.reset(obs_source_create_private(
            desktopType(), "Capture audio", settings.get()));
        if (!nextDesktop)
          throw std::runtime_error("Desktop audio could not be opened");
        obs_source_set_audio_mixers(nextDesktop.get(), 3);
      }
    } catch (...) {
      obs_source_release(next);
      throw;
    }
    beginSourceSwitch();
    obs_volmeter_detach_source(captureMeter);
    {
      std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
      obs_set_output_source(1, nullptr);
      destroyApplicationAudio(applicationAudio);
      applicationAudio = nextAudio.release();
      if (nextDesktop)
        desktop = nextDesktop.release();
      if (!wantsDesktop && desktop) {
        obs_source_release(desktop);
        desktop = nullptr;
      }
      obs_set_output_source(1, kind == "screen"
                                   ? desktop
                                   : applicationAudioSource(applicationAudio));
    }
#endif
#ifndef __linux__
    beginSourceSwitch();
#endif
    targetWindow = target;
    targetProcess = targetPid;
    {
      std::lock_guard<std::mutex> lock(displayIdentityMutex);
      selectedDisplayIdentity = std::move(nextDisplayIdentity);
      displayIdentityChecked = 0;
    }
    windowCompatibility = compatibility;
#ifdef _WIN32
    gameCapture = std::string(obs_source_get_id(next)) == "game_capture";
#else
    gameCapture = false;
#endif
    gameReady = false;
    captureImageReady = false;
    captureImageSince = 0;
    gameStarted = os_gettime_ns();
    gameConfig = c;
    screenCapture = kind == "screen";
#ifdef _WIN32
    screenRecovery.start(nextScreenMethod, std::chrono::steady_clock::now());
    hookMissing.reset(std::chrono::steady_clock::now());
    resetBlackWatch();
#endif
#ifdef __linux__
    portalWindow = sharedWindow;
#endif
    captureAudioEnabled = c.value("captureAudio", sessionConfiguration.value("captureAudio",true));
#ifdef __APPLE__
    obs_source_set_audio_mixers(next, screenCapture ? 0 : 3);
#else
    obs_source_set_audio_mixers(next, 3);
#endif
    if (item)
      obs_sceneitem_remove(item);
    {
      std::lock_guard<std::mutex> sourceLock(captureSourceMutex);
      if (capture)
        obs_source_release(capture);
      capture = next;
    }
#ifdef __linux__
    if (!nextPortal)
      if (auto previous = std::atomic_load(&portalCapture))
        parkedPortal = std::move(previous);
    std::atomic_store(&portalCapture, std::move(nextPortal));
    std::atomic_store(&directCapture, std::move(nextDirect));
#endif
    item = obs_scene_add(scene, capture);
    placeItem();
    {
      std::lock_guard<std::mutex> lock(mutex);
      sourceName = screenCapture && !portalWindow ? "Desktop" : c.value("sourceName", "Application");
      selectedSourceId = c.value("sourceId", "");
      if (active) recoveryBoundary = int64_t(os_gettime_ns() / 1000);
    }
    // Each new source gets its own canvas, so a later game is not scaled into
    // the first one's size. A switch already ends the continuous history.
    if (active && presetRecording) {
      initialSize = {0, 0};
      initialSizeSince = 0;
      waitingForPresetSize = true;
    }
    captureEnabled = true;
    std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
#ifdef _WIN32
    if((!screenCapture || !captureAudioEnabled) && desktop){obs_set_output_source(1,nullptr);audioHealth.forget(desktop);obs_source_release(desktop);desktop=nullptr;}
    if(screenCapture && captureAudioEnabled && !desktop){auto *settings=obs_data_create();obs_data_set_string(settings,"device_id","default");desktop=obs_source_create_private(desktopType(),"Source audio",settings);obs_data_release(settings);if(!desktop)throw std::runtime_error("Source audio could not be opened");audioHealth.watch(desktop);obs_source_set_audio_mixers(desktop,3);obs_set_output_source(1,desktop);}
#endif
#ifdef __APPLE__
    if ((!screenCapture || !captureAudioEnabled) && desktop) { obs_set_output_source(1, nullptr); obs_source_release(desktop); desktop = nullptr; }
    if (screenCapture && captureAudioEnabled && !desktop) {
      desktop = acroclip::macos::createSystemAudio("Desktop");
      obs_source_set_audio_mixers(desktop, 3);
      obs_set_output_source(1, desktop);
    }
#endif
    if (desktop)
      obs_source_set_muted(desktop, kind != "screen" ||
                                        !c.value("captureAudio", sessionConfiguration.value("captureAudio",true)) ||
                                        captureMuted);
    obs_source_t *audioSource =
#ifdef __APPLE__
        screenCapture ? desktop : capture;
#elif defined(__linux__)
        screenCapture ? desktop : applicationAudioSource(applicationAudio);
#else
        screenCapture ? desktop : capture;
#endif
    routeMaster();
    configureDesktopExclusions(sessionConfiguration);
    if (audioSource) {
      obs_source_set_volume(audioSource, captureVolume);
      obs_source_set_muted(audioSource, captureMuted || !captureAudioEnabled);
      obs_volmeter_attach_source(captureMeter, audioSource);
    }
    // A filter failure must not abandon a source switch that already replaced
    // the capture. The next settings change retries and reports it.
    try {
      applySourceFilters("capture");
    } catch (const std::exception &failure) {
      blog(LOG_WARNING, "Source audio filters were not applied: %s", failure.what());
    }
#ifdef __linux__
    if (applicationAudio)
      setApplicationAudioLevelCallback(applicationAudio, [this](float value) {
        captureLevel = value;
        captureLevelAt = os_gettime_ns();
        if (active && metersWanted)
          emit({{"event", "audio-levels"},
                {"capture", value},
                {"microphone", microphoneHeard()}});
      });
#endif
  }
  void start(const json &c) {
    if (active)
      throw std::runtime_error("Recording is already running");
    if (clipWriter->pending() > 0)
      throw std::runtime_error(
          "Wait for clip saves to finish before restarting");
    try {
      initializeSession(c);
    } catch (...) {
      // A failed start owns no accepted saves. Close every partly initialized
      // source and return the video loop to idle before reporting the failure.
      stop();
      throw;
    }
  }
private:
  void configureVideoOutput() {
    obs_video_info vi{};
    vi.graphics_module = graphicsModule();
    vi.fps_num = fps;
    vi.fps_den = 1;
    vi.base_width = width;
    vi.base_height = height;
    vi.output_width = width;
    vi.output_height = height;
    vi.output_format = VIDEO_FORMAT_NV12;
    vi.gpu_conversion = true;
    vi.colorspace = VIDEO_CS_709;
    vi.range = VIDEO_RANGE_PARTIAL;
    vi.scale_type = OBS_SCALE_BICUBIC;
    if (obs_reset_video(&vi) != OBS_VIDEO_SUCCESS)
      throw std::runtime_error(
          "The graphics driver could not initialize recording");
  }
  void initializeSession(const json &c) {
#ifdef __linux__
    endIdlePreview(true);
    // A start while the picker is open waits for that same answer.
    if (choosingPortal)
      parkedPortal = std::move(choosingPortal);
#endif
    release();
    sessionConfiguration = c;
    configureDesktopExclusions(c);
    seconds = c.value("clipSeconds", 60);
    // The app resolves Automatic from installed memory. Keep the native bounds
    // in step with replayMemoryBounds in src/shared/replay-memory.ts.
    historyByteLimit = size_t(std::clamp(c.value("replayMemoryMB", 512), 256, 16384)) * 1024 * 1024;
    avoidOverlap = c.value("avoidOverlap", false);
    clipWriter->resetOverlap();
    std::string quality = c.value("quality", "standard");
    const auto size = quality == "custom" && c.value("recordingSizeVersion",0)!=2 ? acroclip::RecordingSize{c.value("customWidth",1920),c.value("customHeight",1080)} : acroclip::RecordingSize{0,0};
    presetRecording = c.value("recordingSizeVersion",0)==2 || quality != "custom";
    waitingForPresetSize = presetRecording;
    // This temporary profile never enters history. NVENC rejects dimensions below its hardware minimum.
    width=waitingForPresetSize ? 320 : size.width; height=waitingForPresetSize ? 180 : size.height;
    // Start at the size the source reports up front. When the captured image
    // confirms it, refreshCapture keeps these encoders instead of restarting.
    std::optional<acroclip::RecordingSize> hint;
    if (c.contains("pixelSize") && c["pixelSize"].is_object())
      hint = acroclip::RecordingSize{c["pixelSize"].value("width", 0), c["pixelSize"].value("height", 0)};
#ifdef _WIN32
    // The app's screen size is scaled and rounded, so a 1920x1080 screen at
    // 121% arrives as 1920x1081. The monitor's own size avoids a canvas restart.
    const std::string hintKind = c.value("sourceKind", "screen") == "auto" ? c.value("resolvedKind", "waiting") : c.value("sourceKind", "screen");
    if (waitingForPresetSize && hintKind == "screen" && c.contains("bounds") && c["bounds"].is_object()) try {
      if (const auto match = screenMonitor(c["bounds"]))
        hint = match->pixels;
    } catch (const std::exception &) {
    }
#endif
    if (waitingForPresetSize && hint) {
      try {
        const auto hinted = recordingSize(c, *hint);
        if (hinted.width >= 64 && hinted.height >= 64) { width = hinted.width; height = hinted.height; }
      } catch (const std::exception &) {
      }
    }
    fps=c.value("recordingPresetVersion",0)==1 || quality=="custom" ? c.value("customFPS",60) : quality=="low"?30:60;
    int cq=c.value("recordingPresetVersion",0)==1 || quality=="custom" ? c.value("customCQ",23) : quality=="high"?20:23;
    sessionCQ = cq;
    if (width < 64 || width > 7680 || height < 64 || height > 4320 || width % 2 || height % 2 || fps < 1 || fps > 120 || cq < 12 || cq > 35)
      throw std::runtime_error("The recording profile is invalid");
    configureVideoOutput();
    scene = obs_scene_create_private("Recording");
    if (!scene)
      throw std::runtime_error("The recording scene could not be created");
    obs_set_output_source(0, obs_scene_get_source(scene));
    std::unique_ptr<obs_data_t, decltype(&obs_data_release)> d(
        obs_data_create(), &obs_data_release);
#ifndef __APPLE__
#ifdef __linux__
    d.reset();
#else
    obs_data_set_string(d.get(), "device_id", "default");
    {
      std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
      const auto configuredKind=c.value("sourceKind",std::string("screen"));
      if((configuredKind=="screen" || (configuredKind=="auto" && c.value("resolvedKind",std::string("waiting"))=="screen")) && c.value("captureAudio",true))desktop = obs_source_create_private(desktopType(), "Capture audio", d.get());
      d.reset();
      if (desktop) {
        audioHealth.watch(desktop);
        obs_source_set_audio_mixers(desktop, 3);
        obs_set_output_source(1, desktop);
      }
    }
#endif
#else
    d.reset();
#endif
    {
      auto chain = acroclip::filters::parseChain(c.value("captureFilters", json::array()));
      std::lock_guard<std::mutex> audioLock(audioSourcesMutex);
      filterChains["capture"] = std::move(chain);
    }
    source(c);
    setupAdditionalAudio(c);
    captureVolume = c.value("captureVolume", 1.f);
    microphoneVolume = c.value("microphoneVolume", 1.f);
    captureMuted = c.value("captureMuted", false);
    microphoneMuted = c.value("microphoneMuted", false);
    setAudio({{"source", "capture"},
              {"volume", captureVolume},
              {"muted", captureMuted}});
    setAudio({{"source", "microphone"},
              {"volume", microphoneVolume},
              {"muted", microphoneMuted}});
    startEncoding(c, cq);
#ifdef __linux__
    syncPreview();
#endif
  }
  // Quality-targeted encoders still need a ceiling: an incompressible scene
  // must not push the configured clip length out of the memory history.
  int bitrateCeilingKbps() const {
    const double audioKbps = 160. * double(std::max<size_t>(1, audioNames.size()));
    const double historyKbps =
        0.85 * double(historyByteLimit) * 8. / double(std::max(1, seconds)) / 1000. - audioKbps;
    // About 50 Mbps at 1080p60. Typical gameplay stays well below it.
    const double pixelKbps = 0.4 * double(width) * double(height) * double(fps) / 1000.;
    return int(std::clamp(std::min(historyKbps, pixelKbps), 15000., 100000.));
  }
  void startEncoding(const json &c, int cq) {
    std::unique_ptr<obs_data_t, decltype(&obs_data_release)> d(obs_data_create(), &obs_data_release);
    obs_data_set_string(d.get(), "rate_control", "CQP");
    obs_data_set_int(d.get(), "cqp", cq);
    obs_data_set_string(d.get(), "preset", "p4");
    obs_data_set_int(d.get(), "keyint_sec", 1);
    obs_data_set_int(d.get(), "bf", 0);
    const int ceiling = bitrateCeilingKbps();
    const char *id = nullptr;
    encoder.clear();
#ifdef __APPLE__
    encoder = acroclip::macos::hardwareEncoder(d.get(), cq, width, height, fps);
#else
    auto hardware = hardwareEncoders();
    if (!hardware.empty())
      encoder = hardware.front();
    if (encoder.find("nvenc") != std::string::npos) {
      // Constant quality with a ceiling. At the same CQ it uses fewer bits
      // than CQP on ordinary footage at equal or better VMAF. Keep OBS's
      // lookahead and multipass defaults: disabling them measured higher CPU
      // and GPU load on the cross-adapter upload path.
      obs_data_set_string(d.get(), "rate_control", "CQVBR");
      obs_data_set_int(d.get(), "target_quality", cq);
      obs_data_set_int(d.get(), "bitrate", ceiling);
      obs_data_set_int(d.get(), "max_bitrate", ceiling);
      // Rate-controlled modes apply AQ, unlike CQP. Temporal AQ runs CUDA
      // kernels on the game's GPU and measured no quality gain.
      obs_data_set_string(d.get(), "opts", "enableTemporalAQ=0");
    }
    if (encoder.find("amf") != std::string::npos)
      obs_data_set_string(d.get(), "preset", "balanced");
    if (encoder == "ffmpeg_vaapi")
      obs_data_set_int(d.get(), "qp", cq);
    if (encoder.find("qsv") != std::string::npos) {
      obs_data_set_string(d.get(), "target_usage", "TU4");
      obs_data_set_int(d.get(), "qpi", cq);
      obs_data_set_int(d.get(), "qpp", cq);
      obs_data_set_int(d.get(), "qpb", cq);
      obs_data_set_int(d.get(), "bframes", 0);
    }
#endif
    if (std::getenv("ACROCLIP_NATIVE_TEST_SOFTWARE"))
      encoder.clear();
    if (encoder.empty() && c.value("allowSoftwareEncoder", false)) {
      for (size_t i = 0; obs_enum_encoder_types(i, &id); i++)
        if (std::string(id) == "obs_x264")
          encoder = id;
      if (!encoder.empty()) {
        // OBS x264 "VBR" is CRF with a VBV ceiling.
        obs_data_set_string(d.get(), "rate_control", "VBR");
        obs_data_set_int(d.get(), "crf", cq);
        obs_data_set_int(d.get(), "bitrate", ceiling);
        obs_data_set_string(d.get(), "preset", "veryfast");
        obs_data_set_string(d.get(), "x264opts", "bframes=0");
      }
    }
    if (encoder.empty())
      throw std::runtime_error(
          "No hardware video encoder was found. Turn on Allow software "
          "encoding in Settings to capture with your CPU");
    video = obs_video_encoder_create(encoder.c_str(), "Video", d.get(), nullptr);
    d.reset();
    if (!video)
      throw std::runtime_error("The hardware encoder could not be created");
    obs_encoder_set_video(video, obs_get_video());
    output = obs_output_create("acroclip_replay", "Replay", nullptr, nullptr);
    if (!output)
      throw std::runtime_error("The recording output could not be created");
    obs_output_set_video_encoder(output, video);
    audio.reserve(audioNames.size());
    for (size_t i = 0; i < audioNames.size(); i++) {
      d.reset(obs_data_create());
      obs_data_set_int(d.get(), "bitrate", 160);
      auto *a = obs_audio_encoder_create("ffmpeg_aac", audioNames[i].c_str(), d.get(),
                                         i, nullptr);
      d.reset();
      if (!a)
        throw std::runtime_error("The audio encoder could not be created");
      obs_encoder_set_audio(a, obs_get_audio());
      audio.push_back(a);
      obs_output_set_audio_encoder(output, a, i);
    }
    active = true;
    if (!obs_output_start(output))
      throw std::runtime_error(obs_output_get_last_error(output));
    if (std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE") &&
        c.value("testEncoderFailure", false))
      packets(nullptr);
    if (!active || encoderFailed)
      throw std::runtime_error("The recording encoder stopped during startup");
    emit({{"event", "recording"}, {"encoder", encoder}});
#ifdef __APPLE__
    if (std::getenv("ACROCLIP_NATIVE_TEST_AUDIO_TIMING"))
      emit({{"event","audio-timing"},{"phase","recording"},{"reportedNs",os_gettime_ns()},{"sources",acroclip::macos::audioTiming()}});
#endif
  }
public:
  // The command channel reads a state snapshot, not the recorder's mutexes,
  // encoder handles or replay storage.
  json status() {
    // Destruction belongs to the command thread, never an encoder callback.
    if (encoderFailed.exchange(false))
      stop();
    // A capture method fallback can fail when its source vanishes mid-switch. Status still
    // answers, so the app sees what capture is doing now rather than a failed poll.
    try {
      refreshCapture();
      refreshFailure.clear();
#ifdef __linux__
      // Starts the preview once the source reports its size.
      syncPreview();
#endif
    } catch (const std::exception &error) {
      if (refreshFailure != error.what())
        blog(LOG_WARNING, "Capture refresh failed: %s", error.what());
      refreshFailure = error.what();
    }
    std::lock_guard<std::mutex> lock(mutex);
    checkDeliveryGap();
    // Audio can arrive before the video encoder delivers usable footage.
    // Report only the video history that snapshot() can actually save.
    int64_t firstVideo = 0, lastVideo = 0;
    bool hasVideo = false;
    for (const auto &packet : ring) {
      if (packet.p.type != OBS_ENCODER_VIDEO)
        continue;
      if (!hasVideo) {
        if (!packet.p.keyframe)
          continue;
        firstVideo = packet.p.sys_dts_usec;
        hasVideo = true;
      }
      lastVideo = packet.p.sys_dts_usec;
    }
    double available = hasVideo ? (lastVideo - firstVideo) / 1000000. : 0;
    // The memory limit, rather than the configured length, bounds history.
    std::string historyWarning;
    if (active && historyLimitedAt &&
        os_gettime_ns() - historyLimitedAt < 5000000000ULL &&
        available + 1 < seconds)
      historyWarning = "Memory holds less than " + std::to_string(seconds) +
                       " s at this quality. Raise replay memory in Advanced, or lower the quality or clip length";
    bool fullscreen = false;
    std::string captureError;
#ifdef _WIN32
    HWND foreground = GetForegroundWindow();
    RECT rect{};
    MONITORINFO monitor{};
    monitor.cbSize = sizeof(monitor);
    if (foreground && GetWindowRect(foreground, &rect) &&
        GetMonitorInfo(
            MonitorFromWindow(foreground, MONITOR_DEFAULTTONEAREST),
            &monitor))
      fullscreen = rect.left <= monitor.rcMonitor.left &&
                   rect.top <= monitor.rcMonitor.top &&
                   rect.right >= monitor.rcMonitor.right &&
                   rect.bottom >= monitor.rcMonitor.bottom &&
                   foreground != GetDesktopWindow() &&
                   foreground != GetShellWindow();
#endif
#ifdef __APPLE__
    fullscreen = acroclip::macos::foregroundFullscreen();
    captureError = acroclip::macos::captureError();
#endif
    std::string portalToken;
    bool portalPicking = false;
#ifdef __linux__
    followPortalChoice();
    if (direct) {
      const auto now = os_gettime_ns();
      if (directWindows() && now - foregroundChecked > 1000000000ULL) {
        foregroundChecked = now;
        foregroundFullscreen = false;
        for (const auto &window : direct->windows())
          foregroundFullscreen = foregroundFullscreen || (window.foreground && window.fullscreen);
      }
      fullscreen = foregroundFullscreen;
      if (const auto opened = std::atomic_load(&directCapture))
        captureError = opened->message();
    } else if (acroclip::wayland::enabled() && screenCapture) {
      auto portal = std::atomic_load(&portalCapture);
      if (portal) {
        const auto health = portal->health();
        captureError = health.message(portal->window());
        portalPicking = !health.authorized && !health.failed && !health.closed;
        portalToken = portal->restoreToken();
      }
    }
#endif
#ifdef _WIN32
    if (active) followApplicationAudio();
#endif
    std::map<std::string, std::string> audioIssues;
    std::string audioWarning = additionalAudioError(&audioIssues);
#ifdef __linux__
    const auto sourceAudioError = captureAudioError();
    if (!sourceAudioError.empty()) audioIssues.emplace("capture", sourceAudioError);
#endif
    const nlohmann::json trackIssues = active || monitoring ? nlohmann::json(audioIssues) : nlohmann::json::object();
    if (audioWarning != audioWarningCandidate) {
      audioWarningCandidate = audioWarning;
      audioWarningSince = os_gettime_ns();
    }
    const std::string visibleAudioWarning = audioWarning.empty() || os_gettime_ns() - audioWarningSince >= 1200000000ULL ? audioWarning : "";
#ifdef _WIN32
    if(!listeningSource.empty()) {
      try {
        acroclip::windows::ListenRouting routing;
        if(listeningRequestedDevice=="default" && utf8(acroclip::windows::ListenRouting::identity(routing.device("default").Get()))!=listeningDevice) {
          const std::string source=listeningSource;
          listenAudio({{"source",source},{"deviceId","default"}});
        }
        routing.device(listeningDevice);
        const auto found=listenTarget(listeningSource);
        if(!found.source)throw std::runtime_error("The listening source is unavailable");
        if(found.kind=="input"||found.kind=="output") {
          const auto problem=audioHealth.error(found.source);
          // Keep an explicit listen request during normal asynchronous startup.
          // Endpoint loss and delivery failures are actual audition failures.
          if(!problem.empty()&&problem!="Audio capture is starting"&&problem!="Audio capture is reconnecting")throw std::runtime_error(problem);
        }
        if(listeningSource=="capture"&&!screenCapture){DWORD pid=0;GetWindowThreadProcessId(reinterpret_cast<HWND>(targetWindow.load()),&pid);if(!IsWindow(reinterpret_cast<HWND>(targetWindow.load()))||pid!=targetProcess)throw std::runtime_error("The listening source is unavailable");}
        for(const auto &extra:additionalAudio) {
          if(extra.id!=listeningSource || !extra.window)continue;
          DWORD pid=0;GetWindowThreadProcessId(reinterpret_cast<HWND>(extra.window),&pid);
          if(!IsWindow(reinterpret_cast<HWND>(extra.window)) || pid!=extra.pid)throw std::runtime_error("The listening source is unavailable");
        }
      } catch(const std::exception &error) {const std::string message=error.what();listenAudio({{"source",""}});listeningFailure=message;}
    }
#endif
    if (monitoring)
      emit({{"event", "audio-monitor"}, {"monitorMessage", listeningFailure.empty() ? audioWarning : listeningFailure}, {"listeningMessage", listeningFailure}, {"audioIssues", trackIssues}});
    if (captureError.empty() && deliveryInterrupted)
      captureError = "Waiting for recording to resume";
#ifdef _WIN32
    if (captureError.empty() && active && captureEnabled && !captureImageReady)
      captureError = desktopCovered ? "Waiting for the Windows security screen to close" : "Waiting for an image from the selected source";
#endif
    // The canvas settles on the first frames' size before footage starts. That is still startup,
    // not a lost screen.
    if (captureError.empty() && active && captureEnabled && waitingForPresetSize)
      captureError = "Waiting for an image from the selected source";
    if (captureError.empty() && active && screenCapture &&
        !targetAvailable())
      captureError = portalWindow ? "The selected window is unavailable" : "The selected screen is unavailable";
#ifdef __APPLE__
    if (std::getenv("ACROCLIP_NATIVE_TEST_AUDIO_TIMING"))
      emit({{"event","audio-timing"},{"phase","status"},{"reportedNs",os_gettime_ns()},{"firstVideoUs",firstVideo},{"lastVideoUs",lastVideo},{"sources",acroclip::macos::audioTiming()}});
#endif
    return {{"event", "status"},
          {"fullscreen", fullscreen},
          {"active", active.load()},
          {"source", sourceName},
          {"message", captureError},
          {"audioWarning", active ? visibleAudioWarning : ""},
          {"historyWarning", historyWarning},
          {"bufferedSource", bufferedSourceName},
          {"bufferedSourceId", bufferedSourceId},
          {"bufferedSourceKind", bufferedScreen ? "screen" : "app"},
          {"monitorMessage", monitoring && listeningFailure.empty() ? audioWarning : listeningFailure},
          {"listeningMessage", listeningFailure},
          {"audioIssues", trackIssues},
          {"sourceId", selectedSourceId},
          {"sourceKind", captureEnabled
                             ? (screenCapture && !portalWindow ? "screen" : "app")
                             : "waiting"},
          {"captureMethod", windowCompatibility ? "compatibility"
                            : gameCapture       ? "game"
                                                  : "window"},
#ifdef _WIN32
          {"desktopCovered", desktopCovered},
#endif
          {"waiting",
           active && (!targetAvailable() || captureInterrupted)},
          {"availableSeconds", std::min(double(seconds), available)},
          {"pendingSaves", clipWriter->pending()},
          {"portalRestoreToken", portalToken},
          {"portalWindow", portalWindow.load()},
          {"portalPicking", portalPicking}};
  }
  bool beginEncodedOutput() {
    if (!obs_output_can_begin_data_capture(output, 0) ||
        !obs_output_initialize_encoders(output, 0))
      return false;
    obs_output_begin_data_capture(output, 0);
    return true;
  }
  void endEncodedOutput() { obs_output_end_data_capture(output); }
  void showMeters(bool shown) { metersWanted = shown; }
#ifdef _WIN32
  json desktopActivity(const std::string &id) {
    const auto activity = acroclip::windows::desktopAudioActivity(desktop);
    return {{"event", "desktop-audio"}, {"id", id}, {"processes", activity.processes}, {"listings", activity.listings}};
  }
#endif
  json lifecycle(const std::string &id) {
    size_t sources = 0, attached = 0;
    obs_enum_all_sources([](void *count, obs_source_t *) {
      ++*static_cast<size_t *>(count);
      return true;
    }, &sources);
    for (uint32_t channel = 0; channel < 8; ++channel) {
      auto *source = obs_get_output_source(channel);
      if (source) {
        ++attached;
        obs_source_release(source);
      }
    }
    obs_video_info video{};
    obs_get_video_info(&video);
    std::lock_guard<std::mutex> lock(mutex);
    float listeningPeak = 0;
    bool listeningOutputActive = false;
#ifdef _WIN32
    if (!listeningDevice.empty()) {
      acroclip::windows::ListenRouting routing;
      listeningOutputActive = routing.audible(GetCurrentProcessId(), listeningDevice, false);
      listeningPeak = routing.peak(GetCurrentProcessId(), listeningDevice);
    }
#endif
    return {{"event", "lifecycle"},
          {"id", id},
          {"sources", sources}, {"attached", attached},
          {"active", active.load()},
          {"monitoring", monitoring.load()},
          {"listening", listeningSource},
          {"listeningPeak", listeningPeak},
          {"listeningOutputActive", listeningOutputActive},
          {"videoEncoder", this->video != nullptr},
          {"audioEncoders", audio.size()},
          {"historyPackets", ring.size()},
          // libOBS's own count of frames rendered late, for frame pacing checks.
          {"totalFrames", obs_get_total_frames()},
          {"laggedFrames", obs_get_lagged_frames()},
#ifdef _WIN32
          {"framePacing", framePacing.empty() ? "timer" : framePacing},
#endif
          {"width", video.output_width},
          {"height", video.output_height},
          {"fps", video.fps_num}};
  }
  json encoderFailure(const std::string &id) {
    size_t accepted = 0;
    {
      std::lock_guard<std::mutex> lock(mutex);
      accepted = requests.size();
    }
    packets(nullptr);
    return {{"event", "encoder-failure"},
            {"id", id},
            {"acceptedBeforeFailure", accepted}};
  }
#ifdef __linux__
  void closePortalSession() {
    auto portal = std::atomic_load(&portalCapture);
    if (!portal)
      throw std::runtime_error("No portal session is active");
    portal->closeSession();
  }
#endif

};
Recorder *recorder = nullptr;
int main(int argc, char **argv) {
  try {
    std::filesystem::path root =
        std::filesystem::absolute(argc > 1 ? argv[1] : ".");
#ifdef __APPLE__
    acroclip::macos::prepareProcess(root);
    muxExecutable = acroclip::macos::muxPath();
#endif
#ifdef __linux__
    // Match OBS's frontend: a failed mux pipe is a save failure, never a
    // SIGPIPE termination of the capture process and its retained footage.
    sigset_t brokenPipe{};
    sigemptyset(&brokenPipe);
    sigaddset(&brokenPipe, SIGPIPE);
    if (pthread_sigmask(SIG_BLOCK, &brokenPipe, nullptr) != 0)
      throw std::runtime_error("Could not configure recorder pipe handling");
    if (!XInitThreads())
      throw std::runtime_error("X11 thread initialization failed");
    auto waylandPlatform = std::make_unique<acroclip::wayland::Platform>();
    struct ObsShutdown {
      bool initialized = false;
      ~ObsShutdown() {
        if (initialized)
          obs_shutdown();
      }
    } obsShutdown;
#endif
    base_set_log_handler(logger, nullptr);
#ifdef _WIN32
    if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2)) SetProcessDPIAware();
#endif
#ifdef _WIN32
    if (argc > 2 && std::string(argv[2]) == "--candidates") { emit({{"event","candidates"},{"windows",captureCandidates()}}); return 0; }
    // Before libOBS starts its video thread, which is the only caller.
    framePacing = acroclip::windows::installFramePacing(ACROCLIP_OBS_VERSION);
    blog(LOG_INFO, "Frame pacing: %s", framePacing.empty() ? "waits on a high-resolution timer" : framePacing.c_str());
#endif
    // win-capture starts an upstream network updater when its cache directory
    // is writable. Reserve that path as a file. The upstream updater returns
    // before creating its HTTP thread, while bundled locale data still works.
    auto config = std::filesystem::temp_directory_path() / "AcroClip" /
                  "offline-module-config";
    std::filesystem::create_directories(config);
    auto disabledUpdater = config / "win-capture";
    if (std::filesystem::is_directory(disabledUpdater))
      throw std::runtime_error("The offline recorder configuration is invalid");
    std::ofstream(disabledUpdater, std::ios::app).close();
    if (!std::filesystem::is_regular_file(disabledUpdater))
      throw std::runtime_error(
          "Could not disable capture compatibility updates");
    if (!
#ifdef __APPLE__
        acroclip::macos::startup("en-US", config.u8string().c_str())
#else
        obs_startup("en-US", config.u8string().c_str(), nullptr)
#endif
    )
      throw std::runtime_error("libOBS initialization failed");
#ifdef __linux__
    // The app picks host or bundled copies of driver-facing libraries
    // (src/main/linux-runtime.ts) and names the ones that fell back to ours.
    if (const char *fallbacks = std::getenv("ACROCLIP_LIBRARY_FALLBACKS"))
      blog(LOG_INFO, "Bundled libraries in use instead of the system's: %s",
           fallbacks);
    obsShutdown.initialized = true;
    if (!acroclip::wayland::enabled()) {
      if (!std::getenv("DISPLAY"))
        throw std::runtime_error(
            "An X11 display is required for native recording");
      auto *display = XOpenDisplay(nullptr);
      if (!display)
        throw std::runtime_error("The X11 display could not be opened");
      obs_set_nix_platform(OBS_NIX_PLATFORM_X11_EGL);
      obs_set_nix_platform_display(display);
    }
    if (std::getenv("DISPLAY") && *std::getenv("DISPLAY")) {
      candidateConnection = xcb_connect(nullptr, nullptr);
      if (xcb_connection_has_error(candidateConnection)) {
        xcb_disconnect(candidateConnection);
        candidateConnection = nullptr;
        if (!acroclip::wayland::enabled())
          throw std::runtime_error(
              "X11 application identity connection failed");
      }
    }
    muxExecutable = (root / "obs-ffmpeg-mux").string();
#endif
    obs_add_data_path(((root / "data/libobs").u8string() + "/").c_str());
    obs_video_info initial{};
    initial.graphics_module = graphicsModule();
    initial.fps_num = 30;
    initial.fps_den = 1;
    initial.base_width = 1920;
    initial.base_height = 1080;
    initial.output_width = 1920;
    initial.output_height = 1080;
    initial.output_format = VIDEO_FORMAT_NV12;
    initial.gpu_conversion = true;
    initial.colorspace = VIDEO_CS_709;
    initial.range = VIDEO_RANGE_PARTIAL;
    if (obs_reset_video(&initial) != OBS_VIDEO_SUCCESS)
      throw std::runtime_error("Graphics initialization failed");
#ifdef _WIN32
    // The pinned win-capture module resolves hook initialization assets through
    // ../../data, independently of its configured module data path.
    const auto originalDirectory = std::filesystem::current_path();
    std::filesystem::current_path(root / "obs-plugins/64bit");
    for (auto name : {"win-capture", "win-wasapi", "obs-ffmpeg", "obs-nvenc",
                      "obs-qsv11", "obs-x264"}) {
      obs_module_t *module = nullptr;
      auto dll = root / "obs-plugins/64bit" / (std::string(name) + ".dll");
      auto data = root / "data/obs-plugins" / name;
      if (obs_open_module(&module, dll.u8string().c_str(),
                          data.u8string().c_str()) == MODULE_SUCCESS)
        obs_init_module(module);
    }
    std::filesystem::current_path(originalDirectory);
#elif defined(__APPLE__)
    acroclip::macos::loadModules();
#elif defined(__linux__)
    for (auto name : {"linux-capture", "linux-pulseaudio", "obs-ffmpeg",
                      "obs-nvenc", "obs-x264"}) {
      if (std::string(name) == "obs-nvenc" &&
          std::getenv("ACROCLIP_NATIVE_TEST_SOFTWARE"))
        continue;
      obs_module_t *module = nullptr;
      auto file = root / "obs-plugins" / (std::string(name) + ".so");
      auto data = root / "data/obs-plugins" / name;
      if (obs_open_module(&module, file.string().c_str(),
                          data.string().c_str()) == MODULE_SUCCESS)
        obs_init_module(module);
    }
    if (acroclip::wayland::enabled()) {
      acroclip::wayland::loadModule(
          (root / "obs-plugins/linux-pipewire.so").string(),
          (root / "data/obs-plugins/linux-pipewire").string());
      // The desktop's own capture first. Its source list needs no system dialog.
      // A desktop without a working picker has nothing to fall back to.
      const bool preferPicker = std::getenv("ACROCLIP_SYSTEM_PICKER") && (acroclip::wayland::sharedTypes() & 1);
      if (!preferPicker && !std::getenv("ACROCLIP_NATIVE_TEST_PORTAL")) {
        direct = acroclip::wayland::connectImageCopy();
        // A desktop that offers both gets the one that can also capture windows.
        if (!direct || !direct->capturesWindows())
          if (auto plasma = acroclip::wayland::connectPlasma())
            direct = std::move(plasma);
      }
      if (direct)
        blog(LOG_INFO, "Direct capture through %s, %s", direct->name(),
             direct->capturesWindows() ? "screens and windows" : "screens only");
      else if (!(acroclip::wayland::sharedTypes() & 1))
        throw std::runtime_error("The system portal cannot share a screen");
    }
#endif
    obs_post_load_modules();
#ifdef __linux__
    const bool previewAvailable = acroclip::preview::initialize();
#endif
    acroclip::filters::registerAudioFilters();
#ifdef _WIN32
    acroclip::windows::registerDesktopAudio();
#elif defined(__APPLE__)
    acroclip::macos::registerDesktopAudio();
#endif
#ifdef __linux__
    registerX11CompatibilitySource();
    registerLinuxApplicationAudio();
    registerLinuxDeviceAudio();
#endif
    obs_audio_info ai{};
    ai.samples_per_sec = 48000;
    ai.speakers = SPEAKERS_STEREO;
    if (!obs_reset_audio(&ai))
      throw std::runtime_error("Audio initialization failed");
    if(std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE")) {
      obs_source_info tone{};tone.id="acroclip_test_tone";tone.type=OBS_SOURCE_TYPE_INPUT;tone.output_flags=OBS_SOURCE_AUDIO;
      tone.get_name=[](void*){return "Controlled test audio";};tone.create=[](obs_data_t*,obs_source_t*)->void*{return new int(0);};tone.destroy=[](void*value){delete static_cast<int*>(value);};obs_register_source(&tone);
    }
    idleVideo();
    obs_output_info info{};
    info.id = "acroclip_replay";
    info.flags = OBS_OUTPUT_AV | OBS_OUTPUT_ENCODED | OBS_OUTPUT_MULTI_TRACK;
    info.get_name = [](void *) { return "AcroClip replay"; };
    info.create = [](obs_data_t *, obs_output_t *) -> void * {
      return recorder;
    };
    info.destroy = [](void *) {};
    info.start = [](void *data) {
      auto *r = static_cast<Recorder *>(data);
      return r->beginEncodedOutput();
    };
    info.stop = [](void *data, uint64_t) {
      static_cast<Recorder *>(data)->endEncodedOutput();
    };
    info.encoded_packet = [](void *data, encoder_packet *p) {
      static_cast<Recorder *>(data)->packets(p);
    };
    obs_register_output(&info);
    {
      Recorder r;
      recorder = &r;
      json ready = {{"event", "ready"},
                    {"audioMonitor", true},
                    {"audioListen", true},
                    {"version", obs_get_version_string()},
                    {"encoders", hardwareEncoders()}};
#ifdef __linux__
      if (acroclip::wayland::enabled()) {
        ready["captureBackend"] = direct ? "wayland-direct" : "wayland-portal";
        ready["sourceKinds"] = json::array({"screen"});
        if (directWindows() ||
            (candidateConnection &&
             !xcb_connection_has_error(candidateConnection))) {
          ready["sourceKinds"].push_back("app");
          ready["sourceKinds"].push_back("auto");
          ready["applicationBackend"] = directWindows() ? "wayland" : "xwayland";
        }
        ready["portalPicker"] = !direct;
        if (!direct && (acroclip::wayland::sharedTypes() & 2)) {
          ready["portalWindows"] = true;
          if (ready["sourceKinds"].size() == 1)
            ready["sourceKinds"].push_back("app");
        }
      }
      ready["preview"] = previewAvailable;
#endif
      emit(ready);
      std::string line;
      while (std::getline(std::cin, line)) {
        json c;
        try {
          c = json::parse(line);
          std::string action = c.value("action", "");
          if (action == "start")
            r.start(c);
          else if (action == "stop") {
            r.stop();
            emit({{"event", "stopped"}});
          } else if (action == "save")
            r.save(c);
          else if (action == "source")
            r.source(c);
          else if (action == "listen-audio")
            r.listenAudio(c);
          else if (action == "monitor-audio")
            r.monitorAudio(c);
          else if (action == "audio")
            r.setAudio(c);
          else if (action == "attach-audio")
            r.attachAudio(c);
          else if (action == "meters")
            r.showMeters(c.value("shown", true));
#ifdef __linux__
          else if (action == "preview")
            r.preview(c);
          else if (action == "portal-choose")
            r.choosePortal(c);
          else if (action == "portal-release")
            r.releasePortal();
#endif
#ifdef __linux__
          else if (action == "test-close-portal" &&
                   std::getenv("ACROCLIP_NATIVE_TEST_PORTAL")) {
            r.closePortalSession();
          }
#endif
          else if (action == "exit") {
            // The app sends this once every save has reported back. Tearing OBS down takes 3 to 4 s
            // (capture, encoders, devices, the game hook, obs_shutdown), and the system releases all
            // of it with the process anyway. Only clip writes still in flight need to finish.
            r.finishWrites();
            blog(LOG_INFO, "Recorder shutdown: clip writes finished, exiting");
            std::cout.flush();
            std::fflush(stderr);
            std::_Exit(0);
          }
#ifdef __linux__
          else if (action == "screens") {
            json screens = json::array();
            if (direct)
              for (const auto &screen : direct->screens())
                screens.push_back({{"id", screen.id}, {"name", screen.name}, {"x", screen.x}, {"y", screen.y},
                                   {"width", screen.width}, {"height", screen.height}});
            emit({{"event", "screens"}, {"screens", screens}});
          }
#endif
          else if (action == "candidates") {
#if defined(_WIN32) || defined(__linux__)
            emit({{"event", "candidates"}, {"windows", captureCandidates()}});
#elif defined(__APPLE__)
            emit({{"event", "candidates"},
                  {"windows", acroclip::macos::candidates()}});
#else
            emit({{"event", "candidates"}, {"windows", json::array()}});
#endif
          } else if (action == "windows") {
#ifdef _WIN32
            auto *props = obs_get_source_properties("window_capture");
            auto *p = obs_properties_get(props, "window");
            json windows = json::array();
            for (size_t i = 0; i < obs_property_list_item_count(p); i++)
              windows.push_back(
                  {{"name", obs_property_list_item_name(p, i)},
                   {"value", obs_property_list_item_string(p, i)}});
            obs_properties_destroy(props);
            emit({{"event", "windows"}, {"windows", windows}});
#endif
          } else if (action == "audio-devices") {
            std::string kind = c.value("kind", "input");
            if (kind != "input" && kind != "output")
              throw std::runtime_error("Choose input or output audio devices");
#ifdef __APPLE__
            if (kind == "output")
              emit({{"event", "audio-devices"},
                    {"devices", acroclip::macos::outputDevices()}});
            else {
#endif
              auto *props = obs_get_source_properties(
                  kind == "input" ? microphoneType() :
#ifdef _WIN32
                  "wasapi_output_capture"
#elif defined(__linux__)
                  linuxOutputAudioType()
#else
                  desktopType()
#endif
              );
              auto *property =
                  props ? obs_properties_get(props, "device_id") : nullptr;
              json devices = json::array();
              if (property)
                for (size_t i = 0; i < obs_property_list_item_count(property);
                     i++)
                  devices.push_back(
                      {{"name", obs_property_list_item_name(property, i)},
                       {"id", obs_property_list_item_string(property, i)}});
              obs_properties_destroy(props);
              emit({{"event", "audio-devices"}, {"devices", devices}});
#ifdef __APPLE__
            }
#endif
          } else if (action == "test-listener-source" && std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE")) {
            r.testListenerSource(c.value("desktop",false));
          } else if (action == "test-listener-tone" && std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE")) {
            r.testListenerTone();
          } else if (action == "test-lifecycle" &&
                     std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE")) {
            emit(r.lifecycle(c.value("id", "")));
          } else if (action == "test-encoder-failure" &&
                     std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE")) {
            emit(r.encoderFailure(c.value("id", "")));
          }
#ifdef _WIN32
          else if (action == "test-desktop-audio" && std::getenv("ACROCLIP_NATIVE_TEST_LIFECYCLE")) {
            emit(r.desktopActivity(c.value("id", "")));
          }
#endif
          else if (action == "status") {
            emit(r.status());
          }
          emit({{"event", "response"}, {"id", c.value("id", "")}});
        } catch (const std::exception &e) {
          emit({{"event", "error"},
                {"id", c.value("id", std::string(""))},
                {"action", c.value("action", std::string(""))},
                {"requestId", c.value("requestId", std::string(""))},
                {"message", e.what()}});
        }
      }
    }
#ifdef __linux__
    direct.reset();
#endif
    obs_shutdown();
#ifdef __linux__
    obsShutdown.initialized = false;
#endif
    return 0;
  } catch (const std::exception &e) {
    emit({{"event", "error"}, {"message", e.what()}});
    return 1;
  }
}
