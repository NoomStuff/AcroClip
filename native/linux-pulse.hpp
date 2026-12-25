// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <algorithm>
#include <atomic>
#include <chrono>
#include <mutex>
#include <pulse/pulseaudio.h>
#include <stdexcept>

namespace acroclip::pulse {
using Clock = std::chrono::steady_clock;

/** Ends a capture thread at once, even while it sleeps waiting for the audio server. */
class Stop {
public:
  operator bool() const { return stopped; }
  void request() {
    stopped = true;
    std::lock_guard<std::mutex> lock(mutex);
    if (loop)
      pa_mainloop_wakeup(loop);
  }
  void attach(pa_mainloop *value) {
    std::lock_guard<std::mutex> lock(mutex);
    loop = value;
  }

private:
  std::atomic<bool> stopped{false};
  std::mutex mutex;
  pa_mainloop *loop = nullptr;
};

struct Connection {
  pa_mainloop *loop = nullptr;
  pa_context *context = nullptr;
  Stop &stop;
  // Set when something subscribed to changed. True at first, so the first look is never skipped.
  bool changed = true;

  Connection(Stop &value, const char *name) : stop(value) {
    try {
      loop = pa_mainloop_new();
      context = loop ? pa_context_new(pa_mainloop_get_api(loop), name) : nullptr;
      if (!context || pa_context_connect(context, nullptr, PA_CONTEXT_NOAUTOSPAWN, nullptr) < 0)
        throw std::runtime_error("The audio server is unavailable");
      stop.attach(loop);
      const auto deadline = Clock::now() + std::chrono::seconds(2);
      while (!stop && pa_context_get_state(context) != PA_CONTEXT_READY) {
        if (!good() || Clock::now() >= deadline)
          throw std::runtime_error("The audio server is unavailable");
        wait();
      }
    } catch (...) {
      release();
      throw;
    }
  }
  ~Connection() { release(); }
  Connection(const Connection &) = delete;
  Connection &operator=(const Connection &) = delete;

  bool good() const { return PA_CONTEXT_IS_GOOD(pa_context_get_state(context)); }
  /** Sleeps until the server sends something, a stop is requested or the time is up, then handles what arrived. */
  void wait(Clock::duration limit = std::chrono::milliseconds(100)) {
    const auto microseconds = std::chrono::duration_cast<std::chrono::microseconds>(limit).count();
    if (pa_mainloop_prepare(loop, int(std::clamp<long long>(microseconds, 0, 1000000))) < 0 || pa_mainloop_poll(loop) < 0 ||
        pa_mainloop_dispatch(loop) < 0)
      throw std::runtime_error("The audio event loop failed");
  }
  bool operation(pa_operation *value) {
    if (!value)
      return false;
    const auto deadline = Clock::now() + std::chrono::seconds(2);
    while (!stop && good() && pa_operation_get_state(value) == PA_OPERATION_RUNNING && Clock::now() < deadline)
      wait();
    const bool done = pa_operation_get_state(value) == PA_OPERATION_DONE;
    if (!done)
      pa_operation_cancel(value);
    pa_operation_unref(value);
    return done;
  }
  void subscribe(pa_subscription_mask_t mask) {
    pa_context_set_subscribe_callback(
        context, [](pa_context *, pa_subscription_event_type_t, uint32_t, void *data) { static_cast<Connection *>(data)->changed = true; }, this);
    operation(pa_context_subscribe(context, mask, nullptr, nullptr));
  }

private:
  void release() {
    stop.attach(nullptr);
    if (context) {
      pa_context_disconnect(context);
      pa_context_unref(context);
    }
    if (loop)
      pa_mainloop_free(loop);
    context = nullptr;
    loop = nullptr;
  }
};
}
