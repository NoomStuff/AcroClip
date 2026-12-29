#include "function-keys.hpp"
#include <X11/XKBlib.h>
#include <X11/keysym.h>
#include <json.hpp>
#include <sys/mman.h>
#include <unistd.h>
#include <wayland-client.h>
#include <xkbcommon/xkbcommon.h>
#include <array>
#include <cstdio>
#include <cstring>
#include <chrono>
#include <optional>
#include <thread>

namespace {
constexpr int firstKey = 13, keyCount = 12;
/** XKB key codes are the kernel's plus 8, and the kernel numbers F13 to F24 from 183. */
constexpr unsigned firstCode = 183 + 8;
using Names = std::array<std::string, keyCount>;

xkb_keysym_t namedKey(int number) { return XKB_KEY_F13 + (number - firstKey); }

std::string keysymName(xkb_keysym_t symbol) {
  char name[64] = "";
  return symbol != XKB_KEY_NoSymbol && xkb_keysym_get_name(symbol, name, sizeof name) > 0 ? name : "";
}

xkb_keysym_t baseSymbol(xkb_keymap *keymap, xkb_keycode_t code) {
  const xkb_keysym_t *symbols = nullptr;
  return xkb_keymap_key_get_syms_by_level(keymap, code, 0, 0, &symbols) == 1 ? symbols[0] : XKB_KEY_NoSymbol;
}

Names namesIn(xkb_keymap *keymap) {
  Names names;
  for (int index = 0; index < keyCount; index++) names[index] = keysymName(baseSymbol(keymap, firstCode + index));
  // A layout may put F16 itself on another key, such as Caps Lock. That key is the F16 the user pressed.
  for (xkb_keycode_t code = xkb_keymap_min_keycode(keymap); code <= xkb_keymap_max_keycode(keymap); code++)
    for (int index = 0; index < keyCount; index++)
      if (baseSymbol(keymap, code) == namedKey(firstKey + index)) names[index] = keysymName(namedKey(firstKey + index));
  return names;
}

struct Session {
  wl_seat *seat = nullptr;
  wl_keyboard *keyboard = nullptr;
  std::optional<Names> names;
};

void readKeymap(void *data, wl_keyboard *, uint32_t format, int32_t fd, uint32_t size) {
  void *text = format == WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1 ? mmap(nullptr, size, PROT_READ, MAP_PRIVATE, fd, 0) : MAP_FAILED;
  close(fd);
  if (text == MAP_FAILED) return;
  if (xkb_context *context = xkb_context_new(XKB_CONTEXT_NO_FLAGS)) {
    const size_t length = strnlen(static_cast<const char *>(text), size);
    if (xkb_keymap *keymap = xkb_keymap_new_from_buffer(context, static_cast<const char *>(text), length, XKB_KEYMAP_FORMAT_TEXT_V1, XKB_KEYMAP_COMPILE_NO_FLAGS)) {
      static_cast<Session *>(data)->names = namesIn(keymap);
      xkb_keymap_unref(keymap);
    }
    xkb_context_unref(context);
  }
  munmap(text, size);
}

const wl_keyboard_listener keyboardEvents = {
    readKeymap,
    [](void *, wl_keyboard *, uint32_t, wl_surface *, wl_array *) {},
    [](void *, wl_keyboard *, uint32_t, wl_surface *) {},
    [](void *, wl_keyboard *, uint32_t, uint32_t, uint32_t, uint32_t) {},
    [](void *, wl_keyboard *, uint32_t, uint32_t, uint32_t, uint32_t, uint32_t) {},
    [](void *, wl_keyboard *, int32_t, int32_t) {},
};

const wl_seat_listener seatEvents = {
    [](void *data, wl_seat *seat, uint32_t capabilities) {
      auto *session = static_cast<Session *>(data);
      if (!(capabilities & WL_SEAT_CAPABILITY_KEYBOARD) || session->keyboard) return;
      session->keyboard = wl_seat_get_keyboard(seat);
      wl_keyboard_add_listener(session->keyboard, &keyboardEvents, session);
    },
    [](void *, wl_seat *, const char *) {},
};

const wl_registry_listener registryEvents = {
    [](void *data, wl_registry *registry, uint32_t name, const char *interface, uint32_t) {
      auto *session = static_cast<Session *>(data);
      if (session->seat || strcmp(interface, wl_seat_interface.name) != 0) return;
      session->seat = static_cast<wl_seat *>(wl_registry_bind(registry, name, &wl_seat_interface, 1));
      wl_seat_add_listener(session->seat, &seatEvents, session);
    },
    [](void *, wl_registry *, uint32_t) {},
};

std::optional<Names> waylandNames() {
  wl_display *display = wl_display_connect(nullptr);
  if (!display) return std::nullopt;
  Session session;
  wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registryEvents, &session);
  for (int step = 0; step < 3 && wl_display_roundtrip(display) >= 0; step++) {}
  if (session.keyboard) wl_keyboard_destroy(session.keyboard);
  if (session.seat) wl_seat_destroy(session.seat);
  wl_registry_destroy(registry);
  wl_display_disconnect(display);
  return session.names;
}

std::optional<Names> x11Names() {
  Display *display = XOpenDisplay(nullptr);
  if (!display) return std::nullopt;
  Names names;
  for (int index = 0; index < keyCount; index++) {
    names[index] = keysymName(static_cast<xkb_keysym_t>(XkbKeycodeToKeysym(display, firstCode + index, 0, 0)));
    if (XKeysymToKeycode(display, XK_F13 + index)) names[index] = keysymName(namedKey(firstKey + index));
  }
  XCloseDisplay(display);
  return names;
}

std::optional<Names> sessionNames() {
  if (auto names = waylandNames()) return names;
  return x11Names();
}
}

std::string functionKeyName(int number) {
  const auto names = sessionNames();
  return names ? (*names)[number - firstKey] : "F" + std::to_string(number);
}

std::string sessionTrigger(const std::string &trigger) {
  const size_t separator = trigger.rfind('+');
  const std::string prefix = separator == std::string::npos ? "" : trigger.substr(0, separator + 1), key = trigger.substr(prefix.size());
  int number = 0, length = 0;
  if (sscanf(key.c_str(), "F%d%n", &number, &length) != 1 || length != static_cast<int>(key.size()) || number < firstKey || number >= firstKey + keyCount) return trigger;
  const std::string name = functionKeyName(number);
  return name.empty() ? "" : prefix + name;
}

int printFunctionKeys() {
  const auto names = sessionNames();
  if (!names) return 3;
  nlohmann::json value;
  for (int index = 0; index < keyCount; index++) value["F" + std::to_string(firstKey + index)] = (*names)[index];
  puts(value.dump().c_str());
  return 0;
}

int waitForRelease(const std::string &name) {
  Display *display = XOpenDisplay(nullptr);
  if (!display) return 3;
  unsigned code = XKeysymToKeycode(display, XStringToKeysym(name.c_str()));
  int number = 0;
  if (!code && sscanf(name.c_str(), "F%d", &number) == 1 && number >= firstKey && number < firstKey + keyCount) code = firstCode + number - firstKey;
  char keys[32] = {};
  while (code && XQueryKeymap(display, keys) && (keys[code / 8] >> (code % 8) & 1)) std::this_thread::sleep_for(std::chrono::milliseconds(15));
  XCloseDisplay(display);
  return code ? 0 : 3;
}
