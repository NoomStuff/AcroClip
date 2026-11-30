// SPDX-License-Identifier: GPL-2.0-or-later
// Captures screens and windows with ext-image-copy-capture-v1. The desktop
// copies each new frame into a buffer AcroClip allocated. With a DMA-BUF the
// frame never leaves the GPU, and shared memory covers everything else.
#include "compositor-windows.hpp"
#include "direct.hpp"
#include "ext-foreign-toplevel-list-v1-client-protocol.h"
#include "ext-image-capture-source-v1-client-protocol.h"
#include "ext-image-copy-capture-v1-client-protocol.h"
#include "linux-dmabuf-v1-client-protocol.h"
#include "xdg-output-unstable-v1-client-protocol.h"
#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <dirent.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <functional>
#include <future>
#include <graphics/matrix4.h>
#include <map>
#include <mutex>
#include <poll.h>
#include <stdexcept>
#include <sys/eventfd.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <thread>
#include <unistd.h>
#include <util/platform.h>
#include <util/threading.h>
#include <utility>
#include <wayland-client.h>

namespace acroclip::wayland {
namespace {
constexpr uint32_t fourcc(char a, char b, char c, char d) { return uint32_t(a) | uint32_t(b) << 8 | uint32_t(c) << 16 | uint32_t(d) << 24; }
constexpr uint64_t invalidModifier = 0x00ffffffffffffffULL;
struct Format {
  uint32_t drm;
  gs_color_format color;
};
// In order of preference. Alpha is never drawn, so X and A formats look the same.
constexpr std::array<Format, 6> formats{{{fourcc('X', 'R', '2', '4'), GS_BGRX},
                                         {fourcc('A', 'R', '2', '4'), GS_BGRA},
                                         {fourcc('X', 'B', '2', '4'), GS_RGBA},
                                         {fourcc('A', 'B', '2', '4'), GS_RGBA},
                                         {fourcc('X', 'B', '3', '0'), GS_R10G10B10A2},
                                         {fourcc('A', 'B', '3', '0'), GS_R10G10B10A2}}};
// wl_shm names its two required formats itself and uses DRM codes for the rest.
uint32_t shmToDrm(uint32_t format) { return format == WL_SHM_FORMAT_ARGB8888 ? fourcc('A', 'R', '2', '4') : format == WL_SHM_FORMAT_XRGB8888 ? fourcc('X', 'R', '2', '4') : format; }
uint32_t drmToShm(uint32_t format) { return format == fourcc('A', 'R', '2', '4') ? uint32_t(WL_SHM_FORMAT_ARGB8888) : format == fourcc('X', 'R', '2', '4') ? uint32_t(WL_SHM_FORMAT_XRGB8888) : format; }

// libgbm belongs to the graphics driver, so it's only loaded where a driver has it.
struct Gbm {
  using Device = void;
  using Buffer = void;
  Device *(*createDevice)(int) = nullptr;
  void (*destroyDevice)(Device *) = nullptr;
  Buffer *(*createBuffer)(Device *, uint32_t, uint32_t, uint32_t, uint32_t) = nullptr;
  Buffer *(*createWithModifiers)(Device *, uint32_t, uint32_t, uint32_t, const uint64_t *, unsigned) = nullptr;
  void (*destroyBuffer)(Buffer *) = nullptr;
  int (*planeCount)(Buffer *) = nullptr;
  int (*planeFd)(Buffer *, int) = nullptr;
  uint32_t (*planeStride)(Buffer *, int) = nullptr;
  uint32_t (*planeOffset)(Buffer *, int) = nullptr;
  uint64_t (*modifier)(Buffer *) = nullptr;
  static const Gbm *load() {
    static const Gbm *loaded = []() -> const Gbm * {
      void *library = dlopen("libgbm.so.1", RTLD_NOW | RTLD_LOCAL);
      if (!library)
        return nullptr;
      auto *gbm = new Gbm;
      auto find = [&](auto &target, const char *name) {
        target = reinterpret_cast<std::remove_reference_t<decltype(target)>>(dlsym(library, name));
        return target != nullptr;
      };
      const bool complete = find(gbm->createDevice, "gbm_create_device") && find(gbm->destroyDevice, "gbm_device_destroy") &&
                            find(gbm->createBuffer, "gbm_bo_create") && find(gbm->createWithModifiers, "gbm_bo_create_with_modifiers") &&
                            find(gbm->destroyBuffer, "gbm_bo_destroy") && find(gbm->planeCount, "gbm_bo_get_plane_count") &&
                            find(gbm->planeFd, "gbm_bo_get_fd_for_plane") && find(gbm->planeStride, "gbm_bo_get_stride_for_plane") &&
                            find(gbm->planeOffset, "gbm_bo_get_offset") && find(gbm->modifier, "gbm_bo_get_modifier");
      return complete ? gbm : nullptr;
    }();
    return loaded;
  }
};
/** The render node of the GPU the desktop named, which may name its display node. */
int openRenderNode(dev_t device) {
  const std::string directory = "/sys/dev/char/" + std::to_string(major(device)) + ":" + std::to_string(minor(device)) + "/device/drm";
  int result = -1;
  if (auto *list = opendir(directory.c_str())) {
    while (const auto *entry = readdir(list))
      if (std::strncmp(entry->d_name, "renderD", 7) == 0) {
        result = open((std::string("/dev/dri/") + entry->d_name).c_str(), O_RDWR | O_CLOEXEC);
        if (result >= 0)
          break;
      }
    closedir(list);
  }
  return result;
}

struct Output {
  wl_output *output = nullptr;
  zxdg_output_v1 *xdg = nullptr;
  std::string name, make, model;
  int x = 0, y = 0, width = 0, height = 0, transform = 0;
};
struct Toplevel {
  ext_foreign_toplevel_handle_v1 *handle = nullptr;
  std::string identifier, title, appId;
  uint64_t id = 0;
  std::atomic<uint32_t> pid{0};
};
class Session;

/** The connection to the desktop. Its thread makes every request after start. */
class Connection : public std::enable_shared_from_this<Connection> {
public:
  ~Connection() { close(); }
  bool open();
  void close();
  /** Runs on the connection's thread, without waiting for it. */
  void post(std::function<void()> task) {
    {
      std::lock_guard<std::mutex> lock(taskMutex);
      tasks.push_back(std::move(task));
    }
    const uint64_t one = 1;
    [[maybe_unused]] const auto written = write(wake, &one, sizeof(one));
  }
  std::vector<DirectScreen> screens() {
    std::lock_guard<std::mutex> lock(mutex);
    std::vector<DirectScreen> result;
    for (const auto &[id, output] : outputs) {
      if (output->name.empty() || output->width <= 0)
        continue;
      const bool sideways = output->transform & 1;
      DirectScreen screen;
      screen.id = output->name;
      screen.name = output->make.empty() || output->model.empty() ? output->model : output->make + " " + output->model;
      screen.x = output->x;
      screen.y = output->y;
      screen.width = sideways ? output->height : output->width;
      screen.height = sideways ? output->width : output->height;
      result.push_back(std::move(screen));
    }
    std::sort(result.begin(), result.end(), [](const auto &a, const auto &b) { return std::tie(a.x, a.y, a.id) < std::tie(b.x, b.y, b.id); });
    return result;
  }
  std::vector<DirectWindow> windows() {
    const auto details = compositorWindows();
    std::lock_guard<std::mutex> lock(mutex);
    std::vector<DirectWindow> result;
    for (const auto &toplevel : toplevels) {
      const auto found = details.find(toplevel->identifier);
      if (found == details.end() || !found->second.pid || toplevel->title.empty())
        continue;
      toplevel->pid = found->second.pid;
      DirectWindow window;
      window.handle = toplevel->id;
      window.title = toplevel->title;
      window.appId = toplevel->appId;
      window.pid = found->second.pid;
      window.foreground = found->second.foreground;
      window.fullscreen = found->second.fullscreen;
      result.push_back(std::move(window));
    }
    return result;
  }
  bool windowAvailable(uint64_t handle, uint32_t pid) {
    std::lock_guard<std::mutex> lock(mutex);
    for (const auto &toplevel : toplevels)
      if (toplevel->id == handle)
        return !pid || !toplevel->pid || toplevel->pid == pid;
    return false;
  }
  std::shared_ptr<Session> openSession(const std::string &screen, uint64_t window, int fps);

  // Guards outputs and toplevels, which the connection's thread updates.
  std::mutex mutex;
  std::map<uint32_t, std::shared_ptr<Output>> outputs;
  std::vector<std::shared_ptr<Toplevel>> toplevels;
  wl_display *display = nullptr;
  wl_registry *registry = nullptr;
  wl_shm *shm = nullptr;
  zwp_linux_dmabuf_v1 *dmabuf = nullptr;
  zxdg_output_manager_v1 *xdgOutputs = nullptr;
  ext_foreign_toplevel_list_v1 *list = nullptr;
  ext_output_image_capture_source_manager_v1 *outputSources = nullptr;
  ext_foreign_toplevel_image_capture_source_manager_v1 *toplevelSources = nullptr;
  ext_image_copy_capture_manager_v1 *copies = nullptr;
  std::atomic<bool> lost{false};
  bool capturesWindows() const { return toplevelSources && list && compositorWindowsAvailable(); }
  void describeOutput(const std::shared_ptr<Output> &output);

private:
  void run();
  void disconnected();
  std::mutex taskMutex;
  std::deque<std::function<void()>> tasks;
  std::vector<std::weak_ptr<Session>> sessions;
  std::atomic<bool> quit{false};
  std::thread thread;
  int wake = -1;
};

struct Buffer {
  wl_buffer *buffer = nullptr;
  gs_texture_t *texture = nullptr;
  Gbm::Buffer *memory = nullptr;
  void *pixels = nullptr;
  size_t size = 0;
};
/** One capture. The connection's thread drives it and libOBS's graphics thread draws it. */
class Session : public std::enable_shared_from_this<Session> {
public:
  Session(std::shared_ptr<Connection> owner, std::shared_ptr<Output> outputTarget, std::shared_ptr<Toplevel> windowTarget, int fps)
      : connection(std::move(owner)), output(std::move(outputTarget)), toplevel(std::move(windowTarget)),
        pause(uint64_t(700000000ULL / uint64_t(std::clamp(fps, 1, 240)))) {}
  ~Session() {
    obs_enter_graphics();
    for (auto &buffer : buffers)
      gs_texture_destroy(buffer.texture);
    for (auto *texture : retired)
      gs_texture_destroy(texture);
    gs_texture_destroy(upload);
    obs_leave_graphics();
  }
  // Connection thread.
  void start();
  void stop();
  /** When the next frame may be asked for, 0 when nothing is waiting. */
  uint64_t due() const { return wantsFrame ? nextFrame : 0; }
  void capture();
  // Graphics thread.
  void render(gs_effect_t *effect);
  void freeRetired();
  uint32_t width() const { return (transform.load() & 1) ? frameHeight.load() : frameWidth.load(); }
  uint32_t height() const { return (transform.load() & 1) ? frameWidth.load() : frameHeight.load(); }
  // Any thread.
  std::atomic<bool> ended{false}, failed{false}, valid{false};
  bool window() const { return toplevel != nullptr; }
  const std::shared_ptr<Connection> connection;
  std::atomic<bool> closing{false};

private:
  static constexpr int bufferCount = 4;
  void configure();
  bool allocateDmabuf();
  bool allocateShm();
  bool importDmabuf(const Format &format, const std::vector<uint64_t> &modifiers);
  void releaseBuffers();
  void releaseFrame();
  void ready();
  void refused(uint32_t reason);
  const std::shared_ptr<Output> output;
  const std::shared_ptr<Toplevel> toplevel;
  ext_image_capture_source_v1 *captureSource = nullptr;
  ext_image_copy_capture_session_v1 *session = nullptr;
  ext_image_copy_capture_frame_v1 *frame = nullptr;
  // What the desktop asks of buffers. `pending` collects until its done event.
  struct Constraints {
    uint32_t width = 0, height = 0;
    std::vector<uint32_t> shm;
    std::vector<std::pair<uint32_t, std::vector<uint64_t>>> dmabuf;
    dev_t device = 0;
    bool hasDevice = false;
  } constraints, pending;
  bool fresh = true;
  bool dmabufFailed = false;
  int gpu = -1;
  Gbm::Device *gbm = nullptr;
  uint32_t bufferWidth = 0, bufferHeight = 0, bufferStride = 0;
  Format bufferFormat{};
  int inFlight = -1, previous = -1, failures = 0;
  uint32_t frameTransform = 0;
  bool wantsFrame = false;
  uint64_t nextFrame = 0;
  const uint64_t pause;
  // Guards what both threads touch.
  std::mutex mutex;
  std::array<Buffer, bufferCount> buffers;
  int current = -1;
  bool uploadPending = false;
  std::vector<gs_texture_t *> retired;
  gs_texture_t *upload = nullptr;
  uint32_t uploadWidth = 0, uploadHeight = 0;
  gs_color_format uploadFormat = GS_UNKNOWN;
  std::atomic<uint32_t> frameWidth{0}, frameHeight{0}, transform{0};
};

void Session::start() {
  if (closing)
    return;
  captureSource = toplevel ? ext_foreign_toplevel_image_capture_source_manager_v1_create_source(connection->toplevelSources, toplevel->handle)
                           : ext_output_image_capture_source_manager_v1_create_source(connection->outputSources, output->output);
  session = ext_image_copy_capture_manager_v1_create_session(connection->copies, captureSource, EXT_IMAGE_COPY_CAPTURE_MANAGER_V1_OPTIONS_PAINT_CURSORS);
  static const ext_image_copy_capture_session_v1_listener listener = {
      // buffer_size
      [](void *data, ext_image_copy_capture_session_v1 *, uint32_t width, uint32_t height) {
        auto &self = *static_cast<Session *>(data);
        if (self.fresh) {
          self.pending = {};
          self.fresh = false;
        }
        self.pending.width = width;
        self.pending.height = height;
      },
      // shm_format
      [](void *data, ext_image_copy_capture_session_v1 *, uint32_t format) {
        auto &self = *static_cast<Session *>(data);
        if (self.fresh) {
          self.pending = {};
          self.fresh = false;
        }
        self.pending.shm.push_back(shmToDrm(format));
      },
      // dmabuf_device
      [](void *data, ext_image_copy_capture_session_v1 *, wl_array *device) {
        auto &self = *static_cast<Session *>(data);
        if (self.fresh) {
          self.pending = {};
          self.fresh = false;
        }
        if (device->size != sizeof(dev_t))
          return;
        std::memcpy(&self.pending.device, device->data, sizeof(dev_t));
        self.pending.hasDevice = true;
      },
      // dmabuf_format
      [](void *data, ext_image_copy_capture_session_v1 *, uint32_t format, wl_array *modifiers) {
        auto &self = *static_cast<Session *>(data);
        if (self.fresh) {
          self.pending = {};
          self.fresh = false;
        }
        std::vector<uint64_t> values(modifiers->size / sizeof(uint64_t));
        if (!values.empty())
          std::memcpy(values.data(), modifiers->data, values.size() * sizeof(uint64_t));
        self.pending.dmabuf.emplace_back(format, std::move(values));
      },
      // done
      [](void *data, ext_image_copy_capture_session_v1 *) {
        auto &self = *static_cast<Session *>(data);
        self.fresh = true;
        self.constraints = self.pending;
        self.configure();
      },
      // stopped
      [](void *data, ext_image_copy_capture_session_v1 *) {
        auto &self = *static_cast<Session *>(data);
        self.ended = true;
        self.wantsFrame = false;
      },
  };
  ext_image_copy_capture_session_v1_add_listener(session, &listener, this);
}
void Session::stop() {
  wantsFrame = false;
  releaseFrame();
  releaseBuffers();
  if (session)
    ext_image_copy_capture_session_v1_destroy(session);
  session = nullptr;
  if (captureSource)
    ext_image_capture_source_v1_destroy(captureSource);
  captureSource = nullptr;
  if (gbm)
    Gbm::load()->destroyDevice(gbm);
  gbm = nullptr;
  if (gpu >= 0)
    ::close(gpu);
  gpu = -1;
}
void Session::releaseFrame() {
  if (frame)
    ext_image_copy_capture_frame_v1_destroy(frame);
  frame = nullptr;
  inFlight = -1;
}
void Session::releaseBuffers() {
  // The graphics thread may be drawing one of these, so it frees the textures itself.
  std::lock_guard<std::mutex> lock(mutex);
  current = -1;
  uploadPending = false;
  for (auto &buffer : buffers) {
    if (buffer.texture)
      retired.push_back(buffer.texture);
    if (buffer.buffer)
      wl_buffer_destroy(buffer.buffer);
    if (buffer.memory)
      Gbm::load()->destroyBuffer(buffer.memory);
    if (buffer.pixels)
      munmap(buffer.pixels, buffer.size);
    buffer = {};
  }
  previous = -1;
}
void Session::configure() {
  if (!constraints.width || !constraints.height || constraints.width > 16384 || constraints.height > 16384)
    return;
  releaseFrame();
  releaseBuffers();
  bufferWidth = constraints.width;
  bufferHeight = constraints.height;
  if (!allocateDmabuf() && !allocateShm()) {
    blog(LOG_WARNING, "[acroclip] No capture buffer works with this desktop");
    failed = true;
    return;
  }
  failed = false;
  wantsFrame = true;
  nextFrame = 0;
  capture();
}
bool Session::allocateDmabuf() {
  const auto *library = Gbm::load();
  if (dmabufFailed || !library || !connection->dmabuf || !constraints.hasDevice || std::getenv("ACROCLIP_NATIVE_TEST_SHM"))
    return false;
  if (!gbm) {
    gpu = openRenderNode(constraints.device);
    gbm = gpu >= 0 ? library->createDevice(gpu) : nullptr;
    if (!gbm) {
      dmabufFailed = true;
      return false;
    }
  }
  for (const auto &format : formats) {
    const auto offered = std::find_if(constraints.dmabuf.begin(), constraints.dmabuf.end(), [&](const auto &item) { return item.first == format.drm; });
    if (offered == constraints.dmabuf.end())
      continue;
    // Only layouts that both the desktop can write and libOBS can read.
    std::vector<uint64_t> shared;
    obs_enter_graphics();
    uint64_t *readable = nullptr;
    size_t count = 0;
    if (gs_query_dmabuf_modifiers_for_format(format.drm, &readable, &count))
      for (size_t i = 0; i < count; i++)
        if (readable[i] != invalidModifier && std::find(offered->second.begin(), offered->second.end(), readable[i]) != offered->second.end())
          shared.push_back(readable[i]);
    bfree(readable);
    obs_leave_graphics();
    if (!shared.empty() && importDmabuf(format, shared))
      return true;
    if (std::find(offered->second.begin(), offered->second.end(), invalidModifier) != offered->second.end() && importDmabuf(format, {}))
      return true;
  }
  blog(LOG_INFO, "[acroclip] The desktop and libOBS share no GPU buffer layout, using shared memory");
  dmabufFailed = true;
  return false;
}
bool Session::importDmabuf(const Format &format, const std::vector<uint64_t> &modifiers) {
  const auto *library = Gbm::load();
  constexpr uint32_t useRendering = 1 << 2;
  std::array<Buffer, bufferCount> made{};
  bool complete = true;
  for (auto &buffer : made) {
    buffer.memory = modifiers.empty() ? library->createBuffer(gbm, bufferWidth, bufferHeight, format.drm, useRendering)
                                      : library->createWithModifiers(gbm, bufferWidth, bufferHeight, format.drm, modifiers.data(), unsigned(modifiers.size()));
    if (!buffer.memory) {
      complete = false;
      break;
    }
    const int planes = library->planeCount(buffer.memory);
    if (planes < 1 || planes > 4) {
      complete = false;
      break;
    }
    const uint64_t modifier = modifiers.empty() ? invalidModifier : library->modifier(buffer.memory);
    int fds[4] = {-1, -1, -1, -1};
    uint32_t strides[4] = {}, offsets[4] = {};
    uint64_t planeModifiers[4] = {modifier, modifier, modifier, modifier};
    auto *params = zwp_linux_dmabuf_v1_create_params(connection->dmabuf);
    bool opened = true;
    for (int plane = 0; plane < planes; plane++) {
      fds[plane] = library->planeFd(buffer.memory, plane);
      strides[plane] = library->planeStride(buffer.memory, plane);
      offsets[plane] = library->planeOffset(buffer.memory, plane);
      opened = opened && fds[plane] >= 0;
      if (opened)
        zwp_linux_buffer_params_v1_add(params, fds[plane], uint32_t(plane), offsets[plane], strides[plane], uint32_t(modifier >> 32), uint32_t(modifier));
    }
    if (opened) {
      obs_enter_graphics();
      buffer.texture = gs_texture_create_from_dmabuf(bufferWidth, bufferHeight, format.drm, format.color, uint32_t(planes), fds, strides, offsets,
                                                     modifiers.empty() ? nullptr : planeModifiers);
      obs_leave_graphics();
      if (buffer.texture)
        buffer.buffer = zwp_linux_buffer_params_v1_create_immed(params, int32_t(bufferWidth), int32_t(bufferHeight), format.drm, 0);
    }
    zwp_linux_buffer_params_v1_destroy(params);
    for (const int fd : fds)
      if (fd >= 0)
        ::close(fd);
    if (!buffer.texture || !buffer.buffer) {
      complete = false;
      break;
    }
  }
  if (!complete) {
    obs_enter_graphics();
    for (auto &buffer : made)
      gs_texture_destroy(buffer.texture);
    obs_leave_graphics();
    for (auto &buffer : made) {
      if (buffer.buffer)
        wl_buffer_destroy(buffer.buffer);
      if (buffer.memory)
        library->destroyBuffer(buffer.memory);
    }
    return false;
  }
  blog(LOG_INFO, "[acroclip] Direct capture: %ux%u on the GPU, modifier 0x%llx", bufferWidth, bufferHeight,
       static_cast<unsigned long long>(modifiers.empty() ? invalidModifier : library->modifier(made[0].memory)));
  bufferFormat = format;
  std::lock_guard<std::mutex> lock(mutex);
  buffers = made;
  return true;
}
bool Session::allocateShm() {
  for (const auto &format : formats) {
    if (std::find(constraints.shm.begin(), constraints.shm.end(), format.drm) == constraints.shm.end())
      continue;
    bufferStride = bufferWidth * 4;
    const size_t size = size_t(bufferStride) * bufferHeight;
    std::array<Buffer, bufferCount> made{};
    bool complete = true;
    for (auto &buffer : made) {
      const int fd = memfd_create("acroclip-capture", MFD_CLOEXEC);
      void *pixels = MAP_FAILED;
      if (fd >= 0 && ftruncate(fd, off_t(size)) == 0)
        pixels = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
      if (pixels != MAP_FAILED) {
        buffer.pixels = pixels;
        buffer.size = size;
        auto *pool = wl_shm_create_pool(connection->shm, fd, int32_t(size));
        buffer.buffer = wl_shm_pool_create_buffer(pool, 0, int32_t(bufferWidth), int32_t(bufferHeight), int32_t(bufferStride), drmToShm(format.drm));
        wl_shm_pool_destroy(pool);
      }
      if (fd >= 0)
        ::close(fd);
      complete = complete && buffer.buffer;
    }
    if (!complete) {
      for (auto &buffer : made) {
        if (buffer.buffer)
          wl_buffer_destroy(buffer.buffer);
        if (buffer.pixels)
          munmap(buffer.pixels, buffer.size);
      }
      return false;
    }
    blog(LOG_INFO, "[acroclip] Direct capture: %ux%u through shared memory", bufferWidth, bufferHeight);
    bufferFormat = format;
    std::lock_guard<std::mutex> lock(mutex);
    buffers = made;
    return true;
  }
  return false;
}
void Session::capture() {
  if (frame || !session || ended || !wantsFrame)
    return;
  int next = -1;
  {
    // Never the shown buffer, nor the one before it, which the GPU may still be reading.
    std::lock_guard<std::mutex> lock(mutex);
    for (int i = 0; i < bufferCount; i++)
      if (i != current && i != previous && buffers[size_t(i)].buffer) {
        next = i;
        break;
      }
  }
  if (next < 0)
    return;
  inFlight = next;
  frameTransform = 0;
  frame = ext_image_copy_capture_session_v1_create_frame(session);
  static const ext_image_copy_capture_frame_v1_listener listener = {
      [](void *data, ext_image_copy_capture_frame_v1 *, uint32_t value) { static_cast<Session *>(data)->frameTransform = value; },
      [](void *, ext_image_copy_capture_frame_v1 *, int32_t, int32_t, int32_t, int32_t) {},
      [](void *, ext_image_copy_capture_frame_v1 *, uint32_t, uint32_t, uint32_t) {},
      [](void *data, ext_image_copy_capture_frame_v1 *) { static_cast<Session *>(data)->ready(); },
      [](void *data, ext_image_copy_capture_frame_v1 *, uint32_t reason) { static_cast<Session *>(data)->refused(reason); },
  };
  ext_image_copy_capture_frame_v1_add_listener(frame, &listener, this);
  ext_image_copy_capture_frame_v1_attach_buffer(frame, buffers[size_t(next)].buffer);
  ext_image_copy_capture_frame_v1_damage_buffer(frame, 0, 0, int32_t(bufferWidth), int32_t(bufferHeight));
  ext_image_copy_capture_frame_v1_capture(frame);
}
void Session::ready() {
  const int finished = inFlight;
  releaseFrame();
  failures = 0;
  {
    std::lock_guard<std::mutex> lock(mutex);
    previous = current;
    current = finished;
    uploadPending = buffers[size_t(finished)].pixels != nullptr;
    frameWidth = bufferWidth;
    frameHeight = bufferHeight;
    transform = frameTransform;
  }
  valid = true;
  failed = false;
  // Asking again a little before libOBS's next frame keeps a frame request waiting at every
  // screen refresh, so none is missed, and spares fast screens copies nobody records.
  nextFrame = os_gettime_ns() + pause;
}
void Session::refused(uint32_t reason) {
  releaseFrame();
  if (reason == EXT_IMAGE_COPY_CAPTURE_FRAME_V1_FAILURE_REASON_STOPPED) {
    ended = true;
    wantsFrame = false;
    return;
  }
  if (reason == EXT_IMAGE_COPY_CAPTURE_FRAME_V1_FAILURE_REASON_BUFFER_CONSTRAINTS && (constraints.width != bufferWidth || constraints.height != bufferHeight)) {
    configure();
    return;
  }
  // A window between two sizes, or a screen that is asleep. New constraints restart this at once.
  failures++;
  if (failures == 5 && !dmabufFailed && buffers[0].memory) {
    blog(LOG_WARNING, "[acroclip] The desktop refuses GPU buffers, using shared memory");
    dmabufFailed = true;
    configure();
    return;
  }
  if (failures > 20)
    failed = true;
  nextFrame = os_gettime_ns() + std::min<uint64_t>(uint64_t(failures) * 20000000ULL, 1000000000ULL);
}
void Session::freeRetired() {
  std::vector<gs_texture_t *> textures;
  {
    std::lock_guard<std::mutex> lock(mutex);
    textures.swap(retired);
  }
  for (auto *texture : textures)
    gs_texture_destroy(texture);
}
void Session::render(gs_effect_t *) {
  freeRetired();
  // Held while drawing, so the connection's thread cannot retire this buffer meanwhile.
  std::lock_guard<std::mutex> lock(mutex);
  gs_texture_t *texture = nullptr;
  if (current >= 0) {
    auto &buffer = buffers[size_t(current)];
    texture = buffer.texture;
    if (!texture && buffer.pixels) {
      if (!upload || uploadWidth != bufferWidth || uploadHeight != bufferHeight || uploadFormat != bufferFormat.color) {
        gs_texture_destroy(upload);
        upload = gs_texture_create(bufferWidth, bufferHeight, bufferFormat.color, 1, nullptr, GS_DYNAMIC);
        uploadWidth = bufferWidth;
        uploadHeight = bufferHeight;
        uploadFormat = bufferFormat.color;
        uploadPending = true;
      }
      if (upload && uploadPending)
        gs_texture_set_image(upload, static_cast<const uint8_t *>(buffer.pixels), bufferStride, false);
      uploadPending = false;
      texture = upload;
    }
  }
  if (!texture)
    return;
  const uint32_t w = gs_texture_get_width(texture), h = gs_texture_get_height(texture);
  const uint32_t turned = transform.load();
  // Alpha is window decoration at most. A recording is opaque.
  auto *effect = obs_get_base_effect(OBS_EFFECT_OPAQUE);
  // An imported DMA-BUF cannot be read as linear light, so the pixels pass through unconverted.
  const bool previousSrgb = gs_framebuffer_srgb_enabled();
  gs_enable_framebuffer_srgb(false);
  gs_effect_set_texture(gs_effect_get_param_by_name(effect, "image"), texture);
  gs_matrix_push();
  // The desktop turned the image by this much, so turn it back.
  switch (turned & 3) {
  case WL_OUTPUT_TRANSFORM_90:
    gs_matrix_rotaa4f(0.f, 0.f, 1.f, float(M_PI) / 2.f);
    gs_matrix_translate3f(0.f, -float(h), 0.f);
    break;
  case WL_OUTPUT_TRANSFORM_180:
    gs_matrix_rotaa4f(0.f, 0.f, 1.f, float(M_PI));
    gs_matrix_translate3f(-float(w), -float(h), 0.f);
    break;
  case WL_OUTPUT_TRANSFORM_270:
    gs_matrix_rotaa4f(0.f, 0.f, 1.f, float(M_PI) * 1.5f);
    gs_matrix_translate3f(-float(w), 0.f, 0.f);
    break;
  default:
    break;
  }
  while (gs_effect_loop(effect, "Draw"))
    gs_draw_sprite(texture, (turned & 4) ? GS_FLIP_U : 0, 0, 0);
  gs_matrix_pop();
  gs_enable_framebuffer_srgb(previousSrgb);
}

void Connection::describeOutput(const std::shared_ptr<Output> &output) {
  if (!xdgOutputs || output->xdg)
    return;
  output->xdg = zxdg_output_manager_v1_get_xdg_output(xdgOutputs, output->output);
  static const zxdg_output_v1_listener listener = {
      [](void *data, zxdg_output_v1 *, int32_t x, int32_t y) {
        auto *output = static_cast<Output *>(data);
        output->x = x;
        output->y = y;
      },
      [](void *, zxdg_output_v1 *, int32_t, int32_t) {},
      [](void *, zxdg_output_v1 *) {},
      [](void *data, zxdg_output_v1 *, const char *name) {
        auto *output = static_cast<Output *>(data);
        if (output->name.empty())
          output->name = name;
      },
      [](void *, zxdg_output_v1 *, const char *) {},
  };
  zxdg_output_v1_add_listener(output->xdg, &listener, output.get());
}
void addGlobal(void *data, wl_registry *registry, uint32_t name, const char *interface, uint32_t version) {
  auto *self = static_cast<Connection *>(data);
  const auto is = [&](const wl_interface &candidate) { return std::strcmp(interface, candidate.name) == 0; };
  if (is(wl_output_interface)) {
    auto output = std::make_shared<Output>();
    output->output = static_cast<wl_output *>(wl_registry_bind(registry, name, &wl_output_interface, std::min(version, 4u)));
    static const wl_output_listener listener = {
        [](void *data, wl_output *, int32_t x, int32_t y, int32_t, int32_t, int32_t, const char *make, const char *model, int32_t transform) {
          auto *output = static_cast<Output *>(data);
          if (!output->xdg) {
            output->x = x;
            output->y = y;
          }
          output->make = make ? make : "";
          output->model = model ? model : "";
          output->transform = transform;
        },
        [](void *data, wl_output *, uint32_t flags, int32_t width, int32_t height, int32_t) {
          if (!(flags & WL_OUTPUT_MODE_CURRENT))
            return;
          auto *output = static_cast<Output *>(data);
          output->width = width;
          output->height = height;
        },
        [](void *, wl_output *) {},
        [](void *, wl_output *, int32_t) {},
        [](void *data, wl_output *, const char *value) { static_cast<Output *>(data)->name = value; },
        [](void *, wl_output *, const char *) {},
    };
    wl_output_add_listener(output->output, &listener, output.get());
    self->describeOutput(output);
    self->outputs[name] = std::move(output);
  } else if (is(wl_shm_interface))
    self->shm = static_cast<wl_shm *>(wl_registry_bind(registry, name, &wl_shm_interface, 1));
  else if (is(zwp_linux_dmabuf_v1_interface) && version >= 3)
    self->dmabuf = static_cast<zwp_linux_dmabuf_v1 *>(wl_registry_bind(registry, name, &zwp_linux_dmabuf_v1_interface, 3));
  else if (is(zxdg_output_manager_v1_interface)) {
    self->xdgOutputs = static_cast<zxdg_output_manager_v1 *>(wl_registry_bind(registry, name, &zxdg_output_manager_v1_interface, std::min(version, 3u)));
    for (auto &[id, output] : self->outputs)
      self->describeOutput(output);
  } else if (is(ext_output_image_capture_source_manager_v1_interface))
    self->outputSources = static_cast<ext_output_image_capture_source_manager_v1 *>(wl_registry_bind(registry, name, &ext_output_image_capture_source_manager_v1_interface, 1));
  else if (is(ext_foreign_toplevel_image_capture_source_manager_v1_interface))
    self->toplevelSources =
        static_cast<ext_foreign_toplevel_image_capture_source_manager_v1 *>(wl_registry_bind(registry, name, &ext_foreign_toplevel_image_capture_source_manager_v1_interface, 1));
  else if (is(ext_image_copy_capture_manager_v1_interface))
    self->copies = static_cast<ext_image_copy_capture_manager_v1 *>(wl_registry_bind(registry, name, &ext_image_copy_capture_manager_v1_interface, 1));
  else if (is(ext_foreign_toplevel_list_v1_interface)) {
    self->list = static_cast<ext_foreign_toplevel_list_v1 *>(wl_registry_bind(registry, name, &ext_foreign_toplevel_list_v1_interface, 1));
    static const ext_foreign_toplevel_list_v1_listener listener = {
        [](void *data, ext_foreign_toplevel_list_v1 *, ext_foreign_toplevel_handle_v1 *handle) {
          auto toplevel = std::make_shared<Toplevel>();
          toplevel->handle = handle;
          auto *self = static_cast<Connection *>(data);
          self->toplevels.push_back(toplevel);
          static const ext_foreign_toplevel_handle_v1_listener handleListener = {
              [](void *data, ext_foreign_toplevel_handle_v1 *handle) {
                // An open capture keeps the object alive, and its stopped event ends the capture.
                auto *self = static_cast<Connection *>(data);
                self->toplevels.erase(std::remove_if(self->toplevels.begin(), self->toplevels.end(), [&](const auto &item) { return item->handle == handle; }), self->toplevels.end());
                ext_foreign_toplevel_handle_v1_destroy(handle);
              },
              [](void *, ext_foreign_toplevel_handle_v1 *) {},
              [](void *data, ext_foreign_toplevel_handle_v1 *handle, const char *title) {
                for (auto &item : static_cast<Connection *>(data)->toplevels)
                  if (item->handle == handle)
                    item->title = title;
              },
              [](void *data, ext_foreign_toplevel_handle_v1 *handle, const char *appId) {
                for (auto &item : static_cast<Connection *>(data)->toplevels)
                  if (item->handle == handle)
                    item->appId = appId;
              },
              [](void *data, ext_foreign_toplevel_handle_v1 *handle, const char *identifier) {
                // The desktop's instance is part of the identity, since a new login may count from the start again.
                const char *hyprland = std::getenv("HYPRLAND_INSTANCE_SIGNATURE"), *sway = std::getenv("SWAYSOCK");
                for (auto &item : static_cast<Connection *>(data)->toplevels)
                  if (item->handle == handle) {
                    item->identifier = identifier;
                    item->id = directHandle(std::string(hyprland ? hyprland : sway ? sway : "") + "\n" + identifier);
                  }
              },
          };
          ext_foreign_toplevel_handle_v1_add_listener(handle, &handleListener, self);
        },
        [](void *, ext_foreign_toplevel_list_v1 *) {},
    };
    ext_foreign_toplevel_list_v1_add_listener(self->list, &listener, self);
  }
}
void removeGlobal(void *data, wl_registry *, uint32_t name) {
  // A capture of this screen hears about it through its own session.
  static_cast<Connection *>(data)->outputs.erase(name);
}
bool Connection::open() {
  display = wl_display_connect(nullptr);
  if (!display)
    return false;
  registry = wl_display_get_registry(display);
  static const wl_registry_listener listener = {addGlobal, removeGlobal};
  wl_registry_add_listener(registry, &listener, this);
  // Globals, then their first events, then the names xdg-output adds.
  for (int i = 0; i < 3; i++)
    if (wl_display_roundtrip(display) < 0)
      return false;
  if (!copies || !outputSources || !shm)
    return false;
  wake = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
  if (wake < 0)
    return false;
  thread = std::thread([this] { run(); });
  return true;
}
void Connection::close() {
  quit = true;
  if (thread.joinable()) {
    post([] {});
    if (thread.get_id() == std::this_thread::get_id())
      thread.detach();
    else
      thread.join();
  }
  if (display)
    wl_display_disconnect(display);
  display = nullptr;
  if (wake >= 0)
    ::close(wake);
  wake = -1;
}
void Connection::run() {
  os_set_thread_name("acroclip: wayland capture");
  while (!quit) {
    std::deque<std::function<void()>> work;
    {
      std::lock_guard<std::mutex> lock(taskMutex);
      work.swap(tasks);
    }
    for (auto &task : work)
      task();
    uint64_t next = 0;
    const uint64_t now = os_gettime_ns();
    for (auto iterator = sessions.begin(); iterator != sessions.end();) {
      const auto session = iterator->lock();
      if (!session) {
        iterator = sessions.erase(iterator);
        continue;
      }
      const uint64_t due = session->due();
      if (due && due <= now)
        session->capture();
      else if (due && (!next || due < next))
        next = due;
      ++iterator;
    }
    while (!lost && wl_display_prepare_read(display) != 0) {
      std::lock_guard<std::mutex> lock(mutex);
      if (wl_display_dispatch_pending(display) < 0)
        lost = true;
    }
    if (lost) {
      disconnected();
      break;
    }
    wl_display_flush(display);
    // Rounded up, so a frame that is due in under a millisecond doesn't spin.
    const int timeout = next ? int(std::min<uint64_t>((next - std::min(next, os_gettime_ns()) + 999999ULL) / 1000000ULL, 1000)) : 1000;
    pollfd files[2] = {{wl_display_get_fd(display), POLLIN, 0}, {wake, POLLIN, 0}};
    const int count = poll(files, 2, timeout);
    if (count > 0 && files[1].revents & POLLIN) {
      uint64_t value;
      [[maybe_unused]] const auto consumed = read(wake, &value, sizeof(value));
    }
    if (count > 0 && files[0].revents) {
      if (wl_display_read_events(display) < 0 && errno != EAGAIN)
        lost = true;
    } else
      wl_display_cancel_read(display);
    {
      std::lock_guard<std::mutex> lock(mutex);
      if (wl_display_dispatch_pending(display) < 0)
        lost = true;
    }
    if (lost) {
      disconnected();
      break;
    }
  }
  for (auto &item : sessions)
    if (const auto session = item.lock())
      session->stop();
  // Tasks posted during shutdown only release what the disconnect releases anyway.
}
void Connection::disconnected() {
  blog(LOG_WARNING, "[acroclip] The connection to the desktop was lost: %s", std::strerror(wl_display_get_error(display)));
  for (auto &item : sessions)
    if (const auto session = item.lock())
      session->ended = true;
}
std::shared_ptr<Session> Connection::openSession(const std::string &screen, uint64_t window, int fps) {
  std::shared_ptr<Output> output;
  std::shared_ptr<Toplevel> toplevel;
  {
    std::lock_guard<std::mutex> lock(mutex);
    if (lost)
      return nullptr;
    for (const auto &[id, item] : outputs)
      if (!window && item->name == screen)
        output = item;
    for (const auto &item : toplevels)
      if (window && item->id == window)
        toplevel = item;
  }
  if (!output && !toplevel)
    return nullptr;
  auto session = std::make_shared<Session>(shared_from_this(), output, toplevel, fps);
  post([this, session] {
    // The target may be gone by the time this runs.
    std::lock_guard<std::mutex> lock(mutex);
    sessions.push_back(session);
    session->start();
  });
  return session;
}

std::mutex registryMutex;
std::map<int64_t, std::weak_ptr<Session>> registrySessions;
int64_t registryNext = 1;
constexpr const char *sourceId = "acroclip_image_copy";
struct Source {
  std::shared_ptr<Session> session;
};
void registerSource() {
  static bool registered = false;
  if (std::exchange(registered, true))
    return;
  obs_source_info info{};
  info.id = sourceId;
  info.type = OBS_SOURCE_TYPE_INPUT;
  info.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_CUSTOM_DRAW;
  info.get_name = [](void *) { return "Direct Wayland capture"; };
  info.create = [](obs_data_t *settings, obs_source_t *) -> void * {
    std::lock_guard<std::mutex> lock(registryMutex);
    auto session = registrySessions[obs_data_get_int(settings, "session")].lock();
    return session ? new Source{std::move(session)} : nullptr;
  };
  info.destroy = [](void *data) { delete static_cast<Source *>(data); };
  info.get_width = [](void *data) { return static_cast<Source *>(data)->session->width(); };
  info.get_height = [](void *data) { return static_cast<Source *>(data)->session->height(); };
  info.video_render = [](void *data, gs_effect_t *effect) { static_cast<Source *>(data)->session->render(effect); };
  obs_register_source(&info);
}
class ImageCopyCapture : public DirectCapture {
public:
  explicit ImageCopyCapture(std::shared_ptr<Session> value) : session(std::move(value)) {
    int64_t id;
    {
      std::lock_guard<std::mutex> lock(registryMutex);
      id = registryNext++;
      registrySessions[id] = session;
    }
    auto *settings = obs_data_create();
    obs_data_set_int(settings, "session", id);
    obsSource = obs_source_create_private(sourceId, "Capture", settings);
    obs_data_release(settings);
    {
      std::lock_guard<std::mutex> lock(registryMutex);
      registrySessions.erase(id);
    }
    if (!obsSource) {
      end();
      throw std::runtime_error("The capture source could not be created");
    }
  }
  ~ImageCopyCapture() override {
    end();
    obs_source_release(obsSource);
  }
  obs_source_t *source() const override { return obsSource; }
  bool working() const override { return session->valid && !session->ended && !session->failed; }
  std::string message() const override {
    if (session->ended)
      return session->window() ? "The window closed" : "The selected screen is unavailable";
    if (session->failed)
      return "The desktop refused the capture";
    return session->valid ? "" : "Waiting for an image from the selected source";
  }

private:
  void end() {
    session->closing = true;
    session->connection->post([session = session] { session->stop(); });
  }
  std::shared_ptr<Session> session;
  obs_source_t *obsSource = nullptr;
};
class ImageCopyProvider : public DirectProvider {
public:
  explicit ImageCopyProvider(std::shared_ptr<Connection> value) : connection(std::move(value)) {}
  ~ImageCopyProvider() override { connection->close(); }
  const char *name() const override { return "ext-image-copy-capture"; }
  bool capturesWindows() const override { return connection->capturesWindows(); }
  std::vector<DirectScreen> screens() override { return connection->screens(); }
  std::vector<DirectWindow> windows() override { return capturesWindows() ? connection->windows() : std::vector<DirectWindow>{}; }
  bool windowAvailable(uint64_t handle, uint32_t pid) override { return !connection->lost && connection->windowAvailable(handle, pid); }
  std::shared_ptr<DirectCapture> openScreen(const std::string &id, int fps) override { return open(id, 0, fps, "The selected screen is unavailable"); }
  std::shared_ptr<DirectCapture> openWindow(uint64_t handle, int fps) override { return open("", handle, fps, "The selected application is unavailable"); }

private:
  std::shared_ptr<DirectCapture> open(const std::string &screen, uint64_t window, int fps, const char *missing) {
    auto session = connection->openSession(screen, window, fps);
    if (!session)
      throw std::runtime_error(missing);
    return std::make_shared<ImageCopyCapture>(std::move(session));
  }
  const std::shared_ptr<Connection> connection;
};
} // namespace

std::unique_ptr<DirectProvider> connectImageCopy() {
  auto connection = std::make_shared<Connection>();
  if (!connection->open())
    return nullptr;
  registerSource();
  return std::make_unique<ImageCopyProvider>(std::move(connection));
}
} // namespace acroclip::wayland
