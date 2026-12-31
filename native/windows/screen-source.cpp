// SPDX-License-Identifier: GPL-2.0-or-later
// Drawing follows OBS Studio's win-capture/duplicator-monitor-capture.c, Copyright Lain Bailey.
#include "screen-source.hpp"
#include "frame-batching.hpp"
#include "graphics-grab.hpp"
#include "screen-pixels.hpp"
#include "screen-state.hpp"
#include <util/platform.h>
#include <d3d11.h>
#include <dxgi1_5.h>
#include <wrl/client.h>
#include <algorithm>
#include <array>
#include <atomic>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <vector>
extern "C" {
#include "../vendor/win-capture/cursor-capture.h"
}

namespace acroclip::windows {
namespace {
using Microsoft::WRL::ComPtr;
constexpr uint64_t millisecond = 1000000;
// A display mode change takes the picture away for about a second. Showing the last one meanwhile keeps the clip and its sound in one piece.
constexpr uint64_t holdFor = 1500 * millisecond;
constexpr uint64_t noticeHoldAfter = 250 * millisecond, emptyLimit = 500 * millisecond, firstPictureWithin = 50 * millisecond, doubtfulFor = 100 * millisecond, settledAfter = 10000 * millisecond;
constexpr uint64_t desktopLimit = 1200 * millisecond, blackLimit = 400 * millisecond, ownershipEvery = 100 * millisecond;
constexpr uint64_t calmAfter = 2000 * millisecond, brightnessEvery = 5000 * millisecond;
constexpr uint64_t retryAtLeast = 30 * millisecond, retryAtMost = 500 * millisecond;

struct Graphics {
  Graphics() { obs_enter_graphics(); }
  ~Graphics() { obs_leave_graphics(); }
};
ComPtr<ID3D11DeviceContext> contextOf(ID3D11Texture2D *texture) {
  ComPtr<ID3D11Device> device;
  ComPtr<ID3D11DeviceContext> context;
  texture->GetDevice(&device);
  device->GetImmediateContext(&context);
  return context;
}
D3D11_TEXTURE2D_DESC shapeOf(ID3D11Texture2D *texture) {
  D3D11_TEXTURE2D_DESC shape{};
  texture->GetDesc(&shape);
  return shape;
}

// A picture is read when its frame is submitted, and has to last until the graphics card is done with that.
int picturesHeld() { return framesPerSubmission() == 1 ? 1 : framesPerSubmission() + 2; }

// Battery laptops with two graphics cards get repeated frames from graphics capture.
bool canGrab() {
  if (const char *choice = std::getenv("ACROCLIP_NATIVE_TEST_SCREEN_GRAB"); choice && std::string(choice) == "duplication") return false;
  if (!GraphicsGrab::supported()) return false;
  SYSTEM_POWER_STATUS power{};
  Graphics graphics;
  return !(GetSystemPowerStatus(&power) && power.BatteryFlag < 128 && gs_get_adapter_count() >= 2);
}

// Remembers a few pixel rows of the last seconds before a game took the screen.
class DesktopMemory {
public:
  using Rows = std::vector<uint32_t>;
  void follow(ID3D11Texture2D *texture, uint64_t now, HMONITOR monitor) {
    if (now - followedAt < followEvery) return;
    followedAt = now;
    if (staged) {
      auto rows = read();
      gameOwns = exclusivelyOwned(monitor);
      if (!gameOwns) remember(std::move(rows));
    }
    staged = stage(texture);
  }
  void learnLast(ID3D11Texture2D *texture) {
    if (!gameOwns) remember(rowsOf(texture));
    gameOwns = true;
  }
  Rows rowsOf(ID3D11Texture2D *texture) {
    staged = false;
    return stage(texture) ? read() : Rows{};
  }
  bool knows(const Rows &shown) const {
    return std::any_of(seen.begin(), seen.end(), [&](const Rows &rows) { return !rows.empty() && rows.size() == shown.size() && same(rows, shown); });
  }
  // A game that changes the resolution also lays the desktop out anew. It gives itself away by coming back now and then between different pictures.
  bool cameBack(const Rows &shown) {
    Rows sample;
    for (std::size_t i = 0; i < shown.size(); i += sampleEvery) sample.push_back(shown[i]);
    const auto alike = [&](const Rows &earlier) { return earlier.size() == sample.size() && telling(earlier) && same(earlier, sample); };
    const auto times = recent.empty() || alike(recent.back()) ? 0 : std::size_t(std::count_if(recent.begin(), recent.end(), alike));
    if (times && times * 5 < recent.size()) {
      remember(shown);
      return true;
    }
    recent.push_back(std::move(sample));
    if (recent.size() > recentLimit) recent.pop_front();
    return false;
  }
  static bool black(const Rows &rows) { return !rows.empty() && std::none_of(rows.begin(), rows.end(), lit); }
  void forget() {
    for (auto &rows : seen) rows.clear();
    recent.clear();
  }
  void release() {
    surface.Reset();
    staged = false;
  }

private:
  static constexpr UINT rowCount = 8;
  static constexpr std::size_t sampleEvery = 5, recentLimit = 120;
  static constexpr uint64_t followEvery = 1000 * millisecond;
  void remember(Rows rows) {
    if (!telling(rows)) return;
    seen[next] = std::move(rows);
    next = (next + 1) % seen.size();
  }
  static int channel(uint32_t pixel, int index) { return int(pixel >> (index * 8) & 0xFF); }
  static bool lit(uint32_t pixel) { return std::max({channel(pixel, 0), channel(pixel, 1), channel(pixel, 2)}) > 40; }
  // Dark themes light up only a few pixels in a thousand.
  static bool telling(const Rows &rows) { return std::size_t(std::count_if(rows.begin(), rows.end(), lit)) * 200 >= rows.size() && !rows.empty(); }
  static bool same(const Rows &known, const Rows &shown) {
    std::size_t compared = 0, equal = 0;
    for (std::size_t i = 0; i < known.size(); ++i) {
      if (!lit(known[i])) continue;
      ++compared;
      bool close = true;
      for (int index = 0; index < 3; ++index) close &= std::abs(channel(known[i], index) - channel(shown[i], index)) < 4;
      equal += close;
    }
    return equal * 10 >= compared * 9;
  }
  bool stage(ID3D11Texture2D *texture) {
    const auto shape = shapeOf(texture);
    const DXGI_FORMAT format = comparable(shape.Format);
    if (format == DXGI_FORMAT_UNKNOWN || shape.Height < rowCount) return false;
    if (!surface || shapeOf(surface.Get()).Width != shape.Width || shapeOf(surface.Get()).Format != format) {
      const CD3D11_TEXTURE2D_DESC wanted(format, shape.Width, rowCount, 1, 1, 0, D3D11_USAGE_STAGING, D3D11_CPU_ACCESS_READ);
      ComPtr<ID3D11Device> device;
      texture->GetDevice(&device);
      surface.Reset();
      if (FAILED(device->CreateTexture2D(&wanted, nullptr, &surface))) return false;
    }
    const auto context = contextOf(texture);
    for (UINT row = 0; row < rowCount; ++row) {
      const UINT top = shape.Height * (2 * row + 1) / (2 * rowCount);
      const D3D11_BOX box{0, top, 0, shape.Width, top + 1, 1};
      context->CopySubresourceRegion(surface.Get(), 0, 0, row, 0, texture, 0, &box);
    }
    return true;
  }
  Rows read() {
    Rows rows;
    const auto context = contextOf(surface.Get());
    D3D11_MAPPED_SUBRESOURCE mapped{};
    if (FAILED(context->Map(surface.Get(), 0, D3D11_MAP_READ, 0, &mapped))) return rows;
    const auto shape = shapeOf(surface.Get());
    const std::size_t wide = shape.Width;
    rows.resize(wide * rowCount);
    for (std::size_t row = 0; row < rowCount; ++row) toBgra(shape.Format, static_cast<const uint8_t *>(mapped.pData) + row * mapped.RowPitch, rows.data() + row * wide, wide);
    context->Unmap(surface.Get(), 0);
    return rows;
  }
  ComPtr<ID3D11Texture2D> surface;
  std::array<Rows, 3> seen;
  std::deque<Rows> recent;
  std::size_t next = 0;
  uint64_t followedAt = 0;
  bool staged = false, gameOwns = true;
};

class ScreenSource {
public:
  ScreenSource(obs_data_t *settings, obs_source_t *source) : source(source) {
    update(settings);
    Graphics graphics;
    const gs_device_loss callbacks{[](void *data) {
      auto *lost = static_cast<ScreenSource *>(data);
      lost->releaseDevice();
      lost->idle.Reset();
    }, [](void *, void *) {}, this};
    gs_register_loss_callbacks(&callbacks);
  }
  ~ScreenSource() {
    useGraphicsCapture(nullptr);
    Graphics graphics;
    gs_unregister_loss_callbacks(this);
    close();
  }
  void update(obs_data_t *settings) {
    identity = obs_data_get_string(settings, "monitor_id");
    method = ScreenMethod(obs_data_get_int(settings, "method"));
    monitor = nullptr;
    exclusive = false;
    ownershipChecked = 0;
    useGraphicsCapture(method == ScreenMethod::graphics ? settings : nullptr);
    const bool able = method == ScreenMethod::duplication && canGrab();
    // Making a device takes about two frames, so it's done here instead of while recording.
    if (able && !idle) try {
      ComPtr<ID3D11Device> device;
      {
        Graphics graphics;
        device = static_cast<ID3D11Device *>(gs_get_device_obj());
      }
      idle = GraphicsGrab::makeDevice(device.Get());
    } catch (...) {
    }
    Graphics graphics;
    // The recorder opens a screen again when its picture is missing or black, so whatever delivered that isn't trusted twice.
    if (grabbing) ++grabFailures;
    mayGrab = able && grabFailures < 2;
    close();
  }
  void tick() {
    const uint64_t now = os_gettime_ns();
    if (method == ScreenMethod::graphics) {
      if (now - ownershipChecked < ownershipEvery) return;
      ownershipChecked = now;
      if (!monitor) monitor = monitorHandle(identity);
      exclusive = exclusivelyOwned(monitor);
      return;
    }
    Graphics graphics;
    if (!obs_source_showing(source)) {
      close();
      return;
    }
    const bool kept = grabbed(now);
    if (kept && picturesKept > 1) frameStaysReadable();
    if (kept || acquire(now)) pictureAt = now;
    else if (width && now - pictureAt > holdFor) forget();
    holding = !width || now - pictureAt > noticeHoldAfter;
    cursor_capture(&cursor);
  }
  void render() {
    if (child) {
      if (!exclusive) obs_source_video_render(child);
    } else if (picture && width && height) draw();
  }
  uint32_t shownWidth() const {
    std::lock_guard<std::mutex> lock(childMutex);
    if (child) return exclusive ? 0 : obs_source_get_width(child);
    return rotation % 180 ? height : width;
  }
  uint32_t shownHeight() const {
    std::lock_guard<std::mutex> lock(childMutex);
    if (child) return exclusive ? 0 : obs_source_get_height(child);
    return rotation % 180 ? width : height;
  }
  void eachChild(obs_source_enum_proc_t visit, void *parameter) {
    if (child) visit(source, child, parameter);
  }
  ScreenSourceReport report() const { return {losses, refusals, strays, method == ScreenMethod::duplication && holding, refusal, grabbing}; }

private:
  // Graphics capture takes over once duplication has shown an ordinary desktop for a while, and hands back as soon as anything changes, because only duplication shows a game in exclusive fullscreen and reports a covered screen.
  bool grabbed(uint64_t now) {
    if (!mayGrab || (!grab && (!accepted || now - openedAt < calmAfter || now - troubleAt < calmAfter || (lossAt && now - lossAt < settledAfter)))) return false;
    if (now - calmChecked >= ownershipEvery) {
      calmChecked = now;
      if (!calm(now)) {
        troubleAt = now;
        if (grab) handBack(now);
        return false;
      }
    }
    try {
      if (!grab) {
        grabHdr = gs_is_monitor_hdr(monitor);
        hdrChecked = grabbedAt = now;
        if (!idle) idle = GraphicsGrab::makeDevice(static_cast<ID3D11Device *>(gs_get_device_obj()));
        picturesKept = picturesHeld();
        grab = std::make_unique<GraphicsGrab>(static_cast<ID3D11Device *>(gs_get_device_obj()), idle.Get(), monitor, grabHdr, picturesKept);
      }
      const auto frame = grab->newest();
      if (grab->ended()) {
        troubleAt = now;
        handBack(now);
        return false;
      }
      if (frame && keep(frame.Get(), true)) {
        desktop.follow(frame.Get(), now, monitor);
        if (!grabbing) blog(LOG_INFO, "The screen is captured with graphics capture");
        grabbing = true;
        duplication.Reset();
      }
      if (!grabbing && now - grabbedAt > emptyLimit) throw std::runtime_error("no picture came");
    } catch (...) {
      blog(LOG_WARNING, "Graphics capture of the screen failed. Desktop duplication stays in use");
      mayGrab = false;
      handBack(now);
      return false;
    }
    return grabbing;
  }
  bool calm(uint64_t now) {
    if (exclusivelyOwned(monitor) || desktopCovered()) return false;
    MONITORINFO info{};
    info.cbSize = sizeof(info);
    if (!GetMonitorInfoW(monitor, &info) || !EqualRect(&info.rcMonitor, &place.DesktopCoordinates)) return false;
    if (!grab || now - hdrChecked < brightnessEvery) return true;
    hdrChecked = now;
    return gs_is_monitor_hdr(monitor) == grabHdr;
  }
  void handBack(uint64_t now) {
    if (grabbing) {
      if (picture && width) desktop.learnLast(static_cast<ID3D11Texture2D *>(gs_texture_get_obj(picture)));
      lossAt = now;
      duplication.Reset();
      retryAt = 0;
      blog(LOG_INFO, "The screen is captured with desktop duplication again");
    }
    grabbing = false;
    grab.reset();
  }
  // A game in exclusive fullscreen can end the duplication after every frame it shows, and each new one starts with the current picture.
  bool acquire(uint64_t now) {
    const uint64_t patience = obs_get_frame_interval_ns() * 3 / 5;
    for (uint64_t at = now; at - now <= patience; at = os_gettime_ns()) {
      if (!duplication && !open(at)) return false;
      const bool interrupted = lossAt && at - lossAt < settledAfter;
      // The first picture comes with the next refresh and the game can end it with the one after, so once per recorded frame is too rare.
      const bool wait = !accepted && interrupted && at - openedAt < firstPictureWithin;
      // Reading pixels back can wait for the game's own drawing, so a duplication that lasts is trusted.
      const bool doubtful = interrupted && at - openedAt < doubtfulFor;
      DXGI_OUTDUPL_FRAME_INFO info{};
      ComPtr<IDXGIResource> resource;
      const HRESULT result = duplication->AcquireNextFrame(wait ? UINT((patience - (at - now)) / millisecond) : 0, &info, &resource);
      if (result == DXGI_ERROR_WAIT_TIMEOUT) {
        if (!accepted && at - openedAt > emptyLimit) duplication.Reset();
        return accepted;
      }
      if (FAILED(result)) {
        ++losses;
        if (!interrupted && picture && width) desktop.learnLast(static_cast<ID3D11Texture2D *>(gs_texture_get_obj(picture)));
        lossAt = at;
        duplication.Reset();
        continue;
      }
      ComPtr<ID3D11Texture2D> frame;
      const bool readable = SUCCEEDED(resource.As(&frame));
      const bool strange = readable && doubtful && stray(frame.Get(), at, info.LastPresentTime.QuadPart != 0);
      const bool shown = readable && !strange && keep(frame.Get());
      if (shown && !interrupted) desktop.follow(frame.Get(), at, monitor);
      frame.Reset();
      resource.Reset();
      duplication->ReleaseFrame();
      if (shown) {
        accepted = true;
        strayAt = 0;
      }
      if (accepted) return true;
      // Nobody presented the picture a duplication starts with, so a wrong one says nothing about the next.
      if (!strange || info.LastPresentTime.QuadPart) duplication.Reset();
    }
    return false;
  }
  // Windows sometimes hands a new duplication the desktop behind the game first, or black, with nothing in the frame to tell it apart.
  bool stray(ID3D11Texture2D *frame, uint64_t now, bool presented) {
    // A game in another format makes every duplication start with a blank picture in the game's format, which was never asked for.
    if (!presented && !askedFor(shapeOf(frame).Format) && exclusivelyOwned(monitor)) {
      if (!strayAt) strayAt = now;
      if (now - strayAt < desktopLimit) {
        ++strays;
        return true;
      }
    }
    const auto rows = desktop.rowsOf(frame);
    const bool behind = desktop.knows(rows) || desktop.cameBack(rows);
    const bool black = DesktopMemory::black(rows);
    if (!behind && !(black && !shownBlack)) {
      shownBlack = black;
      return false;
    }
    if (!exclusivelyOwned(monitor)) return false;
    if (!strayAt) strayAt = now;
    if (now - strayAt < (behind || !presented ? desktopLimit : blackLimit)) {
      ++strays;
      return true;
    }
    if (behind) desktop.forget();
    shownBlack = black;
    return false;
  }
  bool open(uint64_t now) {
    if (now < retryAt) return false;
    accepted = false;
    auto output = findOutput();
    if (!output) {
      monitor = monitorHandle(identity);
      output = findOutput();
    }
    HRESULT result = DXGI_ERROR_NOT_FOUND;
    if (output) {
      const auto device = static_cast<ID3D11Device *>(gs_get_device_obj());
      ComPtr<IDXGIOutput5> modern;
      ComPtr<IDXGIOutput1> plain;
      if (SUCCEEDED(output.As(&modern))) result = modern->DuplicateOutput1(device, 0, UINT(screenFormats.size()), screenFormats.data(), &duplication);
      else if (SUCCEEDED(output.As(&plain))) result = plain->DuplicateOutput(device, &duplication);
    }
    openedAt = now;
    if (SUCCEEDED(result) && duplication) return true;
    duplication.Reset();
    refusal = result;
    ++refusals;
    // A refusal can take tens of milliseconds, which would otherwise hold up every frame.
    const uint64_t refusedAt = os_gettime_ns();
    retryAt = refusedAt + std::clamp((refusedAt - now) * 4, retryAtLeast, retryAtMost);
    return false;
  }
  ComPtr<IDXGIOutput> findOutput() {
    ComPtr<IDXGIDevice> device;
    ComPtr<IDXGIAdapter> adapter;
    if (!monitor || FAILED(static_cast<ID3D11Device *>(gs_get_device_obj())->QueryInterface(IID_PPV_ARGS(&device))) || FAILED(device->GetAdapter(&adapter))) return nullptr;
    ComPtr<IDXGIOutput> output;
    for (UINT index = 0; adapter->EnumOutputs(index, output.ReleaseAndGetAddressOf()) == S_OK; ++index) {
      DXGI_OUTPUT_DESC desc{};
      if (FAILED(output->GetDesc(&desc)) || desc.Monitor != monitor) continue;
      place = desc;
      return output;
    }
    return nullptr;
  }
  bool keep(ID3D11Texture2D *frame, bool upright = false) {
    const auto shape = shapeOf(frame);
    if (!picture || kept.Width != shape.Width || kept.Height != shape.Height || kept.Format != shape.Format) {
      const gs_color_format format = shape.Format == DXGI_FORMAT_B8G8R8A8_UNORM       ? GS_BGRA
                                     : shape.Format == DXGI_FORMAT_R8G8B8A8_UNORM     ? GS_RGBA
                                     : shape.Format == DXGI_FORMAT_R16G16B16A16_FLOAT ? GS_RGBA16F
                                                                                      : GS_UNKNOWN;
      gs_texture_destroy(picture);
      picture = format == GS_UNKNOWN ? nullptr : gs_texture_create(shape.Width, shape.Height, format, 1, nullptr, 0);
      kept = shape;
      brightnessAt = 0;
    }
    if (!picture) return false;
    contextOf(frame)->CopyResource(static_cast<ID3D11Texture2D *>(gs_texture_get_obj(picture)), frame);
    if (!accepted && (!brightnessAt || openedAt - brightnessAt > settledAfter)) {
      brightnessAt = openedAt;
      hdr = shape.Format == DXGI_FORMAT_R16G16B16A16_FLOAT && gs_is_monitor_hdr(monitor);
      whiteLevel = hdr ? sdrWhiteLevel(monitor) : 80.f;
    }
    rotation = upright ? 0 : place.Rotation == DXGI_MODE_ROTATION_ROTATE90 ? 90 : place.Rotation == DXGI_MODE_ROTATION_ROTATE180 ? 180 : place.Rotation == DXGI_MODE_ROTATION_ROTATE270 ? 270 : 0;
    width = shape.Width;
    height = shape.Height;
    return true;
  }
  void forget() { width = height = 0; }
  void releaseDevice() {
    grabbing = false;
    grab.reset();
    duplication.Reset();
    desktop.release();
  }
  void close() {
    releaseDevice();
    forget();
    gs_texture_destroy(picture);
    picture = nullptr;
    cursor_data_free(&cursor);
    retryAt = strayAt = 0;
    accepted = holding = false;
  }
  void useGraphicsCapture(obs_data_t *settings) {
    obs_source_t *next = settings ? obs_source_create_private("monitor_capture", "Screen", settings) : nullptr;
    if (next) obs_source_add_active_child(source, next);
    {
      std::lock_guard<std::mutex> lock(childMutex);
      std::swap(child, next);
    }
    if (next) {
      obs_source_remove_active_child(source, next);
      obs_source_release(next);
    }
  }
  void draw() {
    const bool previous = gs_framebuffer_srgb_enabled();
    gs_enable_framebuffer_srgb(true);
    gs_enable_blending(false);
    if (rotation) {
      const float across = rotation == 90 ? float(height) : rotation == 180 ? float(width) : 0.f;
      const float down = rotation == 180 ? float(height) : rotation == 270 ? float(width) : 0.f;
      gs_matrix_push();
      gs_matrix_translate3f(across, down, 0.f);
      gs_matrix_rotaa4f(0.f, 0.f, 1.f, RAD(float(rotation)));
    }
    const bool wide = gs_get_color_space() == GS_CS_709_SCRGB;
    const float target = wide ? obs_get_video_sdr_white_level() : 80.f;
    gs_effect_t *effect = obs_get_base_effect(OBS_EFFECT_OPAQUE);
    gs_effect_set_float(gs_effect_get_param_by_name(effect, "multiplier"), target / whiteLevel);
    gs_effect_set_texture_srgb(gs_effect_get_param_by_name(effect, "image"), picture);
    while (gs_effect_loop(effect, hdr || wide ? "DrawMultiply" : "Draw")) gs_draw_sprite(picture, 0, 0, 0);
    if (rotation) gs_matrix_pop();
    gs_enable_blending(true);
    gs_enable_framebuffer_srgb(previous);
    const RECT &area = place.DesktopCoordinates;
    gs_effect_t *plain = obs_get_base_effect(OBS_EFFECT_DEFAULT);
    while (gs_effect_loop(plain, "Draw")) cursor_draw(&cursor, -area.left, -area.top, long(shownWidth()), long(shownHeight()));
  }

  obs_source_t *source, *child = nullptr;
  mutable std::mutex childMutex;
  std::string identity;
  ScreenMethod method = ScreenMethod::duplication;
  HMONITOR monitor = nullptr;
  ComPtr<IDXGIOutputDuplication> duplication;
  DXGI_OUTPUT_DESC place{};
  gs_texture_t *picture = nullptr;
  D3D11_TEXTURE2D_DESC kept{};
  cursor_data cursor{};
  DesktopMemory desktop;
  std::unique_ptr<GraphicsGrab> grab;
  ComPtr<ID3D11Device> idle;
  bool mayGrab = false, grabHdr = false;
  int grabFailures = 0, picturesKept = 1;
  uint64_t grabbedAt = 0, troubleAt = 0, calmChecked = 0, hdrChecked = 0;
  bool accepted = false, shownBlack = false, hdr = false;
  float whiteLevel = 80.f;
  uint64_t openedAt = 0, retryAt = 0, pictureAt = 0, lossAt = 0, strayAt = 0, ownershipChecked = 0, brightnessAt = 0;
  std::atomic<uint32_t> width{0}, height{0};
  std::atomic<int> rotation{0};
  std::atomic<bool> exclusive{false}, holding{false}, grabbing{false};
  std::atomic<uint64_t> losses{0}, refusals{0}, strays{0};
  std::atomic<long> refusal{0};
};
ScreenSource *self(void *data) { return static_cast<ScreenSource *>(data); }
}

ScreenSourceReport screenSourceReport(obs_source_t *source) {
  return self(obs_obj_get_data(source))->report();
}
void registerScreenSource() {
  obs_source_info info{};
  info.id = screenSourceId;
  info.type = OBS_SOURCE_TYPE_INPUT;
  info.output_flags = OBS_SOURCE_VIDEO | OBS_SOURCE_CUSTOM_DRAW | OBS_SOURCE_DO_NOT_DUPLICATE | OBS_SOURCE_SRGB;
  info.get_name = [](void *) { return "Screen"; };
  info.create = [](obs_data_t *settings, obs_source_t *source) -> void * { return new ScreenSource(settings, source); };
  info.destroy = [](void *data) { delete self(data); };
  info.update = [](void *data, obs_data_t *settings) { self(data)->update(settings); };
  info.video_tick = [](void *data, float) { self(data)->tick(); };
  info.video_render = [](void *data, gs_effect_t *) { self(data)->render(); };
  info.get_width = [](void *data) { return self(data)->shownWidth(); };
  info.get_height = [](void *data) { return self(data)->shownHeight(); };
  info.enum_active_sources = [](void *data, obs_source_enum_proc_t visit, void *parameter) { self(data)->eachChild(visit, parameter); };
  info.video_get_color_space = [](void *, size_t, const gs_color_space *) { return GS_CS_SRGB; };
  obs_register_source(&info);
}
}
