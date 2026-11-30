#include "isolation.h"
// SPDX-License-Identifier: GPL-2.0-or-later
// A window whose buffers replace each other, like a game's. Eight black or
// white columns show a frame counter. "present" hands pixmaps to the Present
// extension, which flips them even without a GPU. "gl" swaps an EGL surface.
// Prints what the X server did with the frames when it stops.
#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <array>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dlfcn.h>
#include <signal.h>
#include <time.h>
#include <unistd.h>
#include <xcb/present.h>
#include <xcb/xcb.h>

namespace {
constexpr int width = 640, height = 360, columns = 8;
volatile sig_atomic_t quitting = 0;
void stop(int) { quitting = 1; }

void pace(timespec &next) {
  next.tv_nsec += 1000000000 / 30;
  if (next.tv_nsec >= 1000000000) {
    next.tv_nsec -= 1000000000;
    next.tv_sec++;
  }
  clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &next, nullptr);
}
int present(xcb_window_t window) {
  auto *connection = xcb_connect(nullptr, nullptr);
  if (xcb_connection_has_error(connection))
    return 3;
  auto *geometry = xcb_get_geometry_reply(
      connection, xcb_get_geometry(connection, window), nullptr);
  if (!geometry)
    return 3;
  std::array<xcb_pixmap_t, 4> pixmaps{};
  std::array<bool, 4> busy{};
  for (auto &pixmap : pixmaps) {
    pixmap = xcb_generate_id(connection);
    xcb_create_pixmap(connection, geometry->depth, pixmap, window, width,
                      height);
  }
  auto gc = xcb_generate_id(connection);
  xcb_create_gc(connection, gc, pixmaps[0], 0, nullptr);
  xcb_present_select_input(connection, xcb_generate_id(connection), window,
                           XCB_PRESENT_EVENT_MASK_COMPLETE_NOTIFY |
                               XCB_PRESENT_EVENT_MASK_IDLE_NOTIFY);
  unsigned counter = 0, flips = 0, copies = 0;
  timespec next{};
  clock_gettime(CLOCK_MONOTONIC, &next);
  while (!quitting && !xcb_connection_has_error(connection)) {
    while (auto *event = xcb_poll_for_event(connection)) {
      auto *generic = reinterpret_cast<xcb_present_generic_event_t *>(event);
      if ((event->response_type & 0x7f) == XCB_GE_GENERIC) {
        if (generic->evtype == XCB_PRESENT_COMPLETE_NOTIFY) {
          auto mode =
              reinterpret_cast<xcb_present_complete_notify_event_t *>(event)
                  ->mode;
          flips += mode == XCB_PRESENT_COMPLETE_MODE_FLIP;
          copies += mode == XCB_PRESENT_COMPLETE_MODE_COPY;
        } else if (generic->evtype == XCB_PRESENT_IDLE_NOTIFY) {
          auto idle = reinterpret_cast<xcb_present_idle_notify_event_t *>(event)
                          ->pixmap;
          for (size_t i = 0; i < pixmaps.size(); i++)
            if (pixmaps[i] == idle)
              busy[i] = false;
        }
      }
      free(event);
    }
    for (size_t i = 0; i < pixmaps.size(); i++) {
      if (busy[i])
        continue;
      counter++;
      for (int column = 0; column < columns; column++) {
        uint32_t color = counter >> column & 1 ? 0xffffff : 0;
        xcb_change_gc(connection, gc, XCB_GC_FOREGROUND, &color);
        xcb_rectangle_t area{int16_t(column * width / columns), 0,
                             width / columns, height};
        xcb_poly_fill_rectangle(connection, pixmaps[i], gc, 1, &area);
      }
      xcb_present_pixmap(connection, window, pixmaps[i], counter, XCB_NONE,
                         XCB_NONE, 0, 0, XCB_NONE, XCB_NONE, XCB_NONE, 0, 0, 0,
                         0, 0, nullptr);
      busy[i] = true;
      break;
    }
    xcb_flush(connection);
    pace(next);
  }
  printf("{\"frames\":%u,\"flips\":%u,\"copies\":%u}\n", counter, flips,
         copies);
  free(geometry);
  xcb_disconnect(connection);
  return 0;
}
int gl(Display *display, Window window) {
  // Loaded by hand, so building the fixture needs no EGL or GL headers.
  auto *library = dlopen("libEGL.so.1", RTLD_NOW);
  if (!library)
    return 4;
  auto *address = reinterpret_cast<void *(*)(const char *)>(
      dlsym(library, "eglGetProcAddress"));
  auto *getDisplay =
      reinterpret_cast<void *(*)(Display *)>(dlsym(library, "eglGetDisplay"));
  auto *initialize = reinterpret_cast<unsigned (*)(void *, int *, int *)>(
      dlsym(library, "eglInitialize"));
  auto *bind =
      reinterpret_cast<unsigned (*)(unsigned)>(dlsym(library, "eglBindAPI"));
  auto *choose =
      reinterpret_cast<unsigned (*)(void *, const int *, void **, int, int *)>(
          dlsym(library, "eglChooseConfig"));
  auto *attribute = reinterpret_cast<unsigned (*)(void *, void *, int, int *)>(
      dlsym(library, "eglGetConfigAttrib"));
  auto *createContext =
      reinterpret_cast<void *(*)(void *, void *, void *, const int *)>(
          dlsym(library, "eglCreateContext"));
  auto *createSurface =
      reinterpret_cast<void *(*)(void *, void *, Window, const int *)>(
          dlsym(library, "eglCreateWindowSurface"));
  auto *current =
      reinterpret_cast<unsigned (*)(void *, void *, void *, void *)>(
          dlsym(library, "eglMakeCurrent"));
  auto *swap = reinterpret_cast<unsigned (*)(void *, void *)>(
      dlsym(library, "eglSwapBuffers"));
  auto *egl = getDisplay(display);
  if (!initialize(egl, nullptr, nullptr))
    return 4;
  bind(0x30A0); // EGL_OPENGL_ES_API
  // EGL_SURFACE_TYPE window, EGL_RENDERABLE_TYPE OpenGL ES 2, 8 bit red.
  const int wanted[] = {0x3033, 4, 0x3040, 4, 0x3024, 8, 0x3038};
  std::array<void *, 256> configs{};
  int count = 0;
  choose(egl, wanted, configs.data(), int(configs.size()), &count);
  XWindowAttributes attributes{};
  XGetWindowAttributes(display, window, &attributes);
  void *config = nullptr;
  for (int i = 0; i < count && !config; i++) {
    int visual = 0;
    attribute(egl, configs[size_t(i)], 0x302E, &visual);
    if (VisualID(visual) == XVisualIDFromVisual(attributes.visual))
      config = configs[size_t(i)];
  }
  const int version[] = {0x3098, 2, 0x3038};
  auto *context =
      config ? createContext(egl, config, nullptr, version) : nullptr;
  auto *surface =
      config ? createSurface(egl, config, window, nullptr) : nullptr;
  if (!context || !surface || !current(egl, surface, surface, context))
    return 4;
  auto *enable = reinterpret_cast<void (*)(unsigned)>(address("glEnable"));
  auto *scissor =
      reinterpret_cast<void (*)(int, int, int, int)>(address("glScissor"));
  auto *clearColor = reinterpret_cast<void (*)(float, float, float, float)>(
      address("glClearColor"));
  auto *clear = reinterpret_cast<void (*)(unsigned)>(address("glClear"));
  enable(0x0C11); // GL_SCISSOR_TEST
  unsigned counter = 0;
  timespec next{};
  clock_gettime(CLOCK_MONOTONIC, &next);
  while (!quitting) {
    counter++;
    for (int column = 0; column < columns; column++) {
      float value = counter >> column & 1 ? 1.f : 0.f;
      scissor(column * width / columns, 0, width / columns, height);
      clearColor(value, value, value, 1);
      clear(0x4000); // GL_COLOR_BUFFER_BIT
    }
    if (!swap(egl, surface))
      return 4;
    pace(next);
  }
  printf("{\"frames\":%u}\n", counter);
  return 0;
}
} // namespace
int main(int argc, char **argv) {
  if (!acroclip_fixture_isolated())
    return 2;
  signal(SIGTERM, stop);
  signal(SIGINT, stop);
  auto *display = XOpenDisplay(nullptr);
  if (!display)
    return 2;
  auto window = XCreateSimpleWindow(display, DefaultRootWindow(display), 0, 0,
                                    width, height, 0, 0, 0);
  XStoreName(display, window, argc > 1 ? argv[1] : "AcroClip flip fixture");
  unsigned long pid = getpid();
  XChangeProperty(display, window, XInternAtom(display, "_NET_WM_PID", False),
                  XA_CARDINAL, 32, PropModeReplace,
                  reinterpret_cast<unsigned char *>(&pid), 1);
  XSelectInput(display, window, ExposureMask);
  XMapWindow(display, window);
  XEvent event;
  XWindowEvent(display, window, ExposureMask, &event);
  return argc > 2 && !strcmp(argv[2], "gl") ? gl(display, window)
                                            : present(window);
}
