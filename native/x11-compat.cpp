// SPDX-License-Identifier: GPL-2.0-or-later
// Records an application's own Composite pixmap. Never reads or crops the root
// window, so an overlapping application cannot leak into the recording.
//
// XWayland gives a window a new pixmap for nearly every frame. A game's
// presented buffer becomes the window's pixmap, and XWayland rotates its own
// buffers for everything else. A pixmap name keeps pointing at the buffer it
// was taken from, so every captured frame names the window's pixmap again.
//
// The pixmap's DMA-BUF goes straight to the graphics context when the X server
// can export it and the driver can import it. Otherwise the pixels travel over
// the X connection.
#include "x11-compat.hpp"
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <linux/dma-buf.h>
#include <memory>
#include <mutex>
#include <obs.h>
#include <optional>
#include <poll.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <thread>
#include <unistd.h>
#include <unordered_map>
#include <util/platform.h>
#include <utility>
#include <vector>
#include <xcb/composite.h>
#include <xcb/damage.h>
#include <xcb/dri3.h>
#include <xcb/xcb.h>

namespace {
constexpr uint32_t formatXRGB8888 = 0x34325258;
constexpr uint32_t formatARGB8888 = 0x34325241;
constexpr uint64_t modifierInvalid = 0x00ffffffffffffffULL;
// Damage reports say when to read the window. Reading it this often anyway
// keeps the availability honest and covers a change nothing reported.
constexpr uint64_t refreshInterval = 250000000ULL;
constexpr uint64_t importRetryInterval = 2000000000ULL;
constexpr int importFailureLimit = 5;
constexpr size_t maximumImports = 8;
// The graphics thread waits this long for a buffer, and takes one only a little
// older. After that the application may be drawing into it again.
constexpr uint64_t maximumWait = 4000000ULL;
constexpr uint64_t maximumAge = maximumWait + 1000000ULL;
constexpr int lateLimit = 4;

template <typename T> struct Free {
  void operator()(T *value) const { free(value); }
};
template <typename T> using Reply = std::unique_ptr<T, Free<T>>;
template <typename T> Reply<T> owned(T *value) { return Reply<T>(value); }

struct Availability {
  std::atomic<uint64_t> lastFrame{0};
};
std::mutex availabilityMutex;
std::unordered_map<xcb_window_t, std::shared_ptr<Availability>> availability;

/** A pixmap's exported memory. Owns its file descriptors. */
struct Buffers {
  std::vector<int> fds;
  std::array<uint32_t, 4> strides{}, offsets{};
  uint64_t modifier = modifierInvalid;
  uint32_t width = 0, height = 0;
  uint8_t depth = 0;
  ino_t identity = 0;
  Buffers() = default;
  Buffers(const Buffers &) = delete;
  Buffers &operator=(const Buffers &) = delete;
  ~Buffers() {
    for (int fd : fds)
      close(fd);
  }
};
/** Pixels that came over the X connection. */
struct Image {
  Reply<xcb_get_image_reply_t> reply;
  std::vector<uint8_t> converted;
  const uint8_t *data = nullptr;
  uint32_t stride = 0;
};
/** One reading of the window, as either a buffer or an image. */
struct Frame {
  uint64_t taken = 0;
  uint32_t width = 0, height = 0, border = 0;
  std::unique_ptr<Buffers> buffers;
  std::unique_ptr<Image> image;
};

/** Reads the window on its own connection. Only the worker thread uses it. */
class Reader {
  xcb_connection_t *connection = nullptr;
  xcb_window_t window;
  xcb_window_t content = 0;
  xcb_damage_damage_t damage = 0;
  uint8_t damageEvent = 0;
  bool dri3 = false, damageAvailable = false, dirty = true;
  uint64_t lastRead = 0;
  xcb_visualid_t visual = 0;
  bool visualSupported = false, visualDirect = false;

  void inspectVisual(xcb_visualid_t value) {
    if (value == visual)
      return;
    visual = value;
    visualSupported = visualDirect = false;
    auto screens = xcb_setup_roots_iterator(xcb_get_setup(connection));
    for (; screens.rem; xcb_screen_next(&screens)) {
      auto depths = xcb_screen_allowed_depths_iterator(screens.data);
      for (; depths.rem; xcb_depth_next(&depths)) {
        auto visuals = xcb_depth_visuals_iterator(depths.data);
        for (; visuals.rem; xcb_visualtype_next(&visuals)) {
          auto *candidate = visuals.data;
          if (candidate->visual_id != value)
            continue;
          visualDirect = candidate->_class == XCB_VISUAL_CLASS_DIRECT_COLOR;
          visualSupported = (candidate->_class == XCB_VISUAL_CLASS_TRUE_COLOR ||
                             visualDirect) &&
                            candidate->red_mask == 0xff0000 &&
                            candidate->green_mask == 0xff00 &&
                            candidate->blue_mask == 0xff;
          return;
        }
      }
    }
  }
  void follow(xcb_window_t value) {
    if (content == value)
      return;
    content = value;
    if (!damageAvailable)
      return;
    if (damage)
      xcb_discard_reply(
          connection, xcb_damage_destroy_checked(connection, damage).sequence);
    damage = xcb_generate_id(connection);
    if (owned(xcb_request_check(
            connection,
            xcb_damage_create_checked(connection, damage, content,
                                      XCB_DAMAGE_REPORT_LEVEL_NON_EMPTY))))
      damage = 0;
  }
  /**
   * The window whose pixmap holds the picture. XWayland can give an opaque
   * child of a window with alpha its own buffers, when that child covers all of
   * the window and is on top, and then never paints it into the window.
   */
  xcb_window_t pictureWindow(const xcb_get_geometry_reply_t &geometry) {
    if (geometry.depth != 32)
      return window;
    xcb_window_t parent = window;
    for (int level = 0; level < 4; level++) {
      auto tree = owned(xcb_query_tree_reply(
          connection, xcb_query_tree(connection, parent), nullptr));
      if (!tree || !xcb_query_tree_children_length(tree.get()))
        break;
      auto child = xcb_query_tree_children(
          tree.get())[xcb_query_tree_children_length(tree.get()) - 1];
      auto attributesCookie = xcb_get_window_attributes(connection, child);
      auto geometryCookie = xcb_get_geometry(connection, child);
      auto attributes = owned(xcb_get_window_attributes_reply(
          connection, attributesCookie, nullptr));
      auto area =
          owned(xcb_get_geometry_reply(connection, geometryCookie, nullptr));
      if (!attributes || !area ||
          attributes->map_state != XCB_MAP_STATE_VIEWABLE || area->x ||
          area->y || area->border_width || area->width != geometry.width ||
          area->height != geometry.height)
        break;
      if (area->depth == 24) {
        auto pixmap = xcb_generate_id(connection);
        if (!owned(xcb_request_check(connection,
                                     xcb_composite_name_window_pixmap_checked(
                                         connection, child, pixmap)))) {
          xcb_free_pixmap(connection, pixmap);
          return child;
        }
      }
      parent = child;
    }
    return window;
  }
  std::unique_ptr<Buffers>
  exported(const xcb_dri3_buffers_from_pixmap_reply_t *reply) {
    if (!reply)
      return nullptr;
    auto result = std::make_unique<Buffers>();
    auto *fds = xcb_dri3_buffers_from_pixmap_reply_fds(
        connection, const_cast<xcb_dri3_buffers_from_pixmap_reply_t *>(reply));
    result->fds.assign(fds, fds + reply->nfd);
    struct stat status{};
    if (!reply->nfd || reply->nfd > 4 || reply->bpp != 32 ||
        (reply->depth != 24 && reply->depth != 32) ||
        std::find(result->fds.begin(), result->fds.end(), -1) !=
            result->fds.end() ||
        fstat(result->fds[0], &status))
      return nullptr;
    std::copy_n(xcb_dri3_buffers_from_pixmap_strides(reply), reply->nfd,
                result->strides.begin());
    std::copy_n(xcb_dri3_buffers_from_pixmap_offsets(reply), reply->nfd,
                result->offsets.begin());
    result->modifier = reply->modifier;
    result->width = reply->width;
    result->height = reply->height;
    result->depth = reply->depth;
    result->identity = status.st_ino;
    return result;
  }
  std::unique_ptr<Image> image(xcb_pixmap_t pixmap, const Frame &frame,
                               xcb_colormap_t colormap) {
    auto result = std::make_unique<Image>();
    result->reply = owned(xcb_get_image_reply(
        connection,
        xcb_get_image(connection, XCB_IMAGE_FORMAT_Z_PIXMAP, pixmap,
                      int16_t(frame.border), int16_t(frame.border),
                      uint16_t(frame.width), uint16_t(frame.height),
                      ~uint32_t(0)),
        nullptr));
    if (!result->reply)
      return nullptr;
    // X11 ZPixmap scanlines are padded to 32 bits on the supported
    // little-endian, TrueColor 24/32-bit X11 sessions.
    size_t bytes = size_t(xcb_get_image_data_length(result->reply.get()));
    if (xcb_get_setup(connection)->image_byte_order !=
            XCB_IMAGE_ORDER_LSB_FIRST ||
        bytes < size_t(frame.width) * frame.height * 4)
      return nullptr;
    result->data = xcb_get_image_data(result->reply.get());
    result->stride = uint32_t(bytes / frame.height);
    if (!visualDirect)
      return result;
    uint32_t pixels[256];
    for (uint32_t i = 0; i < 256; i++)
      pixels[i] = i | (i << 8) | (i << 16);
    auto colors = owned(xcb_query_colors_reply(
        connection, xcb_query_colors(connection, colormap, 256, pixels),
        nullptr));
    if (!colors || xcb_query_colors_colors_length(colors.get()) != 256)
      return nullptr;
    auto *lookup = xcb_query_colors_colors(colors.get());
    result->converted.resize(size_t(frame.width) * frame.height * 4);
    for (size_t y = 0; y < frame.height; y++)
      for (size_t x = 0; x < frame.width; x++) {
        auto *input = result->data + y * result->stride + x * 4;
        auto *output = result->converted.data() + (y * frame.width + x) * 4;
        output[0] = uint8_t(lookup[input[0]].blue / 257);
        output[1] = uint8_t(lookup[input[1]].green / 257);
        output[2] = uint8_t(lookup[input[2]].red / 257);
        output[3] = 255;
      }
    result->data = result->converted.data();
    result->stride = frame.width * 4;
    result->reply.reset();
    return result;
  }

public:
  explicit Reader(xcb_window_t value) : window(value) {}
  ~Reader() {
    if (connection)
      xcb_disconnect(connection);
  }
  bool open() {
    connection = xcb_connect(nullptr, nullptr);
    if (xcb_connection_has_error(connection) ||
        owned(xcb_request_check(
            connection,
            xcb_composite_redirect_window_checked(
                connection, window, XCB_COMPOSITE_REDIRECT_AUTOMATIC))))
      return false;
    auto *extension = xcb_get_extension_data(connection, &xcb_dri3_id);
    if (extension && extension->present) {
      auto version = owned(xcb_dri3_query_version_reply(
          connection, xcb_dri3_query_version(connection, 1, 2), nullptr));
      dri3 = version &&
             (version->major_version > 1 ||
              (version->major_version == 1 && version->minor_version >= 2));
    }
    extension = xcb_get_extension_data(connection, &xcb_damage_id);
    if (extension && extension->present) {
      damageEvent = extension->first_event + XCB_DAMAGE_NOTIFY;
      damageAvailable = bool(owned(xcb_damage_query_version_reply(
          connection, xcb_damage_query_version(connection, 1, 1), nullptr)));
    }
    return true;
  }
  /** The render device XWayland draws with, or 0 when it will not say. */
  dev_t device() {
    if (!dri3)
      return 0;
    auto root = xcb_setup_roots_iterator(xcb_get_setup(connection)).data->root;
    auto reply = owned(xcb_dri3_open_reply(
        connection, xcb_dri3_open(connection, root, 0), nullptr));
    if (!reply || reply->nfd != 1)
      return 0;
    int fd = xcb_dri3_open_reply_fds(connection, reply.get())[0];
    struct stat status{};
    dev_t result = fstat(fd, &status) ? 0 : status.st_rdev;
    close(fd);
    return result;
  }
  bool connected() const { return !xcb_connection_has_error(connection); }
  void retry() { dirty = true; }
  /** A new frame, or nothing when the window is unchanged or cannot be read. */
  std::optional<Frame> read(bool allowBuffers) {
    while (auto event = owned(xcb_poll_for_event(connection)))
      if ((event->response_type & 0x7f) == damageEvent && damageEvent)
        dirty = true;
    const auto now = os_gettime_ns();
    const bool refresh = now - lastRead >= refreshInterval;
    if (!dirty && damage && !refresh)
      return std::nullopt;
    lastRead = now;
    dirty = false;

    auto attributesCookie = xcb_get_window_attributes(connection, window);
    auto geometryCookie = xcb_get_geometry(connection, window);
    // Cleared before the pixmap is named, so drawing that comes later reports
    // again and cannot be missed.
    if (damage)
      xcb_discard_reply(connection, xcb_damage_subtract_checked(
                                        connection, damage, XCB_NONE, XCB_NONE)
                                        .sequence);
    auto pixmap = xcb_generate_id(connection);
    const bool asked = dri3 && allowBuffers && content;
    auto nameCookie = xcb_composite_name_window_pixmap_checked(
        connection, content ? content : window, pixmap);
    xcb_dri3_buffers_from_pixmap_cookie_t buffersCookie{};
    if (asked)
      buffersCookie = xcb_dri3_buffers_from_pixmap(connection, pixmap);
    auto attributes = owned(
        xcb_get_window_attributes_reply(connection, attributesCookie, nullptr));
    auto geometry =
        owned(xcb_get_geometry_reply(connection, geometryCookie, nullptr));
    std::unique_ptr<Buffers> buffers;
    if (asked) {
      xcb_generic_error_t *failure = nullptr;
      auto reply = owned(xcb_dri3_buffers_from_pixmap_reply(
          connection, buffersCookie, &failure));
      free(failure);
      buffers = exported(reply.get());
    }
    const bool named = !owned(xcb_request_check(connection, nameCookie));
    auto finish = [&](std::optional<Frame> result) {
      if (named)
        xcb_free_pixmap(connection, pixmap);
      xcb_flush(connection);
      return result;
    };
    if (!attributes || attributes->map_state != XCB_MAP_STATE_VIEWABLE ||
        !geometry || !geometry->width || !geometry->height ||
        uint64_t(geometry->width) * geometry->height > 32ULL * 1024 * 1024 ||
        (geometry->depth != 24 && geometry->depth != 32))
      return finish(std::nullopt);
    inspectVisual(attributes->visual);
    if (!visualSupported)
      return finish(std::nullopt);
    if (refresh || !content) {
      const auto before = content;
      follow(pictureWindow(*geometry));
      if (before != content) {
        dirty = true;
        return finish(std::nullopt);
      }
    }
    if (!named) {
      dirty = content != window;
      follow(window);
      return finish(std::nullopt);
    }
    Frame frame;
    frame.taken = now;
    frame.width = geometry->width;
    frame.height = geometry->height;
    frame.border = content == window ? geometry->border_width : 0;
    if (buffers && !visualDirect) {
      // The window was resized between the two answers.
      if (buffers->width != frame.width + frame.border * 2 ||
          buffers->height != frame.height + frame.border * 2) {
        dirty = true;
        return finish(std::nullopt);
      }
      frame.buffers = std::move(buffers);
      return finish(std::move(frame));
    }
    frame.image = image(pixmap, frame, attributes->colormap);
    if (!frame.image) {
      dirty = true;
      return finish(std::nullopt);
    }
    return finish(std::move(frame));
  }
};

/**
 * The few EGL calls libOBS does not wrap, from the library it already loaded.
 * Only for the graphics thread, inside the graphics context.
 */
class Egl {
  using Function = void (*)();
  using GetProcAddress = Function (*)(const char *);
  using CurrentDisplay = void *(*)();
  using DisplayAttribute = unsigned (*)(void *, int32_t, intptr_t *);
  using DeviceString = const char *(*)(void *, int32_t);
  using DisplayString = const char *(*)(void *, int32_t);
  using CreateSync = void *(*)(void *, unsigned, const int32_t *);
  using WaitSync = int32_t (*)(void *, void *, int32_t);
  using DestroySync = unsigned (*)(void *, void *);
  void *library;
  CurrentDisplay display = nullptr;
  GetProcAddress address = nullptr;
  CreateSync createSync = nullptr;
  WaitSync waitSync = nullptr;
  DestroySync destroySync = nullptr;

public:
  Egl() : library(dlopen("libEGL.so.1", RTLD_LAZY | RTLD_NOLOAD)) {
    if (!library)
      return;
    address =
        reinterpret_cast<GetProcAddress>(dlsym(library, "eglGetProcAddress"));
    display = reinterpret_cast<CurrentDisplay>(
        dlsym(library, "eglGetCurrentDisplay"));
    auto query =
        reinterpret_cast<DisplayString>(dlsym(library, "eglQueryString"));
    constexpr int32_t extensionList = 0x3055;
    const char *extensions = address && display && query && display()
                                 ? query(display(), extensionList)
                                 : nullptr;
    if (!extensions || !strstr(extensions, "EGL_ANDROID_native_fence_sync") ||
        !strstr(extensions, "EGL_KHR_wait_sync"))
      return;
    createSync = reinterpret_cast<CreateSync>(address("eglCreateSyncKHR"));
    waitSync = reinterpret_cast<WaitSync>(address("eglWaitSyncKHR"));
    destroySync = reinterpret_cast<DestroySync>(address("eglDestroySyncKHR"));
  }
  Egl(const Egl &) = delete;
  Egl &operator=(const Egl &) = delete;
  ~Egl() {
    if (library)
      dlclose(library);
  }
  /** The render device libOBS draws with, or 0 when EGL will not say. */
  dev_t device() const {
    constexpr int32_t eglDevice = 0x322C, renderNode = 0x3377;
    auto attribute = address ? reinterpret_cast<DisplayAttribute>(
                                   address("eglQueryDisplayAttribEXT"))
                             : nullptr;
    auto name =
        address
            ? reinterpret_cast<DeviceString>(address("eglQueryDeviceStringEXT"))
            : nullptr;
    intptr_t value = 0;
    struct stat status{};
    if (!display || !display() || !attribute || !name ||
        !attribute(display(), eglDevice, &value) || !value)
      return 0;
    const char *path = name(reinterpret_cast<void *>(value), renderNode);
    return path && !stat(path, &status) ? status.st_rdev : 0;
  }
  /**
   * Makes the GPU finish all work the kernel knows of on this buffer before it
   * runs what comes next. An application with explicit synchronization, such as
   * a Vulkan game, presents before its frame is drawn and leaves no fence that
   * ordinary sampling would wait for.
   */
  void waitFor(int buffer) const {
    if (!createSync || !waitSync || !destroySync)
      return;
    dma_buf_export_sync_file request{DMA_BUF_SYNC_RW, -1};
    if (ioctl(buffer, DMA_BUF_IOCTL_EXPORT_SYNC_FILE, &request) ||
        request.fd < 0)
      return;
    pollfd state{request.fd, POLLIN, 0};
    if (poll(&state, 1, 0) != 0) {
      close(request.fd);
      return;
    }
    constexpr unsigned nativeFence = 0x3144;
    constexpr int32_t nativeFenceFd = 0x3145, none = 0x3038;
    const int32_t attributes[] = {nativeFenceFd, request.fd, none};
    // EGL owns the file once the sync exists.
    auto *sync = createSync(display(), nativeFence, attributes);
    if (!sync) {
      close(request.fd);
      return;
    }
    waitSync(display(), sync, 0);
    destroySync(display(), sync);
  }
};

class Source {
  struct Import {
    ino_t identity;
    uint32_t width, height, stride, offset;
    uint64_t modifier, used;
    gs_texture_t *texture;
  };
  xcb_window_t window;
  std::shared_ptr<Availability> state = std::make_shared<Availability>();

  std::mutex mutex;
  std::condition_variable wake, answered;
  uint64_t requested = 0, completed = 0;
  bool quit = false, ready = false;
  std::optional<Frame> pending;
  std::atomic<dev_t> xwaylandDevice{0};
  std::atomic<bool> buffersAllowed{true}, refreshNeeded{false};
  std::thread thread;

  // Only the graphics thread uses these.
  std::vector<Import> imports;
  std::unordered_map<uint32_t, std::vector<uint64_t>> modifiers;
  gs_texrender_t *copy = nullptr;
  gs_texture_t *upload = nullptr;
  gs_texture_t *picture = nullptr;
  uint64_t retryImports = 0;
  int importFailures = 0, late = 0;
  bool buffersActive = true;
  std::optional<bool> sameDevice;
  std::optional<Egl> egl;
  std::atomic<uint32_t> width{0}, height{0};

  void work() {
    Reader reader(window);
    const bool opened = reader.open();
    if (opened)
      xwaylandDevice = reader.device();
    std::unique_lock<std::mutex> lock(mutex);
    ready = opened;
    while (!quit && opened) {
      wake.wait(lock, [&] { return quit || completed != requested; });
      if (quit)
        break;
      const auto sequence = requested;
      lock.unlock();
      if (refreshNeeded.exchange(false))
        reader.retry();
      auto frame = reader.read(buffersAllowed);
      const bool connected = reader.connected();
      lock.lock();
      if (frame)
        pending = std::move(frame);
      completed = sequence;
      answered.notify_one();
      if (!connected) {
        ready = false;
        break;
      }
    }
  }
  /** Asks for the window's current picture and takes whatever has arrived. */
  std::optional<Frame> next() {
    std::unique_lock<std::mutex> lock(mutex);
    if (!ready)
      return std::exchange(pending, std::nullopt);
    const bool idle = completed == requested;
    requested++;
    wake.notify_one();
    // A buffer must be sampled while it is still the window's picture, before
    // the application gets it back to draw into. Wait for the answer, but never
    // so long that a busy X server delays the recording. An image is a
    // finished copy, so it can be picked up whenever it arrives.
    if (idle && buffersActive)
      answered.wait_for(lock, waitLimit(),
                        [&] { return completed == requested || !ready; });
    return std::exchange(pending, std::nullopt);
  }
  static std::chrono::nanoseconds waitLimit() {
    obs_video_info info{};
    uint64_t interval = 16666667;
    if (obs_get_video_info(&info) && info.fps_num)
      interval = 1000000000ULL * info.fps_den / info.fps_num;
    return std::chrono::nanoseconds(std::min(interval / 4, maximumWait));
  }
  bool importable(const Buffers &buffers, uint32_t format) {
    if (buffers.modifier == modifierInvalid) {
      // The layout is private to the driver, so only the device that made the
      // buffer can be trusted to read it.
      if (!sameDevice) {
        const auto device = egl->device();
        sameDevice = device && device == xwaylandDevice;
      }
      return *sameDevice;
    }
    auto found = modifiers.find(format);
    if (found == modifiers.end()) {
      uint64_t *values = nullptr;
      size_t count = 0;
      std::vector<uint64_t> list;
      if (gs_query_dmabuf_modifiers_for_format(format, &values, &count) &&
          values)
        list.assign(values, values + count);
      bfree(values);
      found = modifiers.emplace(format, std::move(list)).first;
    }
    return std::find(found->second.begin(), found->second.end(),
                     buffers.modifier) != found->second.end();
  }
  gs_texture_t *import(const Buffers &buffers, uint64_t now) {
    for (auto &entry : imports)
      if (entry.identity == buffers.identity && entry.width == buffers.width &&
          entry.height == buffers.height &&
          entry.stride == buffers.strides[0] &&
          entry.offset == buffers.offsets[0] &&
          entry.modifier == buffers.modifier) {
        entry.used = now;
        return entry.texture;
      }
    const auto format = buffers.depth == 32 ? formatARGB8888 : formatXRGB8888;
    if (!importable(buffers, format))
      return nullptr;
    uint64_t planeModifiers[4];
    std::fill_n(planeModifiers, 4, buffers.modifier);
    auto *texture = gs_texture_create_from_dmabuf(
        buffers.width, buffers.height, format,
        buffers.depth == 32 ? GS_BGRA : GS_BGRX, uint32_t(buffers.fds.size()),
        buffers.fds.data(), buffers.strides.data(), buffers.offsets.data(),
        buffers.modifier == modifierInvalid ? nullptr : planeModifiers);
    if (!texture)
      return nullptr;
    if (imports.size() >= maximumImports) {
      auto oldest = std::min_element(
          imports.begin(), imports.end(),
          [](const auto &a, const auto &b) { return a.used < b.used; });
      gs_texture_destroy(oldest->texture);
      imports.erase(oldest);
    }
    imports.push_back({buffers.identity, buffers.width, buffers.height,
                       buffers.strides[0], buffers.offsets[0], buffers.modifier,
                       now, texture});
    return texture;
  }
  // An import keeps the application's memory alive, so drop it once the
  // application moved on to other buffers.
  void forgetImports(uint64_t now) {
    for (auto entry = imports.begin(); entry != imports.end();)
      if (now - entry->used > 1000000000ULL) {
        gs_texture_destroy(entry->texture);
        entry = imports.erase(entry);
      } else
        ++entry;
  }
  bool draw(const Frame &frame, uint64_t now) {
    if (!egl)
      egl.emplace();
    auto *texture = import(*frame.buffers, now);
    if (!texture)
      return false;
    if (!copy)
      copy = gs_texrender_create(GS_BGRA, GS_ZS_NONE);
    gs_texrender_reset(copy);
    if (!gs_texrender_begin(copy, frame.width, frame.height))
      return false;
    gs_ortho(0.0f, float(frame.width), 0.0f, float(frame.height), -1.0f, 1.0f);
    const bool srgb = gs_framebuffer_srgb_enabled();
    gs_enable_framebuffer_srgb(false);
    gs_blend_state_push();
    gs_enable_blending(false);
    for (size_t plane = 0; plane < frame.buffers->fds.size(); plane++)
      egl->waitFor(frame.buffers->fds[plane]);
    auto *effect = obs_get_base_effect(OBS_EFFECT_OPAQUE);
    gs_effect_set_texture(gs_effect_get_param_by_name(effect, "image"),
                          texture);
    while (gs_effect_loop(effect, "Draw"))
      gs_draw_sprite_subregion(texture, 0, frame.border, frame.border,
                               frame.width, frame.height);
    gs_blend_state_pop();
    gs_enable_framebuffer_srgb(srgb);
    gs_texrender_end(copy);
    // Hand the copy to the GPU now. The driver then orders it before the
    // application's next drawing into this buffer.
    gs_flush();
    picture = gs_texrender_get_texture(copy);
    gs_texture_destroy(upload);
    upload = nullptr;
    return true;
  }
  bool store(const Frame &frame) {
    if (!upload || gs_texture_get_width(upload) != frame.width ||
        gs_texture_get_height(upload) != frame.height) {
      gs_texture_destroy(upload);
      picture = nullptr;
      upload = gs_texture_create(frame.width, frame.height, GS_BGRX, 1, nullptr,
                                 GS_DYNAMIC);
    }
    if (!upload)
      return false;
    gs_texture_set_image(upload, frame.image->data, frame.image->stride, false);
    picture = upload;
    gs_texrender_destroy(copy);
    copy = nullptr;
    return true;
  }

public:
  explicit Source(obs_data_t *settings)
      : window(uint32_t(obs_data_get_int(settings, "window"))) {
    {
      std::lock_guard<std::mutex> lock(availabilityMutex);
      availability[window] = state;
    }
    thread = std::thread([this] { work(); });
  }
  ~Source() {
    {
      std::lock_guard<std::mutex> lock(mutex);
      quit = true;
    }
    wake.notify_one();
    thread.join();
    obs_enter_graphics();
    for (auto &entry : imports)
      gs_texture_destroy(entry.texture);
    gs_texture_destroy(upload);
    gs_texrender_destroy(copy);
    obs_leave_graphics();
    std::lock_guard<std::mutex> lock(availabilityMutex);
    auto found = availability.find(window);
    if (found != availability.end() && found->second == state)
      availability.erase(found);
  }
  void tick() {
    auto frame = next();
    const auto now = os_gettime_ns();
    // Skipping a late buffer repeats one frame. Only a server that is late
    // every time gets its buffers used anyway, since frozen would be worse.
    if (frame && frame->buffers) {
      buffersActive = true;
      if (now - frame->taken <= maximumAge)
        late = 0;
      else if (++late < lateLimit) {
        frame.reset();
        refreshNeeded = true;
      }
    }
    if (!buffersAllowed && importFailures < importFailureLimit &&
        now >= retryImports)
      buffersAllowed = true;
    if (!frame && imports.empty())
      return;
    obs_enter_graphics();
    bool drawn = false;
    if (frame && frame->buffers) {
      drawn = draw(*frame, now);
      buffersActive = drawn;
      if (drawn)
        importFailures = 0;
      else {
        if (++importFailures == 1 || importFailures == importFailureLimit)
          blog(LOG_INFO,
               "[x11-window] The window's buffer (modifier 0x%llx) could not "
               "be imported, reading its pixels instead",
               static_cast<unsigned long long>(frame->buffers->modifier));
        buffersAllowed = false;
        retryImports = now + importRetryInterval;
        refreshNeeded = true;
      }
    } else if (frame) {
      drawn = store(*frame);
      buffersActive = false;
    }
    forgetImports(now);
    obs_leave_graphics();
    if (!drawn)
      return;
    width = frame->width;
    height = frame->height;
    state->lastFrame = now;
  }
  void render() const {
    if (!picture)
      return;
    auto *effect = obs_get_base_effect(OBS_EFFECT_OPAQUE);
    const bool linear = gs_get_linear_srgb();
    const bool previous = gs_framebuffer_srgb_enabled();
    gs_enable_framebuffer_srgb(linear);
    auto *parameter = gs_effect_get_param_by_name(effect, "image");
    if (linear)
      gs_effect_set_texture_srgb(parameter, picture);
    else
      gs_effect_set_texture(parameter, picture);
    while (gs_effect_loop(effect, "Draw"))
      gs_draw_sprite(picture, 0, 0, 0);
    gs_enable_framebuffer_srgb(previous);
  }
  uint32_t pictureWidth() const { return width; }
  uint32_t pictureHeight() const { return height; }
};
} // namespace
bool x11CompatibilityAvailable(uintptr_t window) {
  std::lock_guard<std::mutex> lock(availabilityMutex);
  auto found = availability.find(uint32_t(window));
  return found != availability.end() &&
         os_gettime_ns() - found->second->lastFrame.load() < 1000000000ULL;
}
void registerX11CompatibilitySource() {
  obs_source_info info{};
  info.id = "acroclip_x11_window";
  info.type = OBS_SOURCE_TYPE_INPUT;
  info.output_flags =
      OBS_SOURCE_VIDEO | OBS_SOURCE_CUSTOM_DRAW | OBS_SOURCE_SRGB;
  info.get_name = [](void *) {
    return "X11 application compatibility capture";
  };
  info.create = [](obs_data_t *settings, obs_source_t *) -> void * {
    return new Source(settings);
  };
  info.destroy = [](void *data) { delete static_cast<Source *>(data); };
  info.get_width = [](void *data) {
    return static_cast<Source *>(data)->pictureWidth();
  };
  info.get_height = [](void *data) {
    return static_cast<Source *>(data)->pictureHeight();
  };
  info.video_tick = [](void *data, float) {
    static_cast<Source *>(data)->tick();
  };
  info.video_render = [](void *data, gs_effect_t *) {
    static_cast<Source *>(data)->render();
  };
  obs_register_source(&info);
}
