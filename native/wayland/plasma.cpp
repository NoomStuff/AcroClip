// SPDX-License-Identifier: GPL-2.0-or-later
#include "direct.hpp"
#include "plasma-window-management-client-protocol.h"
#include "xdg-output-unstable-v1-client-protocol.h"
#include "zkde-screencast-unstable-v1-client-protocol.h"
#include <algorithm>
#include <cerrno>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <deque>
#include <functional>
#include <future>
#include <map>
#include <mutex>
#include <poll.h>
#include <stdexcept>
#include <sys/eventfd.h>
#include <sys/stat.h>
#include <thread>
#include <tuple>
#include <unistd.h>
#include <wayland-client.h>

/**
 * KWin lists its screens and windows over Wayland and streams one of them over
 * PipeWire. It offers both protocols only to programs whose desktop entry asks
 * for them, which src/main/plasma-capture.ts writes before the recorder starts.
 */
namespace acroclip::wayland {
namespace {
using Clock = std::chrono::steady_clock;
// The versions the vendored protocol files describe.
constexpr uint32_t screencastVersion = 6, managementVersion = 23;
// The first one that names windows by an identifier that KWin never reuses.
constexpr uint32_t uuidVersion = 13;
constexpr auto streamTimeout = std::chrono::seconds(3);
constexpr auto connectTimeout = std::chrono::seconds(1);
// KWin looks at its desktop entries at most every 1.5 seconds, and rebuilds
// their cache while it does.
constexpr auto grantTimeout = std::chrono::milliseconds(2900);
constexpr auto grantRetry = std::chrono::milliseconds(150);
constexpr auto newEntry = std::chrono::seconds(10);
constexpr const char *entryName = "dev.acroclip.app.recorder.desktop";

struct Output {
  wl_output *output = nullptr;
  zxdg_output_v1 *logical = nullptr;
  std::string name, logicalName, description;
  int x = 0, y = 0, width = 0, height = 0;
  int logicalX = 0, logicalY = 0, logicalWidth = 0, logicalHeight = 0;
  int transform = 0;
  bool sideways() const { return transform % 2; }
  int pixelWidth() const { return sideways() ? height : width; }
  int pixelHeight() const { return sideways() ? width : height; }
  std::string id(uint32_t global) const {
    if (!name.empty())
      return name;
    return logicalName.empty() ? "output-" + std::to_string(global) : logicalName;
  }
};
class Connection;
struct Window {
  Connection *owner = nullptr;
  org_kde_plasma_window *window = nullptr;
  std::string uuid, title, appId;
  uint64_t handle = 0;
  uint32_t pid = 0, state = 0;
  int x = 0, y = 0, width = 0, height = 0;
  bool ready = false;
  static Window &of(void *data) { return *static_cast<Window *>(data); }
};
struct Stream {
  zkde_screencast_stream_unstable_v1 *stream = nullptr;
  // Empty for a screen.
  std::string uuid;
  std::mutex mutex;
  std::condition_variable changed;
  uint32_t node = 0;
  uint64_t serial = 0;
  bool created = false, ended = false;
  std::string error;
};

/** Plasma's own windows, which are part of the desktop rather than something to clip. */
bool desktopWindow(const std::string &appId) {
  static const char *const names[] = {
      "plasmashell", "org.kde.plasmashell", "ksmserver-logout-greeter", "org.kde.ksmserver-logout-greeter",
      "krunner",     "org.kde.krunner",     "xwaylandvideobridge",      "org.kde.xwaylandvideobridge",
      "ksplashqml",  "kwin_wayland",        "kscreenlocker_greet",      "org.freedesktop.impl.portal.desktop.kde"};
  return std::any_of(std::begin(names), std::end(names), [&](const char *name) { return appId == name; });
}

/** One connection to KWin. Its thread owns everything but the streams' results. */
class Connection {
public:
  Connection() {
    display = wl_display_connect(nullptr);
    if (!display)
      return;
    registry = wl_display_get_registry(display);
    static const wl_registry_listener listener{
        [](void *data, wl_registry *, uint32_t id, const char *interface, uint32_t version) {
          static_cast<Connection *>(data)->global(id, interface, version);
        },
        [](void *data, wl_registry *, uint32_t id) { static_cast<Connection *>(data)->removed(id); }};
    wl_registry_add_listener(registry, &listener, this);
    const auto deadline = Clock::now() + connectTimeout;
    hung = !roundtrip(deadline);
    if (hung || !screencast)
      return;
    for (auto &[id, output] : outputs)
      describe(output);
    // Once for the list of windows and the screens' details, once for the windows' details.
    hung = !roundtrip(deadline) || !roundtrip(deadline);
    if (hung)
      return;
    wake = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
    if (wake < 0)
      return;
    thread = std::thread([this] { loop(); });
  }
  Connection(const Connection &) = delete;
  Connection &operator=(const Connection &) = delete;
  ~Connection() {
    if (thread.joinable()) {
      {
        std::lock_guard lock(mutex);
        stopping = true;
      }
      signal();
      thread.join();
    }
    if (wake >= 0)
      close(wake);
    if (!display)
      return;
    for (auto &[id, output] : outputs)
      destroy(output);
    for (auto &window : windows)
      org_kde_plasma_window_destroy(window->window);
    for (auto &stream : streams)
      zkde_screencast_stream_unstable_v1_close(stream->stream);
    if (logicalOutputs)
      zxdg_output_manager_v1_destroy(logicalOutputs);
    if (management)
      wl_proxy_destroy(reinterpret_cast<wl_proxy *>(management));
    if (screencast)
      zkde_screencast_unstable_v1_destroy(screencast);
    wl_registry_destroy(registry);
    wl_display_flush(display);
    wl_display_disconnect(display);
  }
  bool ready() const { return thread.joinable(); }
  /** KWin answers, whatever it offers. */
  bool reachable() const { return display && !hung; }
  bool listsWindows() const { return management != nullptr; }

  /** Runs this on the connection's thread, which alone touches the protocol objects. */
  void run(const std::function<void()> &callback) {
    std::packaged_task<void()> task(callback);
    auto result = task.get_future();
    {
      std::lock_guard lock(mutex);
      tasks.push_back(&task);
    }
    signal();
    result.get();
  }
  // Only inside run().
  std::map<uint32_t, Output> outputs;
  std::vector<std::unique_ptr<Window>> windows;
  bool lost = false;
  std::shared_ptr<Stream> stream(const std::function<zkde_screencast_stream_unstable_v1 *(zkde_screencast_unstable_v1 *)> &request,
                                 const std::string &uuid) {
    auto result = std::make_shared<Stream>();
    result->uuid = uuid;
    result->stream = request(screencast);
    static const zkde_screencast_stream_unstable_v1_listener listener{
        [](void *data, zkde_screencast_stream_unstable_v1 *) {
          settle(*static_cast<Stream *>(data), [](Stream &stream) { stream.ended = true; });
        },
        [](void *data, zkde_screencast_stream_unstable_v1 *, uint32_t node) {
          settle(*static_cast<Stream *>(data), [node](Stream &stream) {
            stream.node = node;
            stream.created = true;
          });
        },
        [](void *data, zkde_screencast_stream_unstable_v1 *, const char *error) {
          settle(*static_cast<Stream *>(data), [error](Stream &stream) {
            stream.error = error;
            stream.ended = true;
          });
        },
        [](void *data, zkde_screencast_stream_unstable_v1 *, uint32_t high, uint32_t low) {
          settle(*static_cast<Stream *>(data),
                 [high, low](Stream &stream) { stream.serial = uint64_t(high) << 32 | low; });
        }};
    zkde_screencast_stream_unstable_v1_add_listener(result->stream, &listener, result.get());
    streams.push_back(result);
    return result;
  }
  void end(const std::shared_ptr<Stream> &stream) {
    zkde_screencast_stream_unstable_v1_close(stream->stream);
    streams.erase(std::remove(streams.begin(), streams.end(), stream), streams.end());
  }
  bool hasWindow(const std::string &uuid) const {
    return std::any_of(windows.begin(), windows.end(), [&](const auto &window) { return window->uuid == uuid; });
  }

private:
  wl_display *display = nullptr;
  wl_registry *registry = nullptr;
  zkde_screencast_unstable_v1 *screencast = nullptr;
  org_kde_plasma_window_management *management = nullptr;
  zxdg_output_manager_v1 *logicalOutputs = nullptr;
  std::vector<std::shared_ptr<Stream>> streams;
  int wake = -1;
  std::thread thread;
  std::mutex mutex;
  std::deque<std::packaged_task<void()> *> tasks;
  bool stopping = false, hung = false;

  static void settle(Stream &stream, const std::function<void(Stream &)> &change) {
    {
      std::lock_guard lock(stream.mutex);
      change(stream);
    }
    stream.changed.notify_all();
  }
  void signal() const {
    const uint64_t one = 1;
    // Only fails when the counter is full, and then the thread is already awake.
    [[maybe_unused]] const auto written = write(wake, &one, sizeof one);
  }
  /** Before the thread starts. Gives up rather than hang with a compositor that does. */
  bool roundtrip(Clock::time_point deadline) {
    bool done = false;
    auto *callback = wl_display_sync(display);
    static const wl_callback_listener listener{
        [](void *data, wl_callback *, uint32_t) { *static_cast<bool *>(data) = true; }};
    wl_callback_add_listener(callback, &listener, &done);
    while (!done) {
      if (wl_display_prepare_read(display) != 0) {
        if (wl_display_dispatch_pending(display) < 0)
          break;
        continue;
      }
      wl_display_flush(display);
      const auto left = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - Clock::now()).count();
      pollfd file{wl_display_get_fd(display), POLLIN, 0};
      if (left <= 0 || poll(&file, 1, int(left)) <= 0) {
        wl_display_cancel_read(display);
        if (left <= 0)
          break;
        continue;
      }
      if (wl_display_read_events(display) < 0 || wl_display_dispatch_pending(display) < 0)
        break;
    }
    wl_callback_destroy(callback);
    return done;
  }
  void loop() {
    for (;;) {
      std::deque<std::packaged_task<void()> *> pending;
      {
        std::lock_guard lock(mutex);
        if (stopping && tasks.empty())
          return;
        pending.swap(tasks);
      }
      for (auto *task : pending)
        (*task)();
      if (!lost)
        while (wl_display_prepare_read(display) != 0)
          if (wl_display_dispatch_pending(display) < 0) {
            lose();
            break;
          }
      bool blocked = false;
      if (!lost)
        blocked = wl_display_flush(display) < 0 && errno == EAGAIN;
      // A negative file is skipped, so a lost connection only waits for tasks.
      pollfd files[]{{lost ? -1 : wl_display_get_fd(display), short(blocked ? POLLIN | POLLOUT : POLLIN), 0},
                     {wake, POLLIN, 0}};
      poll(files, 2, -1);
      uint64_t count;
      [[maybe_unused]] const auto drained = read(wake, &count, sizeof count);
      if (lost)
        continue;
      if (files[0].revents & (POLLIN | POLLERR | POLLHUP)) {
        if (wl_display_read_events(display) < 0 || wl_display_dispatch_pending(display) < 0)
          lose();
      } else
        wl_display_cancel_read(display);
    }
  }
  void lose() {
    blog(LOG_WARNING, "[acroclip] The connection to KWin ended");
    lost = true;
    for (auto &stream : streams)
      settle(*stream, [](Stream &value) { value.ended = true; });
  }

  void global(uint32_t id, const std::string &interface, uint32_t version) {
    const auto bind = [&](const wl_interface &type, uint32_t supported) {
      return wl_registry_bind(registry, id, &type, std::min(version, supported));
    };
    if (interface == wl_output_interface.name) {
      auto &output = outputs[id];
      output.output = static_cast<wl_output *>(bind(wl_output_interface, 4));
      static const wl_output_listener listener{
          [](void *data, wl_output *, int32_t x, int32_t y, int32_t, int32_t, int32_t, const char *make,
             const char *model, int32_t transform) {
            auto &value = *static_cast<Output *>(data);
            value.x = x;
            value.y = y;
            value.transform = transform;
            if (value.description.empty() && make && model)
              value.description = std::string(make) + " " + model;
          },
          [](void *data, wl_output *, uint32_t flags, int32_t width, int32_t height, int32_t) {
            if (!(flags & WL_OUTPUT_MODE_CURRENT))
              return;
            auto &value = *static_cast<Output *>(data);
            value.width = width;
            value.height = height;
          },
          [](void *, wl_output *) {},
          [](void *, wl_output *, int32_t) {},
          [](void *data, wl_output *, const char *name) { static_cast<Output *>(data)->name = name; },
          [](void *data, wl_output *, const char *text) { static_cast<Output *>(data)->description = text; }};
      wl_output_add_listener(output.output, &listener, &output);
      describe(output);
    } else if (interface == zxdg_output_manager_v1_interface.name) {
      logicalOutputs = static_cast<zxdg_output_manager_v1 *>(bind(zxdg_output_manager_v1_interface, 3));
    } else if (interface == zkde_screencast_unstable_v1_interface.name) {
      screencast = static_cast<zkde_screencast_unstable_v1 *>(bind(zkde_screencast_unstable_v1_interface, screencastVersion));
    } else if (interface == org_kde_plasma_window_management_interface.name && version >= uuidVersion) {
      management = static_cast<org_kde_plasma_window_management *>(
          bind(org_kde_plasma_window_management_interface, managementVersion));
      static const org_kde_plasma_window_management_listener listener{
          [](void *, org_kde_plasma_window_management *, uint32_t) {},
          [](void *, org_kde_plasma_window_management *, uint32_t) {},
          [](void *, org_kde_plasma_window_management *, wl_array *) {},
          [](void *, org_kde_plasma_window_management *, const char *) {},
          [](void *data, org_kde_plasma_window_management *, uint32_t, const char *uuid) {
            static_cast<Connection *>(data)->windowAdded(uuid);
          },
          [](void *, org_kde_plasma_window_management *) {}};
      org_kde_plasma_window_management_add_listener(management, &listener, this);
    }
  }
  void removed(uint32_t id) {
    const auto found = outputs.find(id);
    if (found == outputs.end())
      return;
    destroy(found->second);
    outputs.erase(found);
  }
  void destroy(Output &output) {
    if (output.logical)
      zxdg_output_v1_destroy(output.logical);
    if (wl_output_get_version(output.output) >= WL_OUTPUT_RELEASE_SINCE_VERSION)
      wl_output_release(output.output);
    else
      wl_output_destroy(output.output);
  }
  /** Asks for the logical layout, once both the screen and the manager are known. */
  void describe(Output &output) {
    if (output.logical || !logicalOutputs)
      return;
    output.logical = zxdg_output_manager_v1_get_xdg_output(logicalOutputs, output.output);
    static const zxdg_output_v1_listener listener{
        [](void *data, zxdg_output_v1 *, int32_t x, int32_t y) {
          auto &value = *static_cast<Output *>(data);
          value.logicalX = x;
          value.logicalY = y;
        },
        [](void *data, zxdg_output_v1 *, int32_t width, int32_t height) {
          auto &value = *static_cast<Output *>(data);
          value.logicalWidth = width;
          value.logicalHeight = height;
        },
        [](void *, zxdg_output_v1 *) {},
        [](void *data, zxdg_output_v1 *, const char *name) { static_cast<Output *>(data)->logicalName = name; },
        [](void *, zxdg_output_v1 *, const char *) {}};
    zxdg_output_v1_add_listener(output.logical, &listener, &output);
  }
  void windowAdded(const std::string &uuid) {
    if (hasWindow(uuid))
      return;
    auto added = std::make_unique<Window>();
    added->owner = this;
    added->uuid = uuid;
    added->handle = directHandle("plasma:" + uuid);
    added->window = org_kde_plasma_window_management_get_window_by_uuid(management, uuid.c_str());
    static const org_kde_plasma_window_listener listener = [] {
      // Set by name: the events differ in number and order between versions of the protocol.
      org_kde_plasma_window_listener events{};
      events.title_changed = [](void *data, org_kde_plasma_window *, const char *title) {
        Window::of(data).title = title;
      };
      events.app_id_changed = [](void *data, org_kde_plasma_window *, const char *appId) {
        Window::of(data).appId = appId;
      };
      events.state_changed = [](void *data, org_kde_plasma_window *, uint32_t state) {
        Window::of(data).state = state;
      };
      events.virtual_desktop_changed = [](void *, org_kde_plasma_window *, int32_t) {};
      events.themed_icon_name_changed = [](void *, org_kde_plasma_window *, const char *) {};
      events.unmapped = [](void *data, org_kde_plasma_window *) {
        auto &window = Window::of(data);
        window.owner->windowRemoved(window);
      };
      events.initial_state = [](void *data, org_kde_plasma_window *) { Window::of(data).ready = true; };
      events.parent_window = [](void *, org_kde_plasma_window *, org_kde_plasma_window *) {};
      events.geometry = [](void *data, org_kde_plasma_window *, int32_t x, int32_t y, uint32_t width, uint32_t height) {
        auto &window = Window::of(data);
        window.x = x;
        window.y = y;
        window.width = int(width);
        window.height = int(height);
      };
      events.icon_changed = [](void *, org_kde_plasma_window *) {};
      events.pid_changed = [](void *data, org_kde_plasma_window *, uint32_t pid) { Window::of(data).pid = pid; };
      events.virtual_desktop_entered = [](void *, org_kde_plasma_window *, const char *) {};
      events.virtual_desktop_left = [](void *, org_kde_plasma_window *, const char *) {};
      events.application_menu = [](void *, org_kde_plasma_window *, const char *, const char *) {};
      events.activity_entered = [](void *, org_kde_plasma_window *, const char *) {};
      events.activity_left = [](void *, org_kde_plasma_window *, const char *) {};
      events.resource_name_changed = [](void *, org_kde_plasma_window *, const char *) {};
      // Plasma 6.5 and newer stream the window with its title bar, so the size without it is no use.
      events.client_geometry = [](void *, org_kde_plasma_window *, int32_t, int32_t, uint32_t, uint32_t) {};
      events.mapped = [](void *, org_kde_plasma_window *) {};
      events.resource_class_changed = [](void *, org_kde_plasma_window *, const char *) {};
      return events;
    }();
    org_kde_plasma_window_add_listener(added->window, &listener, added.get());
    windows.push_back(std::move(added));
  }
  void windowRemoved(const Window &window) {
    org_kde_plasma_window_destroy(window.window);
    windows.erase(
        std::find_if(windows.begin(), windows.end(), [&](const auto &entry) { return entry.get() == &window; }));
  }
};

/** The patched linux-pipewire module's view of the stream. */
struct Health {
  bool known = false, failed = false, valid = false;
  int state = 0;
};
Health healthOf(obs_source_t *source) {
  calldata_t data{};
  calldata_init(&data);
  Health result;
  result.known = proc_handler_call(obs_source_get_proc_handler(source), "acroclip_status", &data);
  result.failed = !result.known || calldata_bool(&data, "failed");
  result.valid = calldata_bool(&data, "valid_frame");
  result.state = int(calldata_int(&data, "stream_state"));
  calldata_free(&data);
  return result;
}

class PlasmaCapture final : public DirectCapture {
public:
  PlasmaCapture(std::shared_ptr<Connection> connection, std::shared_ptr<Stream> stream, int fps)
      : connection(std::move(connection)), stream(std::move(stream)) {
    auto *settings = obs_data_create();
    obs_data_set_int(settings, "AcroClipNode", this->stream->node);
    obs_data_set_int(settings, "AcroClipSerial", static_cast<long long>(this->stream->serial));
    // KWin copies every frame it sends. Twice the recorded rate keeps the newest frame fresh
    // without copying all of a 240 Hz screen.
    obs_data_set_int(settings, "AcroClipMaxFramerate", std::max(fps, 1) * 2);
    value = obs_source_create_private("acroclip-pipewire-node-source", "Plasma capture", settings);
    obs_data_release(settings);
    if (value && !healthOf(value).known) {
      obs_source_release(value);
      value = nullptr;
    }
    if (!value) {
      end();
      throw std::runtime_error("The screen capture module can't play the desktop's image");
    }
  }
  PlasmaCapture(const PlasmaCapture &) = delete;
  PlasmaCapture &operator=(const PlasmaCapture &) = delete;
  ~PlasmaCapture() override {
    obs_source_release(value);
    end();
  }
  obs_source_t *source() const override { return value; }
  bool working() const override {
    const auto health = healthOf(value);
    return !stopped(health) && health.valid;
  }
  std::string message() const override {
    const auto health = healthOf(value);
    if (stopped(health)) {
      if (stream->uuid.empty())
        return "Screen capture stopped";
      // KWin announces that a window is gone together with the end of its stream.
      bool closed = false;
      connection->run([&] { closed = !connection->lost && !connection->hasWindow(stream->uuid); });
      return closed ? "The window closed" : "Screen capture stopped";
    }
    return health.valid ? std::string() : "Waiting for screen capture";
  }

private:
  // PW_STREAM_STATE_PAUSED
  static constexpr int paused = 2;
  std::shared_ptr<Connection> connection;
  std::shared_ptr<Stream> stream;
  obs_source_t *value = nullptr;
  bool stopped(const Health &health) const {
    {
      std::lock_guard lock(stream->mutex);
      if (stream->ended)
        return true;
    }
    // A resized window pauses the stream until both sides agree on the new size. After an image,
    // anything less means that PipeWire dropped it.
    return health.failed || (health.valid && health.state < paused);
  }
  void end() {
    connection->run([this] { connection->end(stream); });
  }
};

class PlasmaProvider final : public DirectProvider {
public:
  explicit PlasmaProvider(std::shared_ptr<Connection> connection) : connection(std::move(connection)) {}
  const char *name() const override { return "Plasma"; }
  bool capturesWindows() const override { return connection->listsWindows(); }
  std::vector<DirectScreen> screens() override {
    std::vector<DirectScreen> result;
    connection->run([&] {
      if (connection->lost)
        return;
      for (const auto &[global, output] : connection->outputs) {
        if (!output.width || !output.height)
          continue;
        DirectScreen screen;
        screen.id = output.id(global);
        // A virtual screen's make and model can both be blank.
        screen.name = output.description.find_first_not_of(' ') == std::string::npos ? screen.id : output.description;
        screen.x = output.logical ? output.logicalX : output.x;
        screen.y = output.logical ? output.logicalY : output.y;
        screen.width = output.pixelWidth();
        screen.height = output.pixelHeight();
        result.push_back(std::move(screen));
      }
    });
    std::sort(result.begin(), result.end(), [](const DirectScreen &left, const DirectScreen &right) {
      return std::tie(left.x, left.y, left.id) < std::tie(right.x, right.y, right.id);
    });
    return result;
  }
  std::vector<DirectWindow> windows() override {
    std::vector<DirectWindow> result;
    connection->run([&] {
      if (connection->lost)
        return;
      for (const auto &window : connection->windows) {
        if (!listed(*window))
          continue;
        DirectWindow entry;
        entry.handle = window->handle;
        entry.title = window->title;
        entry.appId = window->appId;
        entry.pid = window->pid;
        const double scale = scaleOf(*window);
        entry.width = int(window->width * scale + 0.5);
        entry.height = int(window->height * scale + 0.5);
        entry.foreground = window->state & ORG_KDE_PLASMA_WINDOW_MANAGEMENT_STATE_ACTIVE;
        entry.fullscreen = window->state & ORG_KDE_PLASMA_WINDOW_MANAGEMENT_STATE_FULLSCREEN;
        result.push_back(std::move(entry));
      }
    });
    return result;
  }
  bool windowAvailable(uint64_t handle, uint32_t pid) override {
    bool available = false;
    connection->run([&] {
      const auto *window = connection->lost ? nullptr : find(handle);
      available = window && (!pid || window->pid == pid);
    });
    return available;
  }
  std::shared_ptr<DirectCapture> openScreen(const std::string &id, int fps) override {
    std::shared_ptr<Stream> stream;
    connection->run([&] {
      for (const auto &[global, output] : connection->outputs)
        if (!connection->lost && output.id(global) == id) {
          stream = connection->stream(
              [&](auto *screencast) {
                return zkde_screencast_unstable_v1_stream_output(screencast, output.output, cursor);
              },
              {});
          return;
        }
    });
    if (!stream)
      throw std::runtime_error("The screen is no longer connected");
    return open(stream, fps);
  }
  std::shared_ptr<DirectCapture> openWindow(uint64_t handle, int fps) override {
    std::shared_ptr<Stream> stream;
    connection->run([&] {
      const auto *window = connection->lost ? nullptr : find(handle);
      if (window)
        stream = connection->stream(
            [&](auto *screencast) {
              return zkde_screencast_unstable_v1_stream_window(screencast, window->uuid.c_str(), cursor);
            },
            window->uuid);
    });
    if (!stream)
      throw std::runtime_error("The window closed");
    return open(stream, fps);
  }

private:
  static constexpr uint32_t cursor = ZKDE_SCREENCAST_UNSTABLE_V1_POINTER_EMBEDDED;
  std::shared_ptr<Connection> connection;

  static bool listed(const Window &window) {
    constexpr uint32_t hidden = ORG_KDE_PLASMA_WINDOW_MANAGEMENT_STATE_SKIPTASKBAR |
                                ORG_KDE_PLASMA_WINDOW_MANAGEMENT_STATE_EXCLUDE_FROM_CAPTURE;
    return window.ready && !window.title.empty() && window.pid && window.pid != uint32_t(getpid()) &&
           !(window.state & hidden) && !desktopWindow(window.appId);
  }
  const Window *find(uint64_t handle) const {
    for (const auto &window : connection->windows)
      if (window->handle == handle)
        return window.get();
    return nullptr;
  }
  /** Pixels per logical unit on the screen that shows most of the window. */
  double scaleOf(const Window &window) const {
    double scale = 1;
    long long most = 0;
    for (const auto &[global, output] : connection->outputs) {
      const long long width = std::min(window.x + window.width, output.logicalX + output.logicalWidth) -
                              std::max(window.x, output.logicalX);
      const long long height = std::min(window.y + window.height, output.logicalY + output.logicalHeight) -
                               std::max(window.y, output.logicalY);
      if (width <= 0 || height <= 0 || width * height <= most)
        continue;
      most = width * height;
      scale = double(output.pixelWidth()) / output.logicalWidth;
    }
    return scale;
  }
  std::shared_ptr<DirectCapture> open(const std::shared_ptr<Stream> &stream, int fps) {
    std::string error;
    {
      std::unique_lock lock(stream->mutex);
      stream->changed.wait_for(lock, streamTimeout, [&] { return stream->created || stream->ended; });
      if (!stream->created || stream->ended)
        error = !stream->error.empty() ? stream->error : stream->ended ? "it closed the stream" : "it didn't answer";
    }
    if (error.empty())
      return std::make_shared<PlasmaCapture>(connection, stream, fps);
    blog(LOG_WARNING, "[acroclip] KWin couldn't start a capture: %s", error.c_str());
    connection->run([&] { connection->end(stream); });
    throw std::runtime_error("KWin couldn't start the capture");
  }
};

bool plasmaSession() {
  const char *value = std::getenv("XDG_CURRENT_DESKTOP");
  const std::string desktops = std::string(":") + (value ? value : "") + ":";
  return desktops.find(":KDE:") != std::string::npos;
}
/** Whether the app just wrote the desktop entry, so KWin may not have read it yet. */
bool entryIsNew() {
  const char *data = std::getenv("XDG_DATA_HOME");
  const char *home = std::getenv("HOME");
  std::string directory = data && *data == '/' ? data : home ? std::string(home) + "/.local/share" : "";
  struct stat entry{};
  if (directory.empty() || stat((directory + "/applications/" + entryName).c_str(), &entry) != 0)
    return false;
  const auto written = std::chrono::system_clock::from_time_t(entry.st_mtime);
  const auto age = std::chrono::system_clock::now() - written;
  return age > -newEntry && age < newEntry;
}
} // namespace

std::unique_ptr<DirectProvider> connectPlasma() {
  const auto started = Clock::now();
  const bool retry = plasmaSession() && entryIsNew();
  for (int attempt = 1;; attempt++) {
    // KWin decides what a connection may see once, when it opens.
    auto connection = std::make_shared<Connection>();
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(Clock::now() - started);
    if (connection->ready()) {
      blog(LOG_INFO, "[acroclip] KWin offers direct capture, %s. Connection %d, after %lld ms",
           connection->listsWindows() ? "screens and windows" : "screens only", attempt,
           static_cast<long long>(elapsed.count()));
      return std::make_unique<PlasmaProvider>(std::move(connection));
    }
    if (!retry || !connection->reachable() || elapsed >= grantTimeout) {
      if (plasmaSession())
        blog(LOG_INFO, "[acroclip] KWin offers no direct capture, after %d connections in %lld ms", attempt,
             static_cast<long long>(elapsed.count()));
      return nullptr;
    }
    connection.reset();
    std::this_thread::sleep_for(grantRetry);
  }
}
} // namespace acroclip::wayland
