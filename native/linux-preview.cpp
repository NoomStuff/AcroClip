#include "linux-preview.hpp"
#include <obs.h>
#include <graphics/vec2.h>
#include <util/platform.h>
#include <util/threading.h>
#include <algorithm>
#include <atomic>
#include <cerrno>
#include <condition_variable>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <mutex>
#include <string>
#include <sys/socket.h>
#include <thread>
#include <unistd.h>
#include <vector>

namespace acroclip::preview {
namespace {
// Keep in step with src/main/preview-frames.ts.
constexpr uint32_t frameMagic = 0x56504341; // "ACPV"
constexpr uint32_t maximumWidth = 640, maximumHeight = 360;
// About 15 frames a second. The margin keeps every fourth 60 fps frame.
constexpr uint64_t frameIntervalNs = 1000000000ULL / 15 - 2000000ULL;

struct Channel {
  int fd = -1;
  std::atomic<bool> broken{false};
  std::mutex mutex;
  std::condition_variable ready;
  bool fresh = false;
  std::vector<uint8_t> pending, sending;
  uint32_t width = 0, height = 0;
};
// The writer thread outlives every Recorder and runs until the process exits,
// so the channel is never destroyed.
Channel &channel = *new Channel;

// Graphics thread state. Only the rendered callback and hide() (after removing
// the callback, inside the graphics context) touch it.
struct Renderer {
  gs_texrender_t *texrender = nullptr;
  gs_stagesurf_t *stage = nullptr;
  uint32_t width = 0, height = 0;
  bool staged = false;
  uint64_t stagedFrame = 0, frame = 0, lastStage = 0;
} renderer;
std::atomic<bool> shown{false};
// Set before the callback is added and cleared after it's gone.
obs_source_t *alone = nullptr;

void releaseRenderer() {
  gs_stagesurface_destroy(renderer.stage);
  gs_texrender_destroy(renderer.texrender);
  renderer = {};
}

bool sendAll(const uint8_t *data, size_t size) {
  while (size) {
    const ssize_t sent = send(channel.fd, data, size, MSG_NOSIGNAL);
    if (sent < 0 && errno == ENOTSOCK) {
      // The recorder blocks SIGPIPE on every thread, so a closed pipe returns EPIPE.
      const ssize_t written = write(channel.fd, data, size);
      if (written < 0 && errno == EINTR)
        continue;
      if (written <= 0)
        return false;
      data += written;
      size -= size_t(written);
      continue;
    }
    if (sent < 0 && errno == EINTR)
      continue;
    if (sent <= 0)
      return false;
    data += sent;
    size -= size_t(sent);
  }
  return true;
}

void writer() {
  os_set_thread_name("acroclip: preview");
  std::vector<uint8_t> header(16);
  for (;;) {
    uint32_t width, height;
    {
      std::unique_lock<std::mutex> lock(channel.mutex);
      channel.ready.wait(lock, [] { return channel.fresh; });
      channel.fresh = false;
      std::swap(channel.pending, channel.sending);
      width = channel.width;
      height = channel.height;
    }
    // The main texture is transparent where nothing draws. The preview is opaque.
    uint8_t *pixel = channel.sending.data();
    for (size_t i = 0, count = size_t(width) * height; i < count; i++, pixel += 4)
      pixel[3] = 255;
    const uint32_t fields[4] = {frameMagic, width, height, uint32_t(channel.sending.size())};
    std::memcpy(header.data(), fields, sizeof(fields));
    if (!sendAll(header.data(), header.size()) ||
        !sendAll(channel.sending.data(), channel.sending.size())) {
      // The app closed its end. Recording carries on without a preview.
      channel.broken = true;
      blog(LOG_WARNING, "Preview: the app stopped reading frames");
      return;
    }
  }
}

// Copies the frame staged two frames ago. Mapping any sooner would wait for the GPU.
void collect() {
  uint8_t *data = nullptr;
  uint32_t linesize = 0;
  if (!gs_stagesurface_map(renderer.stage, &data, &linesize))
    return;
  // Never waits: a frame that finds the writer swapping buffers is dropped.
  std::unique_lock<std::mutex> lock(channel.mutex, std::try_to_lock);
  if (lock.owns_lock()) {
    const size_t row = size_t(renderer.width) * 4;
    channel.pending.resize(row * renderer.height);
    for (uint32_t y = 0; y < renderer.height; y++)
      std::memcpy(channel.pending.data() + row * y, data + size_t(linesize) * y, row);
    channel.width = renderer.width;
    channel.height = renderer.height;
    channel.fresh = true;
  }
  gs_stagesurface_unmap(renderer.stage);
  if (lock.owns_lock()) {
    lock.unlock();
    channel.ready.notify_one();
  }
}

void drawCanvas(gs_texture_t *source, uint32_t width, uint32_t height, double scale) {
  const uint32_t baseWidth = gs_texture_get_width(source), baseHeight = gs_texture_get_height(source);
  // The same area downscale and sRGB handling libOBS uses for a scaled output.
  gs_effect_t *effect = obs_get_base_effect(scale < 1.0 ? OBS_EFFECT_AREA : OBS_EFFECT_DEFAULT);
  if (gs_eparam_t *base = gs_effect_get_param_by_name(effect, "base_dimension")) {
    vec2 value;
    vec2_set(&value, float(baseWidth), float(baseHeight));
    gs_effect_set_vec2(base, &value);
  }
  if (gs_eparam_t *inverse = gs_effect_get_param_by_name(effect, "base_dimension_i")) {
    vec2 value;
    vec2_set(&value, 1.f / float(baseWidth), 1.f / float(baseHeight));
    gs_effect_set_vec2(inverse, &value);
  }
  gs_ortho(0.f, float(width), 0.f, float(height), -100.f, 100.f);
  gs_effect_set_texture_srgb(gs_effect_get_param_by_name(effect, "image"), source);
  const bool previousSrgb = gs_framebuffer_srgb_enabled();
  gs_enable_framebuffer_srgb(true);
  gs_enable_blending(false);
  while (gs_effect_loop(effect, "Draw"))
    gs_draw_sprite(source, 0, width, height);
  gs_enable_blending(true);
  gs_enable_framebuffer_srgb(previousSrgb);
}

// Draws the main texture, which libOBS has just rendered for the encoder, into
// a small texture and stages it for readback. It runs on every frame but works
// on about 15 a second; the encoder's frames are untouched.
void rendered(void *) {
  renderer.frame++;
  if (renderer.staged && renderer.frame - renderer.stagedFrame >= 2) {
    collect();
    renderer.staged = false;
  }
  const uint64_t now = os_gettime_ns();
  if (renderer.staged || channel.broken || (renderer.lastStage && now - renderer.lastStage < frameIntervalNs))
    return;
  gs_texture_t *source = alone ? nullptr : obs_get_main_texture();
  if (!source && !alone)
    return;
  const uint32_t baseWidth = alone ? obs_source_get_width(alone) : gs_texture_get_width(source);
  const uint32_t baseHeight = alone ? obs_source_get_height(alone) : gs_texture_get_height(source);
  if (baseWidth < 16 || baseHeight < 16)
    return;
  const double scale = std::min({1.0, double(maximumWidth) / baseWidth, double(maximumHeight) / baseHeight});
  const uint32_t width = std::max<uint32_t>(16, uint32_t(baseWidth * scale) & ~3U);
  const uint32_t height = std::max<uint32_t>(16, uint32_t(baseHeight * scale) & ~1U);
  if (width != renderer.width || height != renderer.height) {
    gs_stagesurface_destroy(renderer.stage);
    gs_texrender_destroy(renderer.texrender);
    renderer.texrender = gs_texrender_create(GS_RGBA, GS_ZS_NONE);
    renderer.stage = gs_stagesurface_create(width, height, GS_RGBA);
    renderer.width = width;
    renderer.height = height;
    if (!renderer.texrender || !renderer.stage) {
      blog(LOG_WARNING, "Preview: the preview textures could not be created");
      channel.broken = true;
      return;
    }
    blog(LOG_INFO, "Preview: showing %ux%u at %ux%u", baseWidth, baseHeight, width, height);
  }
  gs_texrender_reset(renderer.texrender);
  if (!gs_texrender_begin(renderer.texrender, width, height))
    return;
  if (alone) {
    vec4 black;
    vec4_set(&black, 0.f, 0.f, 0.f, 1.f);
    gs_clear(GS_CLEAR_COLOR, &black, 0.f, 0);
    gs_ortho(0.f, float(baseWidth), 0.f, float(baseHeight), -100.f, 100.f);
    const bool previousLinear = gs_set_linear_srgb(false);
    gs_blend_state_push();
    gs_blend_function(GS_BLEND_ONE, GS_BLEND_ZERO);
    obs_source_video_render(alone);
    gs_blend_state_pop();
    gs_set_linear_srgb(previousLinear);
  } else
    drawCanvas(source, width, height, scale);
  gs_texrender_end(renderer.texrender);
  gs_stage_texture(renderer.stage, gs_texrender_get_texture(renderer.texrender));
  renderer.staged = true;
  renderer.stagedFrame = renderer.frame;
  renderer.lastStage = now;
}
} // namespace

bool initialize() {
  const char *value = std::getenv("ACROCLIP_PREVIEW_FD");
  if (!value || !*value)
    return false;
  char *end = nullptr;
  const long fd = std::strtol(value, &end, 10);
  if (*end || fd < 3 || fd > 1024 || fcntl(int(fd), F_GETFD) < 0)
    return false;
  // obs-ffmpeg-mux and other helpers must not hold the app's end open.
  fcntl(int(fd), F_SETFD, fcntl(int(fd), F_GETFD) | FD_CLOEXEC);
  // The writer thread blocks on its own. Frames wait in one slot meanwhile.
  fcntl(int(fd), F_SETFL, fcntl(int(fd), F_GETFL) & ~O_NONBLOCK);
  channel.fd = int(fd);
  std::thread(writer).detach();
  return true;
}

void hide() {
  if (!shown.exchange(false))
    return;
  // Removal takes the lock libOBS holds around the callback, so it is not running after this.
  obs_remove_main_rendered_callback(rendered, nullptr);
  obs_enter_graphics();
  releaseRenderer();
  obs_leave_graphics();
  if (alone) {
    obs_source_dec_showing(alone);
    obs_source_release(alone);
  }
  alone = nullptr;
}

void show(obs_source_t *source) {
  if (channel.fd < 0 || channel.broken || shown.exchange(true))
    return;
  alone = source ? obs_source_get_ref(source) : nullptr;
  if (alone)
    obs_source_inc_showing(alone);
  obs_add_main_rendered_callback(rendered, nullptr);
}
} // namespace acroclip::preview
