// SPDX-License-Identifier: GPL-2.0-or-later
#include "linux-device-audio.hpp"
#include "linux-app-audio.hpp"
#include "linux-pulse.hpp"
#include <util/platform.h>
#include <atomic>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <time.h>
#include <vector>

namespace {
uint64_t elapsedMs() {
  timespec value{};
  if (clock_gettime(CLOCK_BOOTTIME, &value) != 0)
    throw std::runtime_error("Audio delivery timing is unavailable");
  return uint64_t(value.tv_sec) * 1000 + uint64_t(value.tv_nsec) / 1000000;
}
using acroclip::pulse::Connection;
struct Device {
  std::string name;
  uint32_t index = PA_INVALID_INDEX;
  bool suspended = false;
};
Device resolve(Connection &connection, bool input, const std::string &configured) {
  std::string name = configured;
  if (name == "default") {
    struct Request { std::string name; bool input; } request{{}, input};
    if (!connection.operation(pa_context_get_server_info(connection.context,
        [](pa_context *, const pa_server_info *info, void *value) {
          auto &request = *static_cast<Request *>(value);
          if (info) { const char *name = request.input ? info->default_source_name : info->default_sink_name;
            if (name) request.name = name; }
        }, &request)) || request.name.empty())
      throw std::runtime_error("The default audio device is unavailable");
    name = request.name;
    if (!input) {
      std::string monitor;
      if (!connection.operation(pa_context_get_sink_info_by_name(connection.context, name.c_str(),
          [](pa_context *, const pa_sink_info *info, int end, void *value) {
            if (!end && info && info->monitor_source_name)
              *static_cast<std::string *>(value) = info->monitor_source_name;
          }, &monitor)) || monitor.empty())
        throw std::runtime_error("The default audio output is unavailable");
      name = monitor;
    }
  }
  struct Request { Device device; bool input; } request{{}, input};
  if (!connection.operation(pa_context_get_source_info_by_name(connection.context, name.c_str(),
      [](pa_context *, const pa_source_info *info, int end, void *value) {
        auto &request = *static_cast<Request *>(value);
        if (!end && info && info->name && request.input == (info->monitor_of_sink == PA_INVALID_INDEX))
          request.device = {info->name, info->index, info->state == PA_SOURCE_SUSPENDED};
      }, &request)) || request.device.name.empty())
    throw std::runtime_error("The selected audio device is unavailable");
  return request.device;
}
struct Capture {
  obs_source_t *source;
  const bool input;
  const std::string configured;
  acroclip::pulse::Stop quit;
  std::atomic<uint64_t> frames{0}, lastFrame{0}, readySince{0};
  std::atomic<bool> ready{false};
  std::mutex mutex;
  std::string failure = "Audio capture is starting";
  std::thread thread;
  Capture(obs_data_t *settings, obs_source_t *value, bool kind)
      : source(value), input(kind), configured(obs_data_get_string(settings, "device_id")) {
    thread = std::thread([this] { run(); });
  }
  ~Capture() { quit.request(); thread.join(); }
  void fail(std::string message) {
    ready = false;
    std::lock_guard<std::mutex> lock(mutex);
    failure = std::move(message);
  }
  std::string error() {
    if (!ready.load()) { std::lock_guard<std::mutex> lock(mutex); return failure; }
    if (input) {
      const auto last = lastFrame.load(), since = readySince.load();
      if (elapsedMs() - (last ? last : since) >= 2000)
        return "Audio input stopped sending samples";
    }
    return {};
  }
  void run() {
    while (!quit) {
      try {
        Connection connection(quit, "AcroClip device audio");
        const auto device = resolve(connection, input, configured);
        pa_sample_spec spec{PA_SAMPLE_FLOAT32LE, 48000, 2};
        auto *stream = pa_stream_new(connection.context, obs_source_get_name(source), &spec, nullptr);
        if (!stream) throw std::runtime_error("Audio capture could not create a stream");
        struct Release { pa_stream *stream; ~Release() { pa_stream_disconnect(stream); pa_stream_unref(stream); } } release{stream};
        pa_buffer_attr attributes{UINT32_MAX, UINT32_MAX, UINT32_MAX, UINT32_MAX, 48000 * 8 / 40};
        if (pa_stream_connect_record(stream, device.name.c_str(), &attributes,
            pa_stream_flags_t(PA_STREAM_ADJUST_LATENCY | PA_STREAM_DONT_MOVE | PA_STREAM_AUTO_TIMING_UPDATE | PA_STREAM_INTERPOLATE_TIMING)) < 0)
          throw std::runtime_error("Audio capture could not connect to the selected device");
        const auto deadline = elapsedMs() + 2000;
        while (!quit && pa_stream_get_state(stream) != PA_STREAM_READY) {
          if (!PA_STREAM_IS_GOOD(pa_stream_get_state(stream)) || elapsedMs() >= deadline)
            throw std::runtime_error("Audio capture did not start");
          connection.wait();
        }
        connection.subscribe(pa_subscription_mask_t(PA_SUBSCRIPTION_MASK_SOURCE | PA_SUBSCRIPTION_MASK_SINK | PA_SUBSCRIPTION_MASK_SERVER));
        // Connecting can wake an idle input, so verify identity and state after connecting.
        const auto started = resolve(connection, input, configured);
        if (started.name != device.name || started.index != device.index)
          throw std::runtime_error("The selected audio device changed");
        if (input && started.suspended)
          throw std::runtime_error("Audio input is suspended");
        lastFrame = 0; readySince = elapsedMs(); ready = true;
        connection.changed = false;
        auto checked = elapsedMs();
        uint64_t nextTimestamp = 0;
        while (!quit) {
          connection.wait();
          if (pa_context_get_state(connection.context) != PA_CONTEXT_READY)
            throw std::runtime_error("Audio server disconnected");
          if (pa_stream_get_state(stream) != PA_STREAM_READY)
            throw std::runtime_error("Audio capture disconnected");
          if (pa_stream_is_corked(stream))
            throw std::runtime_error("Audio capture has paused");
          // A suspended loopback source while its sink is idle is ordinary silence, not a failure.
          if (elapsedMs() - checked >= (connection.changed ? 250 : 1000)) {
            connection.changed = false;
            const auto actual = resolve(connection, input, configured);
            if (actual.name != device.name || actual.index != device.index)
              throw std::runtime_error("The selected audio device changed");
            if (input && actual.suspended)
              throw std::runtime_error("Audio input is suspended");
            checked = elapsedMs();
          }
          while (!quit && pa_stream_readable_size(stream) > 0) {
            const void *data = nullptr; size_t bytes = 0;
            if (pa_stream_peek(stream, &data, &bytes) < 0)
              throw std::runtime_error("Audio capture could not read samples");
            if (!bytes) break;
            std::vector<float> silent;
            if (!data) { silent.resize(bytes / sizeof(float), 0); data = silent.data(); }
            obs_source_audio audio{};
            audio.data[0] = static_cast<const uint8_t *>(data);
            audio.frames = uint32_t(bytes / 8);
            audio.speakers = SPEAKERS_STEREO; audio.samples_per_sec = 48000; audio.format = AUDIO_FORMAT_FLOAT;
            const auto duration = uint64_t(audio.frames) * 1000000000 / 48000;
            const auto now = os_gettime_ns();
            const auto queued = pa_stream_readable_size(stream);
            if (queued == size_t(-1))
              throw std::runtime_error("Audio capture could not inspect queued samples");
        // Monitor latency can be negative when the monitor runs ahead of playback.
            pa_usec_t latency = 0; int negative = 0;
            uint64_t arrival = now - uint64_t(queued / 8) * 1000000000 / 48000;
            if (pa_stream_get_latency(stream, &latency, &negative) == 0 && latency < 10000000)
              arrival = negative ? now + latency * 1000 : now - std::min(now, latency * 1000);
            if (!nextTimestamp || std::abs(int64_t(arrival) - int64_t(nextTimestamp)) > 200000000)
              nextTimestamp = arrival;
            audio.timestamp = nextTimestamp;
            nextTimestamp += duration;
            if (audio.frames) {
              lastFrame = elapsedMs(); frames.fetch_add(audio.frames);
              obs_source_output_audio(source, &audio);
            }
            if (pa_stream_drop(stream) < 0) throw std::runtime_error("Audio capture could not release samples");
          }
        }
      } catch (const std::exception &error) { fail(error.what()); }
      for (int wait = 0; !quit && wait < 20; wait++)
        std::this_thread::sleep_for(std::chrono::milliseconds(25));
    }
    fail("Audio capture stopped");
  }
};
obs_properties_t *properties(bool input) {
  auto *result = obs_properties_create();
  auto *list = obs_properties_add_list(result, "device_id", "Device", OBS_COMBO_TYPE_LIST, OBS_COMBO_FORMAT_STRING);
  obs_property_list_add_string(list, "Default", "default");
  acroclip::pulse::Stop quit;
  try {
    Connection connection(quit, "AcroClip device audio");
    if (input) connection.operation(pa_context_get_source_info_list(connection.context,
        [](pa_context *, const pa_source_info *info, int end, void *value) {
          if (!end && info && info->monitor_of_sink == PA_INVALID_INDEX)
            obs_property_list_add_string(static_cast<obs_property_t *>(value), info->description, info->name);
        }, list));
    else connection.operation(pa_context_get_sink_info_list(connection.context,
        [](pa_context *, const pa_sink_info *info, int end, void *value) {
          if (!end && info && info->monitor_source_name)
            obs_property_list_add_string(static_cast<obs_property_t *>(value), info->description, info->monitor_source_name);
        }, list));
  } catch (...) {}
  return result;
}
void *create(obs_data_t *settings, obs_source_t *source, bool input) {
  auto *capture = new Capture(settings, source, input);
  proc_handler_add(obs_source_get_proc_handler(source), "void get_capture_health(out bool ready, out string message, out int frames)",
      [](void *value, calldata_t *state) {
        auto *capture = static_cast<Capture *>(value);
        const auto error = capture->error();
        calldata_set_bool(state, "ready", error.empty());
        calldata_set_string(state, "message", error.c_str());
        calldata_set_int(state, "frames", int64_t(capture->frames.load()));
      }, capture);
  return capture;
}
}
const char *linuxInputAudioType() { return "acroclip_pulse_device_input"; }
const char *linuxOutputAudioType() { return "acroclip_pulse_device_output"; }
void registerLinuxDeviceAudio() {
  for (const bool input : {true, false}) {
    obs_source_info info{};
    info.id = input ? linuxInputAudioType() : linuxOutputAudioType();
    info.type = OBS_SOURCE_TYPE_INPUT; info.output_flags = OBS_SOURCE_AUDIO | OBS_SOURCE_DO_NOT_DUPLICATE;
    info.get_name = input ? [](void *) { return "Audio input"; } : [](void *) { return "Audio output"; };
    info.create = input ? [](obs_data_t *data, obs_source_t *source) { return create(data, source, true); }
                        : [](obs_data_t *data, obs_source_t *source) { return create(data, source, false); };
    info.destroy = [](void *value) { delete static_cast<Capture *>(value); };
    info.get_defaults = [](obs_data_t *data) { obs_data_set_default_string(data, "device_id", "default"); };
    info.get_properties = input ? [](void *) { return properties(true); } : [](void *) { return properties(false); };
    obs_register_source(&info);
  }
}
std::string linuxDeviceAudioError(obs_source_t *source) {
  if (!source) return {};
  const std::string kind = obs_source_get_id(source);
  if (kind == linuxDesktopAudioType()) return linuxDesktopAudioError(source);
  if (kind != linuxInputAudioType() && kind != linuxOutputAudioType()) return {};
  calldata_t state{}; calldata_init(&state);
  const bool queried = proc_handler_call(obs_source_get_proc_handler(source), "get_capture_health", &state);
  std::string message = queried ? calldata_string(&state, "message") : "Audio capture health is unavailable";
  calldata_free(&state);
  return message;
}
