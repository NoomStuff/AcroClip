// AcroClip's Linux feedback banner. It reads one JSON notice per line on stdin and
// reports "shown", "clicked", "hidden" and "failed" on stdout, like the Windows helper.
//
// Geometry, motion and graphics follow native/notifications/windows.cpp so both
// platforms show the same banner. Times are milliseconds, sizes logical pixels.
//
// Wayland draws on a wlr-layer-shell overlay surface. X11, including XWayland on a
// compositor without layer-shell, draws on an override-redirect ARGB window. When
// neither works the helper prints {"event":"unavailable"} and exits, and the app
// shows system notifications instead.
#include "function-keys.hpp"
#include "shortcuts.hpp"
#include <json.hpp>

#include <cairo.h>
#include <gio/gio.h>
#include <pango/pangocairo.h>
#include <wayland-client.h>

#include "fractional-scale-v1-client-protocol.h"
#include "viewporter-client-protocol.h"
// The generated C header names a parameter "namespace", a C++ keyword.
#define namespace layer_namespace
#include "wlr-layer-shell-unstable-v1-client-protocol.h"
#undef namespace

#include <X11/Xatom.h>
#include <X11/Xlib.h>
#include <X11/Xresource.h>
#include <X11/Xutil.h>
#include <X11/cursorfont.h>
#include <X11/extensions/Xrandr.h>
#include <X11/extensions/shape.h>

#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <ctime>
#include <functional>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

extern char **environ;

using json = nlohmann::json;

namespace {
constexpr int bannerWidth = 420, bannerHeight = 128, topMargin = 8;
/** The card inside the banner's shadow margin. Only the card takes clicks. */
constexpr int cardX = 20, cardY = 20, cardWidth = 400, cardHeight = 88;
constexpr uint32_t leftButton = 0x110;
constexpr double tau = 6.283185307179586;
constexpr const char *layerNamespace = "acroclip-feedback";

struct Rgb {
  double r, g, b;
};
constexpr Rgb purple{177, 151, 252}, failure{250, 137, 137}, active{244, 95, 117}, muted{162, 159, 169}, ink{245, 244, 247};

void source(cairo_t *cr, Rgb color, double alpha = 255) {
  cairo_set_source_rgba(cr, color.r / 255, color.g / 255, color.b / 255, alpha / 255);
}

std::mutex outputLock;
void emit(const json &event) {
  const std::lock_guard<std::mutex> guard(outputLock);
  const std::string line = event.dump(-1, ' ', false, json::error_handler_t::replace) + "\n";
  fwrite(line.data(), 1, line.size(), stdout);
  fflush(stdout);
}
void emit(const char *event, const std::string &id) { emit(json{{"event", event}, {"id", id}}); }

/** The app logs every stderr line, so each kind of problem is reported once per helper. */
std::set<std::string> warned;
void warnOnce(const std::string &kind, const std::string &message) {
  const std::lock_guard<std::mutex> guard(outputLock);
  if (!warned.insert(kind).second) return;
  fprintf(stderr, "%s\n", message.c_str());
  fflush(stderr);
}

double monotonic() {
  timespec now{};
  clock_gettime(CLOCK_MONOTONIC, &now);
  return double(now.tv_sec) * 1000. + double(now.tv_nsec) / 1e6;
}

double smooth(double value) {
  value = std::max(0., std::min(1., value));
  return value * value * (3 - 2 * value);
}

void rounded(cairo_t *cr, double x, double y, double w, double h, double r) {
  cairo_new_sub_path(cr);
  cairo_arc(cr, x + r, y + r, r, tau / 2, tau * .75);
  cairo_arc(cr, x + w - r, y + r, r, tau * .75, tau);
  cairo_arc(cr, x + w - r, y + h - r, r, 0, tau / 4);
  cairo_arc(cr, x + r, y + h - r, r, tau / 4, tau / 2);
  cairo_close_path(cr);
}

/** Rounded on the exposed left edge, square where it meets the display edge. */
void card(cairo_t *cr, double offset) {
  cairo_new_path(cr);
  cairo_arc(cr, offset + 28, 28, 20, tau / 2, tau * .75);
  cairo_line_to(cr, offset + 408, 8);
  cairo_line_to(cr, offset + 408, 96);
  cairo_line_to(cr, offset + 28, 96);
  cairo_arc(cr, offset + 28, 76, 20, tau / 4, tau / 2);
  cairo_close_path(cr);
}

// JSON values read the way the Python helper read them, so a sender's 1 or "yes" still counts.
bool truthy(const json &value) {
  if (value.is_boolean()) return value.get<bool>();
  if (value.is_number_integer()) return value.get<long long>() != 0;
  if (value.is_number()) return value.get<double>() != 0;
  if (value.is_string()) return !value.get_ref<const std::string &>().empty();
  if (value.is_array() || value.is_object()) return !value.empty();
  return false;
}
bool flag(const json &data, const char *key, bool fallback = false) {
  const auto found = data.find(key);
  return found == data.end() ? fallback : truthy(*found);
}
std::string text(const json &data, const char *key, const std::string &fallback = "") {
  const auto found = data.find(key);
  if (found == data.end() || !truthy(*found)) return fallback;
  return found->is_string() ? found->get<std::string>() : found->dump();
}
double number(const json &data, const char *key, double fallback) {
  const auto found = data.find(key);
  return found != data.end() && found->is_number() ? found->get<double>() : fallback;
}
std::string validText(const std::string &value) {
  gchar *valid = g_utf8_make_valid(value.c_str(), gssize(value.size()));
  std::string result(valid);
  g_free(valid);
  return result;
}

struct Png {
  const std::vector<unsigned char> *bytes;
  size_t offset;
};
cairo_status_t readPng(void *closure, unsigned char *data, unsigned int length) {
  auto *png = static_cast<Png *>(closure);
  if (png->offset + length > png->bytes->size()) return CAIRO_STATUS_READ_ERROR;
  memcpy(data, png->bytes->data() + png->offset, length);
  png->offset += length;
  return CAIRO_STATUS_SUCCESS;
}

struct SurfaceRelease {
  void operator()(cairo_surface_t *surface) const { cairo_surface_destroy(surface); }
};
using Image = std::unique_ptr<cairo_surface_t, SurfaceRelease>;

/** The app sends PNG data URLs. Anything else is unreadable and leaves an empty tile. */
Image loadArtwork(const std::string &data, std::string &problem) {
  if (data.empty()) return nullptr;
  const auto comma = data.find(',');
  if (data.rfind("data:image/", 0) != 0 || comma == std::string::npos) {
    problem = "Artwork must be an image data URL";
    return nullptr;
  }
  const std::string encoded = data.substr(comma + 1);
  if (encoded.size() > 1024 * 1024 * 4 / 3 + 4) {
    problem = "Artwork is too large";
    return nullptr;
  }
  std::vector<unsigned char> bytes;
  bytes.reserve(encoded.size() / 4 * 3);
  uint32_t accumulator = 0;
  int bits = 0, padding = 0;
  for (const char character : encoded) {
    int value;
    if (character >= 'A' && character <= 'Z') value = character - 'A';
    else if (character >= 'a' && character <= 'z') value = character - 'a' + 26;
    else if (character >= '0' && character <= '9') value = character - '0' + 52;
    else if (character == '+') value = 62;
    else if (character == '/') value = 63;
    else if (character == '=') {
      padding++;
      continue;
    } else {
      problem = "Artwork is not valid base64";
      return nullptr;
    }
    if (padding) {
      problem = "Artwork is not valid base64";
      return nullptr;
    }
    accumulator = (accumulator << 6) | uint32_t(value);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push_back(static_cast<unsigned char>((accumulator >> bits) & 0xff));
    }
  }
  if (bytes.size() > 1024 * 1024) {
    problem = "Artwork is too large";
    return nullptr;
  }
  Png reader{&bytes, 0};
  Image image(cairo_image_surface_create_from_png_stream(readPng, &reader));
  if (cairo_surface_status(image.get()) != CAIRO_STATUS_SUCCESS) {
    problem = "Artwork is not a readable PNG";
    return nullptr;
  }
  if (cairo_image_surface_get_width(image.get()) > 2048 || cairo_image_surface_get_height(image.get()) > 2048) {
    problem = "Artwork is too large";
    return nullptr;
  }
  return image;
}

/** GNOME's reduced motion setting, which GTK followed for the previous helper. Other desktops animate. */
bool animationsEnabled() {
  static GSettings *settings = [] {
    GSettingsSchemaSource *schemas = g_settings_schema_source_get_default();
    GSettingsSchema *schema = schemas ? g_settings_schema_source_lookup(schemas, "org.gnome.desktop.interface", TRUE) : nullptr;
    GSettings *result = nullptr;
    if (schema && g_settings_schema_has_key(schema, "enable-animations")) result = g_settings_new_full(schema, nullptr, nullptr);
    if (schema) g_settings_schema_unref(schema);
    return result;
  }();
  return !settings || g_settings_get_boolean(settings, "enable-animations");
}

/** Mirror of the Windows notice handler: motion continues from wherever the banner is. */
struct Banner {
  bool animate = true, visible = false, renderOnly = false;
  std::string messageID;
  std::string title, detail, previousTitle, previousDetail;
  bool previousError = false, textTransition = false;
  double textChangedAt = 0, textFromOpacity = 1;
  bool error = false, saving = false, icon = false;
  std::string status;
  Image image;
  std::string artworkData;
  /** What is being captured, so the banner shows on that screen. Empty when nothing is. */
  struct Target {
    std::string window, output;
    bool bounded = false;
    int x = 0, y = 0, width = 0, height = 0;
  } target;
  double started = 0, entered = 0, lifetime = 3200;
  double confirmedAt = 0, imageFromScale = 1;
  bool completing = false;
  double returningAt = 0, returnBackground = 0, returnContent = 0;
  double refreshedAt = 0, refreshFrom = 0;
  double spinningAt = 0, recordPulseAt = 0;
  double currentBackground = 0, currentContent = 0;
  double clock = -1;

  double now() const { return clock >= 0 ? clock : monotonic(); }

  void setArtwork(const std::string &data) {
    if (data == artworkData) return;
    artworkData = data;
    std::string problem;
    image = loadArtwork(data, problem);
    // Like the Windows banner, unreadable artwork leaves an empty tile rather than losing the banner.
    if (!problem.empty()) warnOnce("artwork:" + problem, "Banner artwork skipped: " + problem);
  }

  void apply(const json &data, const std::string &request) {
    target = Target{};
    if (data.contains("target") && data["target"].is_object()) {
      const auto &value = data["target"];
      target.window = text(value, "window");
      target.output = text(value, "output");
      if (value.contains("bounds") && value["bounds"].is_object()) {
        const auto &bounds = value["bounds"];
        target.bounded = true;
        target.x = bounds.value("x", 0);
        target.y = bounds.value("y", 0);
        target.width = bounds.value("width", 0);
        target.height = bounds.value("height", 0);
      }
    }
    const bool wasVisible = visible;
    const double at = now();
    const bool nextError = flag(data, "error"), nextSaving = flag(data, "saving");
    const std::string nextStatus = text(data, "recordingStatus");
    messageID = request;
    if (flag(data, "pulse")) recordPulseAt = at;
    else if (!wasVisible) recordPulseAt = 0;
    if (!wasVisible || (!saving && nextSaving)) spinningAt = at;
    const bool completed = flag(data, "completed", wasVisible && saving) && !nextSaving && !nextError;
    if (wasVisible && !saving && at - started > lifetime - 260) {
      returnBackground = currentBackground;
      returnContent = currentContent;
      returningAt = at;
    } else if (!wasVisible) {
      returningAt = 0;
      returnBackground = returnContent = 0;
    }
    if (wasVisible && nextSaving && !nextError && flag(data, "replay", true)) {
      refreshFrom = currentContent;
      refreshedAt = at;
      returnContent = 0;
    } else if (!wasVisible) refreshedAt = 0;
    if (completed) {
      imageFromScale = wasVisible ? confirmationScale(at) : 1;
      confirmedAt = at;
      completing = true;
    } else if (!wasVisible || nextError) completing = false;
    std::string nextTitle = text(data, "message");
    std::string nextDetail = text(data, "detail", "AcroClip");
    if (nextError) {
      nextDetail = data.contains("errorTitle") ? text(data, "detail", nextTitle) : nextTitle;
      nextTitle = text(data, "errorTitle", "AcroClip needs attention");
    }
    changeText(validText(nextTitle), validText(nextDetail), nextError, wasVisible, at);
    status = nextStatus;
    icon = flag(data, "artworkIcon");
    setArtwork(status.empty() ? text(data, "artwork") : "");
    error = nextError;
    saving = nextSaving;
    lifetime = nextError ? 6500 : 3200;
    started = at;
    if (!wasVisible) entered = at;
    visible = true;
  }

  void changeText(const std::string &nextTitle, const std::string &nextDetail, bool nextFailure, bool wasVisible, double at) {
    if (wasVisible && (nextTitle != title || nextDetail != detail || nextFailure != error)) {
      // Retarget a pending change rather than queuing flashes for every update.
      if (!textTransition || at - textChangedAt >= 65) {
        const auto current = textFrame(at);
        previousTitle = current.title;
        previousDetail = current.subtitle;
        previousError = current.failure;
        textFromOpacity = current.opacity;
        textChangedAt = at;
        textTransition = true;
      }
    } else if (!wasVisible) textTransition = false;
    title = nextTitle;
    detail = nextDetail;
  }

  struct TextFrame {
    std::string title, subtitle;
    bool failure;
    double opacity, offset;
  };
  TextFrame textFrame(double at) const {
    if (!textTransition || !animate) return {title, detail, error, 1, 0};
    const double age = at - textChangedAt;
    if (age < 65) {
      const double progress = smooth(age / 65);
      return {previousTitle, previousDetail, previousError, textFromOpacity * (1 - progress), -2 * progress};
    }
    const double progress = smooth((age - 65) / 115);
    return {title, detail, error, progress, 3 * (1 - progress)};
  }

  double confirmationScale(double at) const {
    if (!completing || !animate) return 1;
    const double age = at - confirmedAt;
    if (age < 55) return imageFromScale + (.9 - imageFromScale) * (1 - std::pow(1 - age / 55, 3));
    if (age < 170) return .9 + .125 * smooth((age - 55) / 115);
    if (age < 340) return 1.025 - .025 * smooth((age - 170) / 170);
    return 1;
  }

  void offsets(double at, double &background, double &content) const {
    const double age = at - started, entryAge = at - entered;
    const double leave = animate && !saving ? std::max(0., std::min(1., (age - lifetime + 260) / 260)) : 0;
    const double remaining = 1 - std::max(0., std::min(1., entryAge / 280));
    // A quick reveal with a small overshoot, followed by a damped content settle.
    const double backgroundRest = 1.6 * std::pow(remaining, 3) - .6 * std::pow(remaining, 2);
    const double seconds = entryAge / 1000;
    const double contentRest = entryAge >= 480 ? 0 : std::exp(-14 * seconds) * (std::cos(18 * seconds) + 14. / 18. * std::sin(18 * seconds));
    const double returnRest = returningAt ? 1 - smooth((at - returningAt) / 160) : 0;
    background = 408 * backgroundRest + 408 * std::pow(leave, 3) + returnBackground * returnRest;
    content = 96 * contentRest;
    if (refreshedAt) {
      const double refreshAge = at - refreshedAt;
      if (refreshAge < 60) content = refreshFrom + (64 - refreshFrom) * smooth(refreshAge / 60);
      else {
        const double rest = 1 - std::max(0., std::min(1., (refreshAge - 60) / 280));
        content = 64 * (1.6 * std::pow(rest, 3) - .6 * std::pow(rest, 2));
      }
    }
    content += 96 * std::pow(leave, 3) + returnContent * returnRest;
    if (!animate) background = content = 0;
  }

  /** Whether the banner has settled enough to tell the app it is on screen. */
  bool settled(double at) const { return !animate || at - entered >= 480; }

  /** Whether this frame differs from the resting banner. A resting banner is not redrawn. */
  bool moving(double at) const {
    if (!animate) return false;
    if (at - entered < 480 || saving || status == "starting") return true;
    if (at - started > lifetime - 260) return true;
    if (textTransition && at - textChangedAt < 180) return true;
    if (completing && at - confirmedAt < 420) return true;
    if (refreshedAt && at - refreshedAt < 340) return true;
    if (returningAt && at - returningAt < 160) return true;
    return recordPulseAt && status == "recording" && at - recordPulseAt < 460;
  }

  void drawText(cairo_t *cr, const std::string &value, double x, double y, double size, bool bold, Rgb color, double alpha, int lines) const {
    PangoLayout *layout = pango_cairo_create_layout(cr);
    PangoFontDescription *font = pango_font_description_from_string(bold ? "Sans Bold" : "Sans");
    pango_font_description_set_absolute_size(font, size * PANGO_SCALE);
    pango_layout_set_font_description(layout, font);
    pango_layout_set_text(layout, value.c_str(), -1);
    pango_layout_set_width(layout, 279 * PANGO_SCALE);
    pango_layout_set_ellipsize(layout, PANGO_ELLIPSIZE_END);
    if (lines > 1) {
      pango_layout_set_wrap(layout, PANGO_WRAP_WORD_CHAR);
      pango_layout_set_height(layout, -lines);
    }
    source(cr, color, alpha);
    cairo_move_to(cr, x, y);
    pango_cairo_show_layout(cr, layout);
    pango_font_description_free(font);
    g_object_unref(layout);
  }

  void drawStatus(cairo_t *cr, double at) const {
    if (recordPulseAt && animate && status == "recording") {
      const double progress = std::min(1., (at - recordPulseAt) / 460);
      const double radius = 12 + 22 * (1 - std::pow(1 - progress, 3));
      const double opacity = std::pow(1 - progress, 2);
      cairo_arc(cr, 52, 52, radius, 0, tau);
      source(cr, purple, 22 * opacity);
      cairo_fill_preserve(cr);
      source(cr, purple, 140 * opacity);
      cairo_set_line_width(cr, 2.5);
      cairo_stroke(cr);
    }
    const bool failed = status == "error", recording = status == "recording", pending = status == "starting";
    const Rgb color = failed ? failure : recording ? active : pending ? purple : muted;
    cairo_set_line_width(cr, 2.5);
    cairo_arc(cr, 52, 52, 22, 0, tau);
    source(cr, color, 60);
    cairo_stroke(cr);
    source(cr, color);
    if (pending) {
      cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
      const double angle = ((animate ? (at - spinningAt) * .28 : 0) - 90) * tau / 360;
      cairo_arc(cr, 52, 52, 22, angle, angle + 250 * tau / 360);
      cairo_stroke(cr);
      cairo_arc(cr, 52, 52, 5, 0, tau);
      cairo_fill(cr);
    } else if (failed) {
      cairo_set_line_width(cr, 3);
      cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
      cairo_move_to(cr, 52, 41);
      cairo_line_to(cr, 52, 54);
      cairo_stroke(cr);
      cairo_arc(cr, 52, 61.5, 1.5, 0, tau);
      cairo_fill(cr);
    } else if (recording) {
      cairo_arc(cr, 52, 52, 11, 0, tau);
      cairo_fill(cr);
    } else if (status == "paused") {
      rounded(cr, 43, 43, 7, 18, 2.5);
      rounded(cr, 54, 43, 7, 18, 2.5);
      cairo_fill(cr);
    } else {
      rounded(cr, 43, 43, 18, 18, 4);
      cairo_fill(cr);
    }
  }

  void drawThumbnail(cairo_t *cr, double imageScale, double flash) const {
    const double side = 64 * imageScale, inset = 52 - side / 2;
    cairo_save(cr);
    rounded(cr, inset, inset, side, side, 15 * imageScale);
    cairo_set_source_rgb(cr, 40. / 255, 37. / 255, 47. / 255);
    cairo_fill_preserve(cr);
    cairo_clip(cr);
    if (image) {
      const double width = cairo_image_surface_get_width(image.get()), height = cairo_image_surface_get_height(image.get());
      // An application icon sits inside the tile at the size of the other banner graphics.
      // A clip thumbnail fills the tile from its center.
      const double fit = icon ? side * .62 / std::max(width, height) : side / std::min(width, height);
      cairo_save(cr);
      cairo_translate(cr, 52 - width * fit / 2, 52 - height * fit / 2);
      cairo_scale(cr, fit, fit);
      cairo_set_source_surface(cr, image.get(), 0, 0);
      cairo_pattern_set_filter(cairo_get_source(cr), CAIRO_FILTER_GOOD);
      // A thumbnail's edge pixels repeat outward instead of fading into the tile, like the Windows banner.
      if (!icon) cairo_pattern_set_extend(cairo_get_source(cr), CAIRO_EXTEND_PAD);
      cairo_paint(cr);
      cairo_restore(cr);
    }
    if (flash > 0) {
      cairo_set_source_rgba(cr, 1, 1, 1, flash);
      cairo_paint(cr);
    }
    cairo_restore(cr);
  }

  void drawArtwork(cairo_t *cr, double at) const {
    const double confirmationAge = at - confirmedAt;
    const bool confirming = completing && animate && confirmationAge < 420;
    const double imageScale = confirmationScale(at);
    double flash = 0;
    if (confirming) {
      flash = confirmationAge < 35 ? .22 * confirmationAge / 35 : .22 * std::exp(-(confirmationAge - 35) / 65);
      const double pulse = std::min(1., confirmationAge / 420);
      const double expansion = 14 * (1 - std::pow(1 - pulse, 3));
      const double opacity = std::pow(1 - pulse, 2);
      rounded(cr, 20 - expansion, 20 - expansion, 64 + 2 * expansion, 64 + 2 * expansion, 15 + expansion);
      source(cr, purple, 24 * opacity);
      cairo_fill_preserve(cr);
      source(cr, purple, 110 * opacity);
      cairo_set_line_width(cr, 2);
      cairo_stroke(cr);
    }
    drawThumbnail(cr, imageScale, flash);
    const Rgb accent = error ? failure : purple;
    cairo_set_line_cap(cr, CAIRO_LINE_CAP_ROUND);
    if (saving) {
      rounded(cr, 20, 20, 64, 64, 15);
      cairo_set_source_rgba(cr, 17. / 255, 17. / 255, 19. / 255, 125. / 255);
      cairo_fill(cr);
      cairo_set_line_width(cr, 3.5);
      cairo_arc(cr, 52, 52, 21, 0, tau);
      cairo_set_source_rgba(cr, 235. / 255, 228. / 255, 1, 85. / 255);
      cairo_stroke(cr);
      const double angle = ((animate ? (at - spinningAt) * .28 : 0) - 90) * tau / 360;
      cairo_arc(cr, 52, 52, 21, angle, angle + 265 * tau / 360);
      source(cr, accent);
      cairo_stroke(cr);
    } else if (error) {
      cairo_arc(cr, 73.5, 73.5, 12.5, 0, tau);
      cairo_set_source_rgb(cr, 28. / 255, 26. / 255, 33. / 255);
      cairo_fill(cr);
      source(cr, accent);
      cairo_set_line_width(cr, 2.3);
      cairo_move_to(cr, 73.5, 67);
      cairo_line_to(cr, 73.5, 74);
      cairo_move_to(cr, 73.5, 78);
      cairo_line_to(cr, 73.5, 78.3);
      cairo_stroke(cr);
    }
  }

  /** Draws one frame in logical pixels onto a cleared, already scaled context. */
  void draw(cairo_t *cr, double at) {
    cairo_save(cr);
    cairo_set_operator(cr, CAIRO_OPERATOR_SOURCE);
    cairo_set_source_rgba(cr, 0, 0, 0, 0);
    cairo_paint(cr);
    cairo_set_operator(cr, CAIRO_OPERATOR_OVER);
    if (visible) {
      double background, content;
      offsets(at, background, content);
      currentBackground = background;
      currentContent = content;
      cairo_translate(cr, 12, 12);
      // The shadow follows the moving card, without an outline.
      cairo_save(cr);
      cairo_translate(cr, 0, 3);
      card(cr, background);
      cairo_set_line_join(cr, CAIRO_LINE_JOIN_ROUND);
      for (int spread = 24; spread > 3; spread -= 4) {
        cairo_set_source_rgba(cr, 0, 0, 0, 8. / 255);
        cairo_set_line_width(cr, spread);
        cairo_stroke_preserve(cr);
      }
      cairo_new_path(cr);
      cairo_restore(cr);
      card(cr, background);
      cairo_set_source_rgb(cr, 17. / 255, 17. / 255, 19. / 255);
      cairo_fill_preserve(cr);
      cairo_clip(cr);
      cairo_translate(cr, content, 0);
      if (!status.empty()) drawStatus(cr, at);
      else drawArtwork(cr, at);
      const auto label = textFrame(at);
      const bool sameTitle = previousTitle == title;
      drawText(cr, label.title, 100, 29 + (sameTitle ? 0 : label.offset), 17, true, ink, 255 * (sameTitle ? 1 : label.opacity), 1);
      drawText(cr, label.subtitle, 100, (label.failure ? 51 : 57) + label.offset, 12, false, muted, 255 * label.opacity, label.failure ? 2 : 1);
    }
    cairo_restore(cr);
  }
};

/**
 * Turns off Hyprland's layer animation for the banner, which animates itself. The banner shows in
 * screen recordings: Hyprland's no_screen_share paints a black box over the surface instead of
 * leaving it out, which looks worse in a clip than the banner does. Builds before 0.35 set that
 * flag on acroclip_feedback_rule, so a session they ran in gets that rule turned off.
 */
bool configureLayerRule() {
  static const char *code = R"(
if _G.acroclip_feedback_rule and _G.acroclip_feedback_rule:is_enabled() then
    _G.acroclip_feedback_rule:set_enabled(false)
end
if not _G.acroclip_banner_rule or not _G.acroclip_banner_rule:is_enabled() then
    _G.acroclip_banner_rule = hl.layer_rule({
        name = "acroclip-banner",
        match = {namespace = "^acroclip-feedback$"},
        no_anim = true,
    })
end
)";
  int output[2];
  if (pipe2(output, O_CLOEXEC) != 0) return false;
  posix_spawn_file_actions_t actions;
  posix_spawn_file_actions_init(&actions);
  posix_spawn_file_actions_addopen(&actions, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_adddup2(&actions, output[1], 1);
  posix_spawn_file_actions_addopen(&actions, 2, "/dev/null", O_WRONLY, 0);
  char program[] = "hyprctl", action[] = "eval";
  std::string script = code;
  char *arguments[] = {program, action, script.data(), nullptr};
  pid_t child = 0;
  const int spawned = posix_spawnp(&child, program, &actions, nullptr, arguments, environ);
  posix_spawn_file_actions_destroy(&actions);
  close(output[1]);
  if (spawned != 0) {
    close(output[0]);
    warnOnce("layer-rule", std::string("Hyprland layer rule unavailable: ") + strerror(spawned));
    return false;
  }
  std::string reply;
  const double deadline = monotonic() + 500;
  bool timedOut = false;
  for (;;) {
    const double left = deadline - monotonic();
    if (left <= 0) {
      timedOut = true;
      break;
    }
    pollfd ready{output[0], POLLIN, 0};
    const int result = poll(&ready, 1, int(std::ceil(left)));
    if (result < 0 && errno == EINTR) continue;
    if (result <= 0) {
      timedOut = result == 0;
      break;
    }
    char chunk[512];
    const ssize_t length = read(output[0], chunk, sizeof(chunk));
    if (length <= 0) break;
    if (reply.size() < 4096) reply.append(chunk, size_t(length));
  }
  close(output[0]);
  if (timedOut) kill(child, SIGKILL);
  int code_ = 0;
  while (waitpid(child, &code_, 0) < 0 && errno == EINTR) {
  }
  const auto begin = reply.find_first_not_of(" \t\r\n"), end = reply.find_last_not_of(" \t\r\n");
  const std::string trimmed = begin == std::string::npos ? "" : reply.substr(begin, end - begin + 1);
  const bool supported = !timedOut && WIFEXITED(code_) && WEXITSTATUS(code_) == 0 && trimmed == "ok";
  if (!supported) warnOnce("layer-rule", "Hyprland layer rule unavailable: " + (timedOut ? std::string("hyprctl timed out") : trimmed.substr(0, 300)));
  return supported;
}

/** A window system that shows the banner. */
class Backend {
public:
  virtual ~Backend() = default;
  virtual int descriptor() = 0;
  /** Called before waiting on the descriptor. */
  virtual void prepare() = 0;
  /** Handles window system events. Returns false once the connection is gone. */
  virtual bool dispatch(short events) = 0;
  virtual void show(Banner &banner) = 0;
  virtual void hide() = 0;
  virtual void render(Banner &banner) = 0;
  virtual bool mapped() const = 0;
  /** A click on the card. */
  std::function<void()> onClicked;
};

// Wayland ---------------------------------------------------------------------------------

struct ShmBuffer {
  wl_buffer *buffer = nullptr;
  void *data = nullptr;
  size_t size = 0;
  int width = 0, height = 0;
  bool busy = false;
};

class Wayland final : public Backend {
public:
  static std::unique_ptr<Wayland> connect(std::string &problem) {
    std::unique_ptr<Wayland> result(new Wayland());
    result->display = wl_display_connect(nullptr);
    if (!result->display) {
      problem = "No Wayland display";
      return nullptr;
    }
    result->registry = wl_display_get_registry(result->display);
    wl_registry_add_listener(result->registry, &registryListener, result.get());
    if (wl_display_roundtrip(result->display) < 0 || wl_display_roundtrip(result->display) < 0) {
      problem = "Wayland display stopped responding";
      return nullptr;
    }
    if (!result->compositor || !result->shm) {
      problem = "Wayland compositor lacks core interfaces";
      return nullptr;
    }
    if (!result->shell) {
      problem = "Compositor has no layer-shell support";
      return nullptr;
    }
    result->hyprland = getenv("HYPRLAND_INSTANCE_SIGNATURE") && *getenv("HYPRLAND_INSTANCE_SIGNATURE");
    return result;
  }

  ~Wayland() override {
    hide();
    for (auto &buffer : buffers) release(buffer);
    for (auto &output : outputs) wl_output_destroy(output.output);
    if (pointer) wl_pointer_destroy(pointer);
    if (seat) wl_seat_destroy(seat);
    if (fractionalManager) wp_fractional_scale_manager_v1_destroy(fractionalManager);
    if (viewporter) wp_viewporter_destroy(viewporter);
    if (shell) zwlr_layer_shell_v1_destroy(shell);
    if (shm) wl_shm_destroy(shm);
    if (compositor) wl_compositor_destroy(compositor);
    if (registry) wl_registry_destroy(registry);
    if (display) wl_display_disconnect(display);
  }

  int descriptor() override { return wl_display_get_fd(display); }

  void prepare() override {
    while (wl_display_prepare_read(display) != 0) wl_display_dispatch_pending(display);
    reading = true;
    wl_display_flush(display);
  }

  bool dispatch(short events) override {
    if (reading) {
      if (events & POLLIN) {
        if (wl_display_read_events(display) < 0) return false;
      } else wl_display_cancel_read(display);
      reading = false;
    }
    if (events & (POLLERR | POLLHUP)) return false;
    return wl_display_dispatch_pending(display) >= 0;
  }

  void show(Banner &banner) override {
    current = &banner;
    // The first banner waits for the rule so Hyprland never animates it. Later checks only
    // restore a rule a compositor reload dropped, without stalling the banner's own animation.
    if (hyprland) {
      if (!ruledOnce) {
        ruledOnce = true;
        configureLayerRule();
      } else if (!checking.exchange(true)) {
        std::thread([] {
          configureLayerRule();
          checking = false;
        }).detach();
      }
    }
    // Each notice reports "shown" again once the compositor presents a frame of it.
    awaitingPresent = true;
    if (surface) return;
    // The surface lives until the banner hides, so the banner keeps the output it appeared on.
    surfaceOutput = targetOutput(banner.target);
    surface = wl_compositor_create_surface(compositor);
    frameReportsShown = false;
    wl_surface_add_listener(surface, &surfaceListener, this);
    if (fractionalManager && viewporter) {
      viewport = wp_viewporter_get_viewport(viewporter, surface);
      fractional = wp_fractional_scale_manager_v1_get_fractional_scale(fractionalManager, surface);
      wp_fractional_scale_v1_add_listener(fractional, &fractionalListener, this);
    }
    entered.clear();
    if (!fractional) scale = preferredScale ? preferredScale : largestOutputScale();
    // The shadow lets clicks through to whatever is underneath.
    wl_region *card = wl_compositor_create_region(compositor);
    wl_region_add(card, cardX, cardY, cardWidth, cardHeight);
    wl_surface_set_input_region(surface, card);
    wl_region_destroy(card);
    layer = zwlr_layer_shell_v1_get_layer_surface(shell, surface, surfaceOutput, ZWLR_LAYER_SHELL_V1_LAYER_OVERLAY, layerNamespace);
    zwlr_layer_surface_v1_add_listener(layer, &layerListener, this);
    zwlr_layer_surface_v1_set_size(layer, bannerWidth, bannerHeight);
    zwlr_layer_surface_v1_set_anchor(layer, ZWLR_LAYER_SURFACE_V1_ANCHOR_TOP | ZWLR_LAYER_SURFACE_V1_ANCHOR_RIGHT);
    zwlr_layer_surface_v1_set_margin(layer, topMargin, 0, 0, 0);
    zwlr_layer_surface_v1_set_keyboard_interactivity(layer, ZWLR_LAYER_SURFACE_V1_KEYBOARD_INTERACTIVITY_NONE);
    wl_surface_commit(surface);
    configured = presented = false;
    wl_display_flush(display);
  }

  void hide() override {
    if (frameCallback) wl_callback_destroy(frameCallback);
    frameCallback = nullptr;
    if (layer) zwlr_layer_surface_v1_destroy(layer);
    if (fractional) wp_fractional_scale_v1_destroy(fractional);
    if (viewport) wp_viewport_destroy(viewport);
    if (surface) wl_surface_destroy(surface);
    layer = nullptr;
    fractional = nullptr;
    viewport = nullptr;
    surface = nullptr;
    pointing = false;
    configured = presented = awaitingPresent = false;
    if (display) wl_display_flush(display);
  }

  bool mapped() const override { return presented; }

  void render(Banner &banner) override {
    if (!surface || !configured) return;
    const bool fractionalScale = viewport != nullptr;
    const int integerScale = std::max(1, int(std::ceil(scale - .001)));
    const double drawScale = fractionalScale ? scale : integerScale;
    const int width = int(std::lround(bannerWidth * drawScale)), height = int(std::lround(bannerHeight * drawScale));
    ShmBuffer *buffer = acquire(width, height);
    // Every buffer is still on screen. Skip a frame rather than draw over one the compositor reads.
    if (!buffer) return;
    cairo_surface_t *target = cairo_image_surface_create_for_data(static_cast<unsigned char *>(buffer->data), CAIRO_FORMAT_ARGB32, width, height, width * 4);
    cairo_t *cr = cairo_create(target);
    cairo_scale(cr, double(width) / bannerWidth, double(height) / bannerHeight);
    const double at = banner.now();
    banner.draw(cr, at);
    cairo_destroy(cr);
    cairo_surface_flush(target);
    cairo_surface_destroy(target);
    wl_surface_attach(surface, buffer->buffer, 0, 0);
    buffer->busy = true;
    if (fractionalScale) wp_viewport_set_destination(viewport, bannerWidth, bannerHeight);
    else wl_surface_set_buffer_scale(surface, integerScale);
    if (compositorVersion >= 4) wl_surface_damage_buffer(surface, 0, 0, width, height);
    else wl_surface_damage(surface, 0, 0, bannerWidth, bannerHeight);
    // The compositor answers a frame request once the content reaches the screen. A request
    // still pending from an earlier commit answers close enough to this one.
    if (banner.settled(at)) frameReportsShown = true;
    if (!frameCallback) {
      frameCallback = wl_surface_frame(surface);
      wl_callback_add_listener(frameCallback, &frameListener, this);
    }
    wl_surface_commit(surface);
    wl_display_flush(display);
  }

  std::function<void()> onPresented;
  std::function<void()> onClosed;

private:
  Wayland() = default;

  struct Output {
    wl_output *output;
    uint32_t name;
    int scale;
    /** Its connector, such as "DP-1", from wl_output version 4. */
    std::string connector;
  };

  /** The output showing what is captured. Null lets the compositor choose, as for a window or the portal's pick. */
  wl_output *targetOutput(const Banner::Target &target) const {
    if (target.output.empty()) return nullptr;
    for (const auto &output : outputs)
      if (output.connector == target.output) return output.output;
    return nullptr;
  }

  wl_display *display = nullptr;
  wl_registry *registry = nullptr;
  wl_compositor *compositor = nullptr;
  uint32_t compositorVersion = 0;
  wl_shm *shm = nullptr;
  zwlr_layer_shell_v1 *shell = nullptr;
  wp_viewporter *viewporter = nullptr;
  wp_fractional_scale_manager_v1 *fractionalManager = nullptr;
  std::vector<Output> outputs;
  wl_seat *seat = nullptr;
  wl_pointer *pointer = nullptr;
  /** The pointer is over the banner, so a button release there is a click on it. */
  bool pointing = false;
  std::set<wl_output *> entered;
  wl_surface *surface = nullptr;
  wl_output *surfaceOutput = nullptr;
  zwlr_layer_surface_v1 *layer = nullptr;
  wp_viewport *viewport = nullptr;
  wp_fractional_scale_v1 *fractional = nullptr;
  wl_callback *frameCallback = nullptr;
  bool frameReportsShown = false;
  bool configured = false, presented = false, awaitingPresent = false, reading = false;
  double scale = 1;
  int preferredScale = 0;
  ShmBuffer buffers[3];
  Banner *current = nullptr;
  bool hyprland = false, ruledOnce = false;
  static inline std::atomic<bool> checking{false};

  double largestOutputScale() const {
    int largest = 1;
    for (const auto &output : outputs) largest = std::max(largest, output.scale);
    return largest;
  }

  void updateIntegerScale() {
    if (fractional) return;
    int largest = 0;
    for (const auto &output : outputs)
      if (entered.count(output.output)) largest = std::max(largest, output.scale);
    const double next = preferredScale ? preferredScale : largest ? largest : largestOutputScale();
    if (next != scale) {
      scale = next;
      if (current) render(*current);
    }
  }

  static void release(ShmBuffer &buffer) {
    if (buffer.buffer) wl_buffer_destroy(buffer.buffer);
    if (buffer.data) munmap(buffer.data, buffer.size);
    buffer = ShmBuffer{};
  }

  ShmBuffer *acquire(int width, int height) {
    for (auto &buffer : buffers)
      if (buffer.buffer && !buffer.busy && buffer.width == width && buffer.height == height) return &buffer;
    for (auto &buffer : buffers) {
      if (buffer.busy) continue;
      release(buffer);
      const size_t size = size_t(width) * size_t(height) * 4;
      const int file = memfd_create("acroclip-feedback", MFD_CLOEXEC);
      if (file < 0) return nullptr;
      if (ftruncate(file, off_t(size)) != 0) {
        close(file);
        return nullptr;
      }
      void *data = mmap(nullptr, size, PROT_READ | PROT_WRITE, MAP_SHARED, file, 0);
      if (data == MAP_FAILED) {
        close(file);
        return nullptr;
      }
      wl_shm_pool *pool = wl_shm_create_pool(shm, file, int32_t(size));
      buffer.buffer = wl_shm_pool_create_buffer(pool, 0, width, height, width * 4, WL_SHM_FORMAT_ARGB8888);
      wl_shm_pool_destroy(pool);
      close(file);
      buffer.data = data;
      buffer.size = size;
      buffer.width = width;
      buffer.height = height;
      wl_buffer_add_listener(buffer.buffer, &bufferListener, &buffer);
      return &buffer;
    }
    return nullptr;
  }

  static void global(void *data, wl_registry *registry, uint32_t name, const char *interface, uint32_t version) {
    auto *self = static_cast<Wayland *>(data);
    const std::string kind = interface;
    // The host's libwayland-client knows only its own interface versions. Binding past them
    // would deliver events it cannot decode.
    if (kind == wl_compositor_interface.name) {
      self->compositorVersion = std::min({version, 6u, uint32_t(wl_compositor_interface.version), uint32_t(wl_surface_interface.version)});
      self->compositor = static_cast<wl_compositor *>(wl_registry_bind(registry, name, &wl_compositor_interface, self->compositorVersion));
    } else if (kind == wl_shm_interface.name) {
      self->shm = static_cast<wl_shm *>(wl_registry_bind(registry, name, &wl_shm_interface, 1));
    } else if (kind == zwlr_layer_shell_v1_interface.name) {
      self->shell = static_cast<zwlr_layer_shell_v1 *>(wl_registry_bind(registry, name, &zwlr_layer_shell_v1_interface, std::min(version, 4u)));
    } else if (kind == wp_viewporter_interface.name) {
      self->viewporter = static_cast<wp_viewporter *>(wl_registry_bind(registry, name, &wp_viewporter_interface, 1));
    } else if (kind == wp_fractional_scale_manager_v1_interface.name) {
      self->fractionalManager = static_cast<wp_fractional_scale_manager_v1 *>(wl_registry_bind(registry, name, &wp_fractional_scale_manager_v1_interface, 1));
    } else if (kind == wl_seat_interface.name && !self->seat) {
      // Version 1 sends only the pointer events handled here.
      self->seat = static_cast<wl_seat *>(wl_registry_bind(registry, name, &wl_seat_interface, 1));
      wl_seat_add_listener(self->seat, &seatListener, self);
    } else if (kind == wl_output_interface.name) {
      const uint32_t bound = std::min({version, 4u, uint32_t(wl_output_interface.version)});
      auto *output = static_cast<wl_output *>(wl_registry_bind(registry, name, &wl_output_interface, bound));
      self->outputs.push_back({output, name, 1, ""});
      wl_output_add_listener(output, &outputListener, self);
    }
  }
  static void globalRemoved(void *data, wl_registry *, uint32_t name) {
    auto *self = static_cast<Wayland *>(data);
    for (auto output = self->outputs.begin(); output != self->outputs.end(); ++output) {
      if (output->name != name) continue;
      self->entered.erase(output->output);
      if (self->surfaceOutput == output->output) self->surfaceOutput = nullptr;
      wl_output_destroy(output->output);
      self->outputs.erase(output);
      self->updateIntegerScale();
      return;
    }
  }
  static constexpr wl_registry_listener registryListener{global, globalRemoved};

  static void outputGeometry(void *, wl_output *, int32_t, int32_t, int32_t, int32_t, int32_t, const char *, const char *, int32_t) {}
  static void outputMode(void *, wl_output *, uint32_t, int32_t, int32_t, int32_t) {}
  static void outputDone(void *data, wl_output *) { static_cast<Wayland *>(data)->updateIntegerScale(); }
  static void outputScale(void *data, wl_output *output, int32_t factor) {
    auto *self = static_cast<Wayland *>(data);
    for (auto &known : self->outputs)
      if (known.output == output) known.scale = std::max(1, factor);
  }
  static void outputName(void *data, wl_output *output, const char *name) {
    auto *self = static_cast<Wayland *>(data);
    for (auto &known : self->outputs)
      if (known.output == output) known.connector = name ? name : "";
  }
  static void outputDescription(void *, wl_output *, const char *) {}
  static constexpr wl_output_listener outputListener{outputGeometry, outputMode, outputDone, outputScale, outputName, outputDescription};

  static void seatCapabilities(void *data, wl_seat *seat, uint32_t capabilities) {
    auto *self = static_cast<Wayland *>(data);
    const bool hasPointer = capabilities & WL_SEAT_CAPABILITY_POINTER;
    if (hasPointer && !self->pointer) {
      self->pointer = wl_seat_get_pointer(seat);
      wl_pointer_add_listener(self->pointer, pointerListener(), self);
    } else if (!hasPointer && self->pointer) {
      wl_pointer_destroy(self->pointer);
      self->pointer = nullptr;
      self->pointing = false;
    }
  }
  static void seatName(void *, wl_seat *, const char *) {}
  static constexpr wl_seat_listener seatListener{seatCapabilities, seatName};

  // The seat is bound at version 1, so the later pointer events never arrive.
  static void pointerEnter(void *data, wl_pointer *, uint32_t, wl_surface *surface, wl_fixed_t, wl_fixed_t) {
    auto *self = static_cast<Wayland *>(data);
    self->pointing = surface && surface == self->surface;
  }
  static void pointerLeave(void *data, wl_pointer *, uint32_t, wl_surface *) { static_cast<Wayland *>(data)->pointing = false; }
  static void pointerMotion(void *, wl_pointer *, uint32_t, wl_fixed_t, wl_fixed_t) {}
  static void pointerButton(void *data, wl_pointer *, uint32_t, uint32_t, uint32_t button, uint32_t state) {
    auto *self = static_cast<Wayland *>(data);
    if (self->pointing && self->surface && button == leftButton && state == WL_POINTER_BUTTON_STATE_RELEASED && self->onClicked) self->onClicked();
  }
  static void pointerAxis(void *, wl_pointer *, uint32_t, uint32_t, wl_fixed_t) {}
  /** Hosts' headers list different later events, so only the version 1 members are set by name. */
  static const wl_pointer_listener *pointerListener() {
    static const wl_pointer_listener listener = [] {
      wl_pointer_listener events{};
      events.enter = pointerEnter;
      events.leave = pointerLeave;
      events.motion = pointerMotion;
      events.button = pointerButton;
      events.axis = pointerAxis;
      return events;
    }();
    return &listener;
  }

  static void surfaceEnter(void *data, wl_surface *, wl_output *output) {
    auto *self = static_cast<Wayland *>(data);
    self->entered.insert(output);
    self->updateIntegerScale();
  }
  static void surfaceLeave(void *data, wl_surface *, wl_output *output) {
    auto *self = static_cast<Wayland *>(data);
    self->entered.erase(output);
    self->updateIntegerScale();
  }
  static void surfacePreferredScale(void *data, wl_surface *, int32_t factor) {
    auto *self = static_cast<Wayland *>(data);
    self->preferredScale = std::max(1, factor);
    self->updateIntegerScale();
  }
  static void surfacePreferredTransform(void *, wl_surface *, uint32_t) {}
  static constexpr wl_surface_listener surfaceListener{surfaceEnter, surfaceLeave, surfacePreferredScale, surfacePreferredTransform};

  static void preferredFractionalScale(void *data, wp_fractional_scale_v1 *, uint32_t value) {
    auto *self = static_cast<Wayland *>(data);
    const double next = std::max(1., value / 120.);
    if (next == self->scale) return;
    self->scale = next;
    if (self->current) self->render(*self->current);
  }
  static constexpr wp_fractional_scale_v1_listener fractionalListener{preferredFractionalScale};

  static void configure(void *data, zwlr_layer_surface_v1 *layer, uint32_t serial, uint32_t, uint32_t) {
    auto *self = static_cast<Wayland *>(data);
    zwlr_layer_surface_v1_ack_configure(layer, serial);
    self->configured = true;
    if (self->current) self->render(*self->current);
  }
  static void closed(void *data, zwlr_layer_surface_v1 *) {
    auto *self = static_cast<Wayland *>(data);
    self->hide();
    if (self->onClosed) self->onClosed();
  }
  static constexpr zwlr_layer_surface_v1_listener layerListener{configure, closed};

  static void frameDone(void *data, wl_callback *callback, uint32_t) {
    auto *self = static_cast<Wayland *>(data);
    wl_callback_destroy(callback);
    if (self->frameCallback != callback) return;
    self->frameCallback = nullptr;
    if (!self->frameReportsShown || !self->surface) return;
    self->frameReportsShown = false;
    self->presented = true;
    if (self->awaitingPresent) {
      self->awaitingPresent = false;
      if (self->onPresented) self->onPresented();
    }
  }
  static constexpr wl_callback_listener frameListener{frameDone};

  static void bufferReleased(void *data, wl_buffer *) { static_cast<ShmBuffer *>(data)->busy = false; }
  static constexpr wl_buffer_listener bufferListener{bufferReleased};
};

// X11 -------------------------------------------------------------------------------------

int ignoreX11Error(::Display *, XErrorEvent *event) {
  char description[256] = "";
  XGetErrorText(event->display, event->error_code, description, sizeof(description));
  warnOnce("x11-error", std::string("X11 banner request failed: ") + description);
  return 0;
}

class X11 final : public Backend {
public:
  static std::unique_ptr<X11> connect(std::string &problem) {
    std::unique_ptr<X11> result(new X11());
    result->display = XOpenDisplay(nullptr);
    if (!result->display) {
      problem = "No X11 display";
      return nullptr;
    }
    XSetErrorHandler(ignoreX11Error);
    auto *display = result->display;
    const int screen = DefaultScreen(display);
    const std::string manager = "_NET_WM_CM_S" + std::to_string(screen);
    // Without a compositing manager the transparent corners and shadow would draw black.
    if (XGetSelectionOwner(display, XInternAtom(display, manager.c_str(), False)) == 0) {
      problem = "X11 desktop has no compositing manager";
      return nullptr;
    }
    XVisualInfo visual{};
    if (!XMatchVisualInfo(display, screen, 32, TrueColor, &visual)) {
      problem = "X11 display has no transparent visual";
      return nullptr;
    }
    result->visual = visual.visual;
    result->root = RootWindow(display, screen);
    result->colormap = XCreateColormap(display, result->root, visual.visual, AllocNone);
    XSetWindowAttributes attributes{};
    attributes.override_redirect = True;
    attributes.colormap = result->colormap;
    attributes.background_pixel = 0;
    attributes.border_pixel = 0;
    attributes.event_mask = StructureNotifyMask | ExposureMask | ButtonPressMask | ButtonReleaseMask;
    result->window = XCreateWindow(display, result->root, 0, 0, bannerWidth, bannerHeight, 0, 32, InputOutput, visual.visual,
                                   CWOverrideRedirect | CWColormap | CWBackPixel | CWBorderPixel | CWEventMask, &attributes);
    XStoreName(display, result->window, "AcroClip feedback");
    const char *name = "AcroClip feedback";
    XChangeProperty(display, result->window, XInternAtom(display, "_NET_WM_NAME", False), XInternAtom(display, "UTF8_STRING", False), 8,
                    PropModeReplace, reinterpret_cast<const unsigned char *>(name), int(strlen(name)));
    XClassHint hint{const_cast<char *>("acroclip-feedback"), const_cast<char *>("AcroClip")};
    XSetClassHint(display, result->window, &hint);
    XWMHints input{};
    input.flags = InputHint;
    input.input = False;
    XSetWMHints(display, result->window, &input);
    Atom type = XInternAtom(display, "_NET_WM_WINDOW_TYPE_NOTIFICATION", False);
    XChangeProperty(display, result->window, XInternAtom(display, "_NET_WM_WINDOW_TYPE", False), XA_ATOM, 32, PropModeReplace,
                    reinterpret_cast<unsigned char *>(&type), 1);
    Atom state[] = {XInternAtom(display, "_NET_WM_STATE_ABOVE", False), XInternAtom(display, "_NET_WM_STATE_SKIP_TASKBAR", False),
                    XInternAtom(display, "_NET_WM_STATE_SKIP_PAGER", False)};
    XChangeProperty(display, result->window, XInternAtom(display, "_NET_WM_STATE", False), XA_ATOM, 32, PropModeReplace,
                    reinterpret_cast<unsigned char *>(state), 3);
    int shapeEvent = 0, shapeError = 0;
    result->shaped = XShapeQueryExtension(display, &shapeEvent, &shapeError);
    result->hand = XCreateFontCursor(display, XC_hand2);
    XDefineCursor(display, result->window, result->hand);
    result->graphics = XCreateGC(display, result->window, 0, nullptr);
    XFlush(display);
    return result;
  }

  ~X11() override {
    if (!display) return;
    if (graphics) XFreeGC(display, graphics);
    if (hand) XFreeCursor(display, hand);
    if (window) XDestroyWindow(display, window);
    if (colormap) XFreeColormap(display, colormap);
    XCloseDisplay(display);
  }

  int descriptor() override { return ConnectionNumber(display); }
  void prepare() override { XFlush(display); }

  bool dispatch(short events) override {
    if (events & (POLLERR | POLLHUP)) return false;
    while (XPending(display)) {
      XEvent event;
      XNextEvent(display, &event);
      if (event.type == MapNotify && event.xmap.window == window) isMapped = true;
      else if (event.type == UnmapNotify && event.xunmap.window == window) isMapped = false;
      else if (event.type == Expose && event.xexpose.window == window && current && current->visible) render(*current);
      else if (event.type == ButtonRelease && event.xbutton.window == window && event.xbutton.button == Button1 && shown && inCard(event.xbutton.x, event.xbutton.y) &&
               onClicked)
        onClicked();
    }
    return true;
  }

  void show(Banner &banner) override {
    current = &banner;
    // A banner keeps the monitor it appeared on until it hides, so its updates never jump between screens.
    if (!shown) place();
    if (!shown) {
      XMapRaised(display, window);
      shown = true;
    } else XRaiseWindow(display, window);
    XFlush(display);
  }

  void hide() override {
    if (!shown) return;
    shown = false;
    XUnmapWindow(display, window);
    XFlush(display);
  }

  bool mapped() const override { return shown && isMapped; }

  void render(Banner &banner) override {
    if (!shown) return;
    cairo_surface_t *target = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, width, height);
    cairo_t *cr = cairo_create(target);
    cairo_scale(cr, double(width) / bannerWidth, double(height) / bannerHeight);
    banner.draw(cr, banner.now());
    cairo_destroy(cr);
    cairo_surface_flush(target);
    XImage *image = XCreateImage(display, visual, 32, ZPixmap, 0, reinterpret_cast<char *>(cairo_image_surface_get_data(target)), unsigned(width),
                                 unsigned(height), 32, cairo_image_surface_get_stride(target));
    if (image) {
      // An override-redirect window stays on top only until something else is raised.
      XRaiseWindow(display, window);
      XPutImage(display, window, graphics, image, 0, 0, 0, 0, unsigned(width), unsigned(height));
      image->data = nullptr;
      XDestroyImage(image);
    }
    cairo_surface_destroy(target);
    XFlush(display);
  }

  /** Waits for the X server to process the drawing, so "shown" follows real pixels. */
  void sync() { XSync(display, False); }

private:
  X11() = default;
  ::Display *display = nullptr;
  Visual *visual = nullptr;
  Window root = 0, window = 0;
  Colormap colormap = 0;
  GC graphics = nullptr;
  Cursor hand = 0;
  bool shown = false, isMapped = false, shaped = false;
  int width = bannerWidth, height = bannerHeight;

  bool inCard(int x, int y) const {
    const double factor = double(width) / bannerWidth;
    return x >= cardX * factor && x < (cardX + cardWidth) * factor && y >= cardY * factor && y < (cardY + cardHeight) * factor;
  }
  Banner *current = nullptr;

  /** Xft.dpi carries the desktop's text scale, which GNOME and KDE also set for XWayland. */
  double scale() const {
    const char *resources = XResourceManagerString(display);
    if (!resources) return 1;
    XrmDatabase database = XrmGetStringDatabase(resources);
    char *type = nullptr;
    XrmValue value{};
    double result = 1;
    if (database && XrmGetResource(database, "Xft.dpi", "Xft.Dpi", &type, &value) && value.addr) {
      const double dpi = atof(value.addr);
      if (dpi >= 48 && dpi <= 384) result = dpi / 96;
    }
    if (database) XrmDestroyDatabase(database);
    return result;
  }

  struct Area {
    int x, y, width, height;
  };

  /** The monitor holding what is captured, else the active window like Windows, else the primary one. */
  Area monitor() const {
    Area fallback{0, 0, DisplayWidth(display, DefaultScreen(display)), DisplayHeight(display, DefaultScreen(display))};
    int event = 0, failure = 0, major = 0, minor = 0;
    if (!XRRQueryExtension(display, &event, &failure) || !XRRQueryVersion(display, &major, &minor) || major < 1 || (major == 1 && minor < 5))
      return fallback;
    int count = 0;
    XRRMonitorInfo *monitors = XRRGetMonitors(display, root, True, &count);
    if (!monitors || count <= 0) {
      if (monitors) XRRFreeMonitors(monitors);
      return fallback;
    }
    int chosen = 0;
    for (int index = 0; index < count; index++)
      if (monitors[index].primary) chosen = index;
    int x = 0, y = 0;
    const Banner::Target *target = current ? &current->target : nullptr;
    bool located = false;
    if (target && !target->window.empty()) located = windowCenter(Window(std::strtoul(target->window.c_str(), nullptr, 10)), x, y);
    if (!located && target && target->bounded) {
      x = target->x + target->width / 2;
      y = target->y + target->height / 2;
      located = true;
    }
    if (located || activeCenter(x, y))
      for (int index = 0; index < count; index++) {
        const auto &item = monitors[index];
        if (x >= item.x && x < item.x + item.width && y >= item.y && y < item.y + item.height) chosen = index;
      }
    const Area result{monitors[chosen].x, monitors[chosen].y, monitors[chosen].width, monitors[chosen].height};
    XRRFreeMonitors(monitors);
    return result;
  }

  bool activeCenter(int &x, int &y) const {
    Atom type = 0;
    int format = 0;
    unsigned long items = 0, after = 0;
    unsigned char *data = nullptr;
    if (XGetWindowProperty(display, root, XInternAtom(display, "_NET_ACTIVE_WINDOW", False), 0, 1, False, XA_WINDOW, &type, &format, &items, &after, &data) !=
            Success ||
        !data || items != 1 || format != 32) {
      if (data) XFree(data);
      return false;
    }
    const Window active = Window(*reinterpret_cast<unsigned long *>(data));
    XFree(data);
    return windowCenter(active, x, y);
  }

  bool windowCenter(Window active, int &x, int &y) const {
    XWindowAttributes attributes{};
    Window child = 0;
    if (!active || !XGetWindowAttributes(display, active, &attributes) ||
        !XTranslateCoordinates(display, active, root, attributes.width / 2, attributes.height / 2, &x, &y, &child))
      return false;
    return true;
  }

  /** The top of the work area, so the banner clears a top panel like it does the Windows taskbar. */
  int workTop(const Area &area) const {
    Atom type = 0;
    int format = 0;
    unsigned long items = 0, after = 0;
    unsigned char *data = nullptr;
    int top = area.y;
    if (XGetWindowProperty(display, root, XInternAtom(display, "_NET_WORKAREA", False), 0, 4, False, XA_CARDINAL, &type, &format, &items, &after, &data) ==
            Success &&
        data && items >= 4 && format == 32) {
      const auto *values = reinterpret_cast<unsigned long *>(data);
      const int workY = int(values[1]);
      if (workY > area.y && workY < area.y + area.height / 2) top = workY;
    }
    if (data) XFree(data);
    return top;
  }

  void place() {
    const double factor = scale();
    width = int(std::lround(bannerWidth * factor));
    height = int(std::lround(bannerHeight * factor));
    const Area area = monitor();
    XMoveResizeWindow(display, window, area.x + area.width - width, workTop(area) + int(std::lround(topMargin * factor)), unsigned(width), unsigned(height));
    // The shadow lets clicks through to whatever is underneath.
    if (shaped) {
      XRectangle card{short(std::lround(cardX * factor)), short(std::lround(cardY * factor)), static_cast<unsigned short>(std::lround(cardWidth * factor)),
                      static_cast<unsigned short>(std::lround(cardHeight * factor))};
      XShapeCombineRectangles(display, window, ShapeInput, 0, 0, &card, 1, ShapeSet, Unsorted);
    }
  }
};

// Helper ----------------------------------------------------------------------------------

class Helper {
public:
  explicit Helper(std::unique_ptr<Backend> output) : display(std::move(output)) {
    display->onClicked = [this] {
      if (!banner.visible) return;
      const std::string id = banner.messageID;
      hide();
      emit("clicked", id);
      emit("hidden", id);
    };
    if (auto *wayland = dynamic_cast<Wayland *>(display.get())) {
      wayland->onPresented = [this] { acknowledge(); };
      wayland->onClosed = [this] {
        if (!banner.visible) return;
        banner.visible = false;
        emit("hidden", banner.messageID);
      };
    }
  }

  int run() {
    double nextFrame = 0;
    for (;;) {
      display->prepare();
      int timeout = -1;
      if (banner.visible) {
        const double now = monotonic();
        if (busy(now)) {
          if (nextFrame <= now) nextFrame = now + (banner.animate ? 16 : 100);
        } else nextFrame = std::max(now, banner.started + banner.lifetime - (banner.animate ? 260 : 0));
        timeout = int(std::ceil(nextFrame - now));
      }
      pollfd ready[2] = {{STDIN_FILENO, POLLIN, 0}, {display->descriptor(), POLLIN, 0}};
      const int result = poll(ready, 2, timeout);
      if (result < 0 && errno != EINTR) {
        display->dispatch(0);
        return 1;
      }
      if (!display->dispatch(result > 0 ? ready[1].revents : 0)) {
        warnOnce("display", "Banner display connection closed");
        return 1;
      }
      if (result > 0 && ready[0].revents) {
        if (!readInput()) return 0;
      }
      if (banner.visible && monotonic() >= nextFrame - 1) {
        nextFrame += banner.animate ? 16 : 100;
        tick();
      }
      if (!banner.visible) nextFrame = 0;
    }
  }

private:
  std::unique_ptr<Backend> display;
  Banner banner;
  std::string input;
  bool shownReported = false;
  /** The last frame drawn was still moving, so the resting frame has not been drawn yet. */
  bool frameOwed = false;

  /** Whether the loop must keep waking at the frame rate rather than when the banner leaves. */
  bool busy(double at) const { return frameOwed || !shownReported || banner.moving(at); }

  bool readInput() {
    char chunk[65536];
    const ssize_t length = read(STDIN_FILENO, chunk, sizeof(chunk));
    if (length < 0) return errno == EINTR || errno == EAGAIN;
    if (length == 0) return false;
    input.append(chunk, size_t(length));
    size_t start = 0;
    for (size_t end; (end = input.find('\n', start)) != std::string::npos; start = end + 1)
      if (!handle(input.substr(start, end - start))) return false;
    input.erase(0, start);
    return input.size() <= 8 * 1024 * 1024;
  }

  /** Handles one request. Returns false when the app asks the helper to exit. */
  bool handle(const std::string &line) {
    std::string request;
    try {
      const json data = json::parse(line);
      if (!data.is_object()) throw std::runtime_error("Request must be an object");
      const std::string action = text(data, "action");
      if (action == "exit") return false;
      if (action == "metrics") {
        metrics();
        return true;
      }
      const auto id = data.find("id");
      if (id != data.end() && !id->is_string()) throw std::runtime_error("Request ID must be a string");
      request = id == data.end() ? "" : id->get<std::string>();
      // Linux feedback sounds play from the app. A sound here would play twice.
      if (data.contains("visual") && data["visual"].is_boolean() && !data["visual"].get<bool>()) {
        if (!flag(data, "preserveBanner")) hide();
        return true;
      }
      banner.apply(data, request);
      banner.animate = animationsEnabled();
      shownReported = false;
      display->show(banner);
      display->render(banner);
      frameOwed = true;
    } catch (const std::exception &failure) {
      warnOnce(std::string("request:") + failure.what(), failure.what());
      emit("failed", request);
    }
    return true;
  }

  void hide() {
    banner.visible = false;
    display->hide();
  }

  void tick() {
    if (!banner.saving && banner.now() - banner.started >= banner.lifetime) {
      hide();
      emit("hidden", banner.messageID);
      return;
    }
    const bool motion = banner.moving(banner.now());
    if (motion || frameOwed) display->render(banner);
    frameOwed = motion;
    if (auto *x11 = dynamic_cast<X11 *>(display.get()); x11 && !shownReported && banner.settled(banner.now()) && x11->mapped()) {
      x11->sync();
      acknowledge();
    }
  }

  void acknowledge() {
    if (shownReported || !banner.visible || !display->mapped()) return;
    shownReported = true;
    emit(json{{"event", "shown"}, {"id", banner.messageID}, {"visible", true}});
  }

  void metrics() {
    long pages = 0, resident = 0;
    if (FILE *statm = fopen("/proc/self/statm", "r")) {
      if (fscanf(statm, "%ld %ld", &pages, &resident) != 2) resident = 0;
      fclose(statm);
    }
    rusage usage{};
    getrusage(RUSAGE_SELF, &usage);
    const double cpu = double(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) + double(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1e6;
    const double at = banner.now();
    emit(json{{"event", "metrics"},
              {"memory", resident * sysconf(_SC_PAGESIZE)},
              {"cpuSeconds", cpu},
              {"imageScale", banner.confirmationScale(at)},
              {"textOpacity", banner.textFrame(at).opacity},
              {"visible", banner.visible && display->mapped()},
              {"backgroundOffset", banner.currentBackground},
              {"contentOffset", banner.currentContent}});
  }
};

/** Draws the real banner to PNG without a window, like the Windows --render-proof. */
int renderProofs() {
  char *raw = nullptr;
  size_t capacity = 0;
  ssize_t length;
  while ((length = getline(&raw, &capacity, stdin)) > 0) {
    std::string line(raw, size_t(length));
    if (line.find_first_not_of(" \t\r\n") == std::string::npos) continue;
    try {
      const json value = json::parse(line);
      Banner banner;
      banner.renderOnly = true;
      banner.animate = value.contains("elapsedMs");
      const double base = 10000000;
      banner.clock = base;
      banner.visible = true;
      banner.error = flag(value, "error");
      banner.saving = flag(value, "saving");
      banner.lifetime = number(value, "lifetimeMs", banner.error ? 6500 : 3200);
      banner.title = validText(value.value("message", std::string("Clip saved")));
      banner.detail = validText(value.value("detail", std::string("AcroClip")));
      banner.entered = base - number(value, "elapsedMs", 1000);
      banner.started = base - number(value, "completionAgeMs", number(value, "elapsedMs", 1000));
      banner.completing = flag(value, "completed");
      banner.confirmedAt = banner.started;
      banner.imageFromScale = number(value, "imageFromScale", 1);
      banner.recordPulseAt = flag(value, "pulse") ? banner.started : 0;
      banner.spinningAt = base - number(value, "spinningAgeMs", number(value, "elapsedMs", 1000));
      banner.refreshedAt = value.contains("refreshAgeMs") ? base - number(value, "refreshAgeMs", 0) : 0;
      banner.refreshFrom = number(value, "refreshFrom", 0);
      banner.textTransition = value.contains("previousMessage");
      banner.previousTitle = validText(value.value("previousMessage", std::string()));
      banner.previousDetail = validText(value.value("previousDetail", std::string()));
      banner.textChangedAt = base - number(value, "textAgeMs", 1000);
      banner.status = text(value, "recordingStatus");
      banner.icon = flag(value, "artworkIcon");
      banner.setArtwork(banner.status.empty() ? text(value, "artwork") : "");
      const double scale = number(value, "scale", 1);
      const int width = int(bannerWidth * scale), height = int(bannerHeight * scale);
      cairo_surface_t *target = cairo_image_surface_create(CAIRO_FORMAT_ARGB32, width, height);
      cairo_t *cr = cairo_create(target);
      cairo_scale(cr, scale, scale);
      banner.draw(cr, banner.now());
      cairo_destroy(cr);
      const cairo_status_t written = cairo_surface_write_to_png(target, value.at("proofPath").get<std::string>().c_str());
      cairo_surface_destroy(target);
      if (written != CAIRO_STATUS_SUCCESS) throw std::runtime_error(cairo_status_to_string(written));
    } catch (const std::exception &failure) {
      fprintf(stderr, "%s\n", failure.what());
      free(raw);
      return 1;
    }
  }
  free(raw);
  return 0;
}

/**
 * Loads the fonts before anything else draws. Fontconfig prints each configuration directive it
 * can't parse straight to stderr, and the bundled one can be older than the host's configuration,
 * which would put dozens of lines in the app log on every start.
 */
void loadFonts() {
  fflush(stderr);
  const int saved = dup(STDERR_FILENO);
  const int sink = open("/dev/null", O_WRONLY | O_CLOEXEC);
  if (saved >= 0 && sink >= 0) dup2(sink, STDERR_FILENO);
  if (sink >= 0) close(sink);
  PangoFontMap *fonts = pango_cairo_font_map_get_default();
  PangoContext *context = pango_font_map_create_context(fonts);
  PangoFontDescription *description = pango_font_description_from_string("Sans Bold 17px");
  if (PangoFont *font = pango_font_map_load_font(fonts, context, description)) g_object_unref(font);
  pango_font_description_free(description);
  g_object_unref(context);
  fflush(stderr);
  if (saved >= 0) {
    dup2(saved, STDERR_FILENO);
    close(saved);
  }
}

/** GLib's own diagnostics, such as a missing settings backend, are not feedback failures. */
GLogWriterOutput quietGLib(GLogLevelFlags level, const GLogField *fields, gsize count, gpointer) {
  if (!(level & (G_LOG_LEVEL_ERROR | G_LOG_LEVEL_CRITICAL))) return G_LOG_WRITER_HANDLED;
  for (gsize index = 0; index < count; index++)
    if (std::string(fields[index].key) == "MESSAGE" && fields[index].length < 0) {
      const std::string message = static_cast<const char *>(fields[index].value);
      warnOnce("glib:" + message, message);
    }
  return G_LOG_WRITER_HANDLED;
}
} // namespace

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  g_log_set_writer_func(quietGLib, nullptr, nullptr);
  if (argc == 2 && std::string(argv[1]) == "--global-shortcuts") return runShortcuts();
  if (argc == 2 && std::string(argv[1]) == "--function-keys") return printFunctionKeys();
  loadFonts();
  for (int index = 1; index < argc; index++)
    if (std::string(argv[index]) == "--render-proof") return renderProofs();
  std::string problem;
  std::unique_ptr<Backend> display;
  const char *backend = getenv("GDK_BACKEND");
  const bool forceX11 = backend && std::string(backend) == "x11";
  if (!forceX11 && getenv("WAYLAND_DISPLAY") && *getenv("WAYLAND_DISPLAY")) display = Wayland::connect(problem);
  // A Wayland compositor without layer-shell may still run XWayland, which can place the banner.
  if (!display && getenv("DISPLAY") && *getenv("DISPLAY")) {
    std::string x11Problem;
    display = X11::connect(x11Problem);
    if (!display) problem = problem.empty() ? x11Problem : problem + "; " + x11Problem;
  }
  if (!display) {
    if (problem.empty()) problem = "No Wayland or X11 display";
    // Exit code 3 tells the app to stay on system notifications instead of restarting the helper.
    fprintf(stderr, "Banners unavailable on this desktop: %s\n", problem.c_str());
    emit(json{{"event", "unavailable"}, {"reason", problem}});
    return 3;
  }
  return Helper(std::move(display)).run();
}
