#include <windows.h>
#include <objidl.h>
#include <mmsystem.h>
#include <wincrypt.h>
#include <memory>
#include <vector>
#include <psapi.h>
#include <shellapi.h>
#include <shlobj.h>
#include <shlwapi.h>
#include <shellscalingapi.h>
#include <algorithm>
using std::min;
using std::max;
#include <gdiplus.h>
#include <cmath>
#include <iostream>
#include <optional>
#include <string>
#include <thread>
#include <json.hpp>
#include "../windows/exclusive-fullscreen.hpp"

using json = nlohmann::json;
using namespace Gdiplus;
namespace {
constexpr UINT noticeMessage = WM_APP + 1;
constexpr UINT closeMessage = WM_APP + 2;
constexpr UINT metricsMessage = WM_APP + 3;
constexpr UINT exclusiveMessage = WM_APP + 4;
constexpr UINT releasedMessage = WM_APP + 5;
constexpr UINT focusBackMessage = WM_APP + 6;
constexpr UINT watchMessage = WM_APP + 7;
constexpr UINT takeFocusMessage = WM_APP + 8;
// Timer 1 animates the banner.
constexpr UINT_PTR lockTimer = 2;
constexpr UINT_PTR focusTimer = 3;
// Added to a virtual key for the timer that watches it.
constexpr UINT_PTR keyTimers = 0x100;
HWND window = nullptr;
// In front when AcroClip last asked about it, before its own menu took the focus.
HWND inFront = nullptr;
// Where that window had locked the mouse. Windows lifts the lock with the focus, and many games only lock it again after a click.
std::optional<RECT> mouseLock;
// Until then the focus is still changing hands, which can lift the lock again.
ULONGLONG lockSettlesAt = 0;
// AcroClip's menu, for as long as it still has to get the focus.
HWND focusing = nullptr;
int focusAttempts = 0;
struct WatchedKey {
  int key;
  UINT modifiers;
};
std::vector<WatchedKey> watchedKeys;
std::wstring text, detail, previousText, previousDetail;
std::string artworkData, recordingStatus;
std::string messageID;
bool previousTall = false, textTransition = false;
ULONGLONG textChangedAt = 0, confirmedAt = 0, returningAt = 0, spinningAt = 0, refreshedAt = 0, recordPulseAt = 0;
float textFromOpacity = 1, imageFromScale = 1, refreshFrom = 0;
float currentBackground = 0, currentContent = 0, returnBackground = 0, returnContent = 0;
std::unique_ptr<Bitmap> artwork, thumbnailLayer;
float cachedImageScale = -1, cachedFlash = -1;
bool artworkIcon = false, cachedArtworkIcon = false;
int cachedSampling = 0;
IStream *artworkStream = nullptr;
ULONGLONG entered = 0;
bool completing = false, renderOnly = false, shownReported = false;
HWND foregroundAtNotice = nullptr;
bool error = false, saving = false, tall = false, animate = true;
ULONGLONG started = 0;
int lifetime = 2400;
float scale = 1;
RECT area{};
HMONITOR screen = nullptr;
std::wstring proofPath;

ULONGLONG proofClock = 0;
ULONGLONG animationTime() {
  return renderOnly && proofClock ? proofClock : GetTickCount64();
}

std::wstring wide(const std::string &value) {
  int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                               int(value.size()), nullptr, 0);
  if (!size) return L"AcroClip needs attention";
  std::wstring result(size, L'\0');
  MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(),
                      int(value.size()), result.data(), size);
  return result;
}

double smooth(double value) {
  value = max(0., min(1., value));
  return value * value * (3 - 2 * value);
}
float confirmationScale(ULONGLONG now) {
  if (!completing || !animate) return 1;
  const double age = double(now - confirmedAt);
  if (age < 55.) return imageFromScale + (.9f - imageFromScale) * float(1 - pow(1 - age / 55., 3));
  if (age < 170.) return .9f + .125f * float(smooth((age - 55.) / 115.));
  if (age < 340.) return 1.025f - .025f * float(smooth((age - 170.) / 170.));
  return 1;
}
struct TextFrame {
  std::wstring title, subtitle;
  bool tall;
  float opacity = 1, offset = 0;
};
TextFrame textFrame(ULONGLONG now) {
  if (!textTransition || !animate) return {text, detail, tall};
  const double age = double(now - textChangedAt);
  if (age < 65.) {
    const float progress = float(smooth(age / 65.));
    return {previousText, previousDetail, previousTall, textFromOpacity * (1 - progress), -2 * progress};
  }
  const float progress = float(smooth((age - 65.) / 115.));
  return {text, detail, tall, progress, 3 * (1 - progress)};
}
void changeText(const std::wstring &title, const std::wstring &subtitle, bool nextTall, bool visible, ULONGLONG now) {
  if (visible && (title != text || subtitle != detail || nextTall != tall)) {
    if (!textTransition || now - textChangedAt >= 65) {
      const auto current = textFrame(now);
      previousText = current.title; previousDetail = current.subtitle; previousTall = current.tall;
      textFromOpacity = current.opacity; textChangedAt = now; textTransition = true;
    }
  } else if (!visible) textTransition = false;
  text = title; detail = subtitle; tall = nextTall;
}

void rounded(GraphicsPath &path, float x, float y, float w, float h, float r) {
  path.AddArc(x, y, r * 2, r * 2, 180, 90);
  path.AddArc(x + w - r * 2, y, r * 2, r * 2, 270, 90);
  path.AddArc(x + w - r * 2, y + h - r * 2, r * 2, r * 2, 0, 90);
  path.AddArc(x, y + h - r * 2, r * 2, r * 2, 90, 90);
  path.CloseFigure();
}
void loadArtwork(const std::string &data) {
  if (data == artworkData) return;
  artworkData = data;
  artwork.reset(); thumbnailLayer.reset();
  if (artworkStream) { artworkStream->Release(); artworkStream = nullptr; }
  auto comma = data.find(',');
  if (data.rfind("data:image/", 0) != 0 || comma == std::string::npos) return;
  const auto base64 = data.substr(comma + 1);
  DWORD size = 0;
  if (!CryptStringToBinaryA(base64.c_str(), DWORD(base64.size()), CRYPT_STRING_BASE64, nullptr, &size, nullptr, nullptr) || size > 1024 * 1024) return;
  HGLOBAL memory = GlobalAlloc(GMEM_MOVEABLE, size);
  if (!memory) return;
  auto bytes = static_cast<BYTE *>(GlobalLock(memory));
  const bool decoded = bytes && CryptStringToBinaryA(base64.c_str(), DWORD(base64.size()), CRYPT_STRING_BASE64, bytes, &size, nullptr, nullptr);
  if (bytes) GlobalUnlock(memory);
  if (!decoded || CreateStreamOnHGlobal(memory, TRUE, &artworkStream) != S_OK) { GlobalFree(memory); return; }
  auto image = std::unique_ptr<Bitmap>(Bitmap::FromStream(artworkStream));
  if (image && image->GetLastStatus() == Ok && image->GetWidth() <= 2048 && image->GetHeight() <= 2048) artwork = std::move(image);
}

void drawRecordingStatus(Graphics &g) {
  if (recordPulseAt && animate && recordingStatus == "recording") {
    const float progress = min(1.f, float(animationTime() - recordPulseAt) / 460.f);
    const float radius = 12 + 22 * (1 - pow(1 - progress, 3));
    const float opacity = (1 - progress) * (1 - progress);
    SolidBrush wash(Color(BYTE(22 * opacity), 177, 151, 252));
    Pen ripple(Color(BYTE(140 * opacity), 177, 151, 252), 2.5f);
    g.FillEllipse(&wash, 52 - radius, 52 - radius, radius * 2, radius * 2);
    g.DrawEllipse(&ripple, 52 - radius, 52 - radius, radius * 2, radius * 2);
  }
  const bool failed = recordingStatus == "error", active = recordingStatus == "recording", pending = recordingStatus == "starting", warned = recordingStatus == "warning", update = recordingStatus == "update";
  const Color color = failed ? Color(255, 250, 137, 137) : active ? Color(255, 244, 95, 117) : pending || update ? Color(255, 177, 151, 252) : warned ? Color(255, 247, 178, 77) : Color(255, 162, 159, 169);
  Pen track(Color(60, color.GetR(), color.GetG(), color.GetB()), 2.5f);
  if (warned) {
    GraphicsPath triangle;
    triangle.AddArc(45.5f, 30.5f, 13.f, 13.f, 210.f, 120.f);
    triangle.AddArc(61.f, 57.35f, 13.f, 13.f, 330.f, 120.f);
    triangle.AddArc(30.f, 57.35f, 13.f, 13.f, 90.f, 120.f);
    triangle.CloseFigure();
    g.DrawPath(&track, &triangle);
  } else g.DrawEllipse(&track, 30.f, 30.f, 44.f, 44.f);
  if (pending) {
    Pen arc(color, 2.5f); arc.SetStartCap(LineCapRound); arc.SetEndCap(LineCapRound);
    const float angle = animate ? float(animationTime() - spinningAt) * .28f - 90 : -90;
    g.DrawArc(&arc, 30.f, 30.f, 44.f, 44.f, angle, 250.f);
    SolidBrush dot(color); g.FillEllipse(&dot, 47.f, 47.f, 10.f, 10.f);
  } else if (failed || warned) {
    Pen mark(color, 4.5f); mark.SetStartCap(LineCapRound); mark.SetEndCap(LineCapRound);
    g.DrawLine(&mark, 52.f, 43.f, 52.f, 53.f);
    SolidBrush dot(color); g.FillEllipse(&dot, 49.5f, 58.5f, 5.f, 5.f);
  } else if (active) {
    SolidBrush dot(color); g.FillEllipse(&dot, 41.f, 41.f, 22.f, 22.f);
  } else if (update) {
    Pen line(color, 4); line.SetStartCap(LineCapRound); line.SetEndCap(LineCapRound); line.SetLineJoin(LineJoinRound);
    const PointF head[]{{46.5f, 48.5f}, {52, 54}, {57.5f, 48.5f}};
    g.DrawLine(&line, 52.f, 42.f, 52.f, 54.f); g.DrawLines(&line, head, 3);
    g.DrawLine(&line, 45.f, 61.f, 59.f, 61.f);
  } else if (recordingStatus == "paused") {
    GraphicsPath bars; rounded(bars, 43, 43, 7, 18, 2.5f); rounded(bars, 54, 43, 7, 18, 2.5f);
    SolidBrush ink(color); g.FillPath(&ink, &bars);
  } else {
    GraphicsPath stop; rounded(stop, 43, 43, 18, 18, 4);
    SolidBrush ink(color); g.FillPath(&ink, &stop);
  }
}

void drawThumbnail(Graphics &target, float imageScale, float flash) {
  const int sampling = int(std::ceil(scale * 4));
  const int size = 72 * sampling;
  if (!thumbnailLayer || cachedImageScale != imageScale || cachedFlash != flash || cachedSampling != sampling || cachedArtworkIcon != artworkIcon) {
    thumbnailLayer = std::make_unique<Bitmap>(size, size, PixelFormat32bppPARGB);
    Graphics image(thumbnailLayer.get());
    image.Clear(Color(0, 0, 0, 0));
    image.SetSmoothingMode(SmoothingModeAntiAlias);
    image.SetPixelOffsetMode(PixelOffsetModeHalf);
    image.SetInterpolationMode(InterpolationModeHighQualityBicubic);
    // An even integer span keeps the center fixed through rasterization.
    const int side = int(std::round(32 * imageScale * sampling)) * 2;
    const int inset = (size - side) / 2;
    GraphicsPath tile;
    rounded(tile, float(inset), float(inset), float(side), float(side), 15 * imageScale * sampling);
    SolidBrush background(Color(255, 40, 37, 47));
    image.FillPath(&background, &tile);
    image.SetClip(&tile);
    if (artwork && artworkIcon) {
      const float width = float(artwork->GetWidth()), height = float(artwork->GetHeight());
      const float fit = side * .62f / max(width, height);
      const RectF box(inset + (side - width * fit) / 2, inset + (side - height * fit) / 2, width * fit, height * fit);
      image.DrawImage(artwork.get(), box, 0.f, 0.f, width, height, UnitPixel);
    } else if (artwork) {
      const float sourceSide = float(min(artwork->GetWidth(), artwork->GetHeight()));
      ImageAttributes edges; edges.SetWrapMode(WrapModeTileFlipXY);
      image.DrawImage(artwork.get(), Rect(inset, inset, side, side),
                      (artwork->GetWidth() - sourceSide) / 2, (artwork->GetHeight() - sourceSide) / 2,
                      sourceSide, sourceSide, UnitPixel, &edges);
    }
    if (flash > 0) {
      SolidBrush white(Color(BYTE(255 * flash), 255, 255, 255));
      image.FillPath(&white, &tile);
    }
    cachedImageScale = imageScale; cachedFlash = flash; cachedSampling = sampling; cachedArtworkIcon = artworkIcon;
  }
  const auto saved = target.Save();
  target.SetInterpolationMode(InterpolationModeHighQualityBicubic);
  ImageAttributes edges; edges.SetWrapMode(WrapModeTileFlipXY);
  target.DrawImage(thumbnailLayer.get(), RectF(16, 16, 72, 72), 0.f, 0.f, float(size), float(size), UnitPixel, &edges);
  target.Restore(saved);
}

void paint() {
  const int width = int(420 * scale), height = int(128 * scale);
  BITMAPINFO info{};
  info.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
  info.bmiHeader.biWidth = width;
  info.bmiHeader.biHeight = -height;
  info.bmiHeader.biPlanes = 1;
  info.bmiHeader.biBitCount = 32;
  void *pixels = nullptr;
  HDC dc = CreateCompatibleDC(nullptr);
  HBITMAP dib = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &pixels, nullptr, 0);
  if (!dib || !pixels) { if (dib) DeleteObject(dib); DeleteDC(dc); return; }
  auto previous = SelectObject(dc, dib);
  const double age = double(animationTime() - started);
  const double entryAge = double(animationTime() - entered);
  const double leave = animate && !saving ? max(0., min(1., (age - lifetime + 260.) / 260.)) : 0.;
  const double progress = max(0., min(1., entryAge / 280.));
  const double remaining = 1 - progress;
  const double backgroundRest = 1.6 * pow(remaining, 3) - .6 * pow(remaining, 2);
  const double seconds = entryAge / 1000.;
  const double contentRest = entryAge >= 480. ? 0. : exp(-14 * seconds) * (cos(18 * seconds) + (14. / 18.) * sin(18 * seconds));
  const double returnRest = returningAt ? 1 - smooth(double(animationTime() - returningAt) / 160.) : 0.;
  const float backgroundOffset = animate ? float(408 * backgroundRest + 408 * leave * leave * leave + returnBackground * returnRest) : 0.f;
  double contentEntrance = 96 * contentRest;
  if (refreshedAt) {
    const double refreshAge = double(animationTime() - refreshedAt);
    if (refreshAge < 60.) contentEntrance = refreshFrom + (64 - refreshFrom) * smooth(refreshAge / 60.);
    else {
      const double rest = 1 - max(0., min(1., (refreshAge - 60.) / 280.));
      contentEntrance = 64 * (1.6 * pow(rest, 3) - .6 * pow(rest, 2));
    }
  }
  const float contentOffset = animate ? float(contentEntrance + 96 * leave * leave * leave + returnContent * returnRest) : 0.f;
  currentBackground = backgroundOffset; currentContent = contentOffset;
  {
    Bitmap bitmap(width, height, width * 4, PixelFormat32bppPARGB,
                  static_cast<BYTE *>(pixels));
    Graphics g(&bitmap);
    g.Clear(Color(0, 0, 0, 0));
    g.ScaleTransform(scale, scale);
    g.TranslateTransform(12, 12);
    g.SetSmoothingMode(SmoothingModeAntiAlias);
    g.SetTextRenderingHint(TextRenderingHintAntiAlias);
    g.SetPixelOffsetMode(PixelOffsetModeHalf);
    GraphicsPath shape;
    shape.AddArc(8, 8, 40, 40, 180, 90);
    shape.AddLine(28, 8, 408, 8);
    shape.AddLine(408, 8, 408, 96);
    shape.AddLine(408, 96, 28, 96);
    shape.AddArc(8, 56, 40, 40, 90, 90);
    shape.CloseFigure();
    Matrix backgroundMotion;
    backgroundMotion.Translate(backgroundOffset, 0);
    shape.Transform(&backgroundMotion);
    GraphicsPath shadow;
    shadow.AddPath(&shape, FALSE);
    Matrix shadowOffset; shadowOffset.Translate(0, 3); shadow.Transform(&shadowOffset);
    for (int spread = 24; spread >= 4; spread -= 4) {
      Pen softness(Color(8, 0, 0, 0), float(spread));
      softness.SetLineJoin(LineJoinRound);
      g.DrawPath(&softness, &shadow);
    }
    SolidBrush background(Color(255, 17, 17, 19));
    g.FillPath(&background, &shape);
    g.SetClip(&shape);
    g.TranslateTransform(contentOffset, 0);
    if (!recordingStatus.empty()) drawRecordingStatus(g);
    else {
      const double confirmationAge = double(animationTime() - confirmedAt);
      const bool confirming = completing && animate && confirmationAge < 420.;
      const float imageScale = confirmationScale(animationTime());
      float flash = 0;
      if (confirming) {
        flash = confirmationAge < 35. ? .22f * float(confirmationAge / 35.) : .22f * float(exp(-(confirmationAge - 35.) / 65.));
        const float pulse = min(1.f, float(confirmationAge / 420.));
        const float expansion = 14 * (1 - pow(1 - pulse, 3));
        GraphicsPath wave;
        rounded(wave, 20 - expansion, 20 - expansion, 64 + 2 * expansion, 64 + 2 * expansion, 15 + expansion);
        const float opacity = (1 - pulse) * (1 - pulse);
        SolidBrush wash(Color(BYTE(24 * opacity), 177, 151, 252));
        Pen ripple(Color(BYTE(110 * opacity), 177, 151, 252), 2);
        g.FillPath(&wash, &wave); g.DrawPath(&ripple, &wave);
      }
      drawThumbnail(g, imageScale, flash);
      GraphicsPath tile;
      rounded(tile, 20, 20, 64, 64, 15);
      Pen pen(Color(255, 177, 151, 252), 3.5f);
      pen.SetStartCap(LineCapRound); pen.SetEndCap(LineCapRound);
      if (saving) {
        SolidBrush dim(Color(125, 17, 17, 19));
        g.FillPath(&dim, &tile);
        Pen track(Color(85, 235, 228, 255), 3.5f);
        g.DrawEllipse(&track, 31.f, 31.f, 42.f, 42.f);
        float angle = animate ? float(animationTime() - spinningAt) * .28f - 90.f : -90.f;
        g.DrawArc(&pen, 31.f, 31.f, 42.f, 42.f, angle, 265.f);
      }
    }
    FontFamily family(L"Segoe UI");
    Font title(&family, 17, FontStyleBold, UnitPixel);
    Font subtitle(&family, 12, FontStyleRegular, UnitPixel);
    const auto label = textFrame(animationTime());
    StringFormat wrapped;
    wrapped.SetTrimming(StringTrimmingEllipsisCharacter);
    wrapped.SetFormatFlags(StringFormatFlagsLineLimit);
    const auto wraps = [&](const std::wstring &value, bool allowed) {
      if (!allowed) return false;
      RectF box; int lines = 0;
      g.MeasureString(value.c_str(), int(value.size()), &subtitle, RectF(0, 0, 279, 1000), &wrapped, &box, nullptr, &lines);
      return lines > 1;
    };
    const bool twoLines = wraps(label.subtitle, label.tall);
    const bool sameTitle = previousText == text && wraps(previousDetail, previousTall) == wraps(detail, tall);
    const float top = twoLines ? 22.f : 29.f;
    SolidBrush muted(Color(BYTE(255 * label.opacity), 162, 159, 169)), ink(Color(BYTE(255 * (sameTitle ? 1 : label.opacity)), 245, 244, 247));
    StringFormat format;
    format.SetTrimming(StringTrimmingEllipsisCharacter);
    format.SetFormatFlags(StringFormatFlagsNoWrap);
    g.DrawString(label.title.c_str(), int(label.title.size()), &title, RectF(100, top + (sameTitle ? 0 : label.offset), 279, 26), &format, &ink);
    g.DrawString(label.subtitle.c_str(), int(label.subtitle.size()), &subtitle, RectF(100, top + 28 + label.offset, 279, twoLines ? 34.f : 20.f), twoLines ? &wrapped : &format, &muted);
    if (!proofPath.empty() && (renderOnly || !animate || entryAge >= 480.)) {
      const CLSID png{0x557cf406, 0x1a04, 0x11d3, {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
      bitmap.Save(proofPath.c_str(), &png);
      proofPath.clear();
    }
  }
  if (renderOnly) { SelectObject(dc, previous); DeleteObject(dib); DeleteDC(dc); return; }
  POINT destination{area.right - width, area.top + int(8 * scale)};
  SIZE size{width, height}; POINT source{};
  BLENDFUNCTION blend{AC_SRC_OVER, 0, 255, AC_SRC_ALPHA};
  const bool rendered = UpdateLayeredWindow(window, nullptr, &destination, &size, dc, &source, 0, &blend, ULW_ALPHA) != FALSE;
  if (!rendered) {
    std::cout << json({{"event", "failed"}, {"id", messageID}}).dump() << std::endl;
    KillTimer(window, 1); ShowWindow(window, SW_HIDE);
  }
  if (!shownReported && rendered && (!animate || entryAge >= 480.) && IsWindowVisible(window)) {
    shownReported = true;
    DWORD protection = 0;
    BOOL protectedWindow = GetWindowDisplayAffinity(window, &protection);
    std::cout << json({{"event", "shown"}, {"id", messageID}, {"window", uint64_t(reinterpret_cast<uintptr_t>(window))},
                       {"visible", true}, {"protected", protection == 0x11}, {"affinity", protection}, {"affinityRead", bool(protectedWindow)},
                       {"focusPreserved", foregroundAtNotice == GetForegroundWindow()}}).dump() << std::endl;
  }
  SelectObject(dc, previous); DeleteObject(dib); DeleteDC(dc);
}

HMONITOR targetMonitor(const json &input) {
  auto target = input.find("target");
  if (target != input.end() && target->is_object()) {
    if (target->contains("window") && (*target)["window"].is_string()) {
      HWND captured = reinterpret_cast<HWND>(uintptr_t(std::strtoull((*target)["window"].get_ref<const std::string &>().c_str(), nullptr, 10)));
      if (captured && IsWindow(captured)) return MonitorFromWindow(captured, MONITOR_DEFAULTTONEAREST);
    }
    if (target->contains("bounds") && (*target)["bounds"].is_object()) {
      const auto &bounds = (*target)["bounds"];
      const int x = bounds.value("x", 0), y = bounds.value("y", 0);
      RECT rect{x, y, x + std::max(1, bounds.value("width", 1)), y + std::max(1, bounds.value("height", 1))};
      return MonitorFromRect(&rect, MONITOR_DEFAULTTONEAREST);
    }
  }
  return nullptr;
}

// A game in fullscreen covers every other window and minimizes when one takes the focus. Windows can call the screen shared even then, and says a window over the game is visible.
bool fullscreenGame(HMONITOR monitor) {
  if (acroclip::windows::exclusivelyOwned(monitor)) return true;
  QUERY_USER_NOTIFICATION_STATE state{};
  return SUCCEEDED(SHQueryUserNotificationState(&state)) && state == QUNS_RUNNING_D3D_FULL_SCREEN &&
         MonitorFromWindow(GetForegroundWindow(), MONITOR_DEFAULTTONEAREST) == monitor;
}
HMONITOR visibleMonitor(HMONITOR wanted) {
  if (!fullscreenGame(wanted)) return wanted;
  struct Search {
    HMONITOR wanted, found;
  } search{wanted, nullptr};
  EnumDisplayMonitors(
      nullptr, nullptr,
      [](HMONITOR monitor, HDC, LPRECT, LPARAM data) -> BOOL {
        auto *search = reinterpret_cast<Search *>(data);
        if (monitor != search->wanted && !fullscreenGame(monitor)) search->found = monitor;
        return !search->found;
      },
      reinterpret_cast<LPARAM>(&search));
  return search.found ? search.found : wanted;
}

bool mouseShows() {
  CURSORINFO cursor{sizeof(cursor)};
  return GetCursorInfo(&cursor) && (cursor.flags & CURSOR_SHOWING);
}
std::optional<RECT> mouseClip() {
  RECT clip{};
  const int left = GetSystemMetrics(SM_XVIRTUALSCREEN), top = GetSystemMetrics(SM_YVIRTUALSCREEN);
  const RECT everywhere{left, top, left + GetSystemMetrics(SM_CXVIRTUALSCREEN), top + GetSystemMetrics(SM_CYVIRTUALSCREEN)};
  if (!GetClipCursor(&clip) || EqualRect(&clip, &everywhere)) return std::nullopt;
  return clip;
}
// Keeps the mouse locked where the game had it, until the game takes over, loses the focus or shows the mouse, as in its menus.
void holdMouseLock(HWND hwnd) {
  const bool settling = GetTickCount64() < lockSettlesAt;
  const bool front = GetForegroundWindow() == inFront;
  const auto clip = mouseClip();
  const bool ours = clip && mouseLock && EqualRect(&*clip, &*mouseLock);
  if (settling) {
    if (front && !clip) ClipCursor(&*mouseLock);
    return;
  }
  if (front && ours && !mouseShows()) { SetTimer(hwnd, lockTimer, 50, nullptr); return; }
  if (front && ours) ClipCursor(nullptr);
  KillTimer(hwnd, lockTimer);
}

// Windows gives the focus to the app that got the last input, which a watched key doesn't count as. An empty mouse event does, and moves and clicks nothing.
void takeFocus(HWND hwnd) {
  if (!IsWindow(focusing) || GetForegroundWindow() == focusing || focusAttempts++ == 5) { KillTimer(hwnd, focusTimer); return; }
  INPUT nothing{};
  nothing.type = INPUT_MOUSE;
  SendInput(1, &nothing, sizeof(nothing));
  SetForegroundWindow(focusing);
  SetTimer(hwnd, focusTimer, 30, nullptr);
}
// A game can turn off every global shortcut while it's in front. Raw input still reports the keys then, and unlike a hook it can't delay or change them.
void watchKeys(HWND hwnd, std::vector<WatchedKey> keys) {
  watchedKeys = std::move(keys);
  const bool any = !watchedKeys.empty();
  const RAWINPUTDEVICE keyboard{1, 6, DWORD(any ? RIDEV_INPUTSINK : RIDEV_REMOVE), any ? hwnd : nullptr};
  if (!RegisterRawInputDevices(&keyboard, 1, sizeof(keyboard)) && any) std::cerr << "Shortcuts can't be watched in games: error " << GetLastError() << std::endl;
}
// When each modifier went down, by its bit. A quick press can be over before its message is read, so the current state alone isn't enough.
ULONGLONG modifierDownAt[9]{};
bool modifierHeld(UINT bit) {
  const auto down = [](int key) { return (GetAsyncKeyState(key) & 0x8000) != 0; };
  const bool now = bit == MOD_WIN ? down(VK_LWIN) || down(VK_RWIN) : down(bit == MOD_ALT ? VK_MENU : bit == MOD_CONTROL ? VK_CONTROL : VK_SHIFT);
  return now || (modifierDownAt[bit] && GetTickCount64() - modifierDownAt[bit] < 500);
}
void keyInput(HRAWINPUT handle) {
  RAWINPUT input{};
  UINT size = sizeof(input);
  if (GetRawInputData(handle, RID_INPUT, &input, &size, sizeof(RAWINPUTHEADER)) == UINT(-1) || input.header.dwType != RIM_TYPEKEYBOARD) return;
  const int key = input.data.keyboard.VKey;
  const bool up = input.data.keyboard.Flags & RI_KEY_BREAK;
  const UINT bit = key == VK_MENU ? MOD_ALT : key == VK_CONTROL ? MOD_CONTROL : key == VK_SHIFT ? MOD_SHIFT : key == VK_LWIN || key == VK_RWIN ? MOD_WIN : 0;
  if (bit) { modifierDownAt[bit] = up ? 0 : GetTickCount64(); return; }
  if (up || std::none_of(watchedKeys.begin(), watchedKeys.end(), [&](const WatchedKey &watched) { return watched.key == key; })) return;
  UINT modifiers = 0;
  for (const UINT held : {MOD_ALT, MOD_CONTROL, MOD_SHIFT, MOD_WIN}) if (modifierHeld(held)) modifiers |= held;
  for (const auto &watched : watchedKeys)
    if (watched.key == key && watched.modifiers == modifiers)
      std::cout << json({{"event", "pressed"}, {"key", key}, {"modifiers", modifiers}}).dump() << std::endl;
}

LRESULT CALLBACK events(HWND hwnd, UINT message, WPARAM w, LPARAM l) {
  if (message == WM_INPUT) {
    keyInput(reinterpret_cast<HRAWINPUT>(l));
    return DefWindowProc(hwnd, message, w, l);
  }
  if (message == watchMessage) {
    const std::unique_ptr<std::vector<WatchedKey>> keys(reinterpret_cast<std::vector<WatchedKey> *>(l));
    watchKeys(hwnd, std::move(*keys));
    return 0;
  }
  if (message == metricsMessage) {
    PROCESS_MEMORY_COUNTERS memory{sizeof(PROCESS_MEMORY_COUNTERS)};
    GetProcessMemoryInfo(GetCurrentProcess(), &memory, sizeof(memory));
    FILETIME creation{}, exit{}, kernel{}, user{};
    GetProcessTimes(GetCurrentProcess(), &creation, &exit, &kernel, &user);
    auto ticks = [](FILETIME time) { return (uint64_t(time.dwHighDateTime) << 32) | time.dwLowDateTime; };
    const auto label = textFrame(animationTime());
    std::cout << json({{"event", "metrics"}, {"memory", memory.WorkingSetSize},
                       {"cpuSeconds", double(ticks(kernel) + ticks(user)) / 10000000.},
                       {"imageScale", confirmationScale(animationTime())}, {"textOpacity", label.opacity},
                       {"visible", bool(IsWindowVisible(hwnd))}, {"backgroundOffset", currentBackground}, {"contentOffset", currentContent}}).dump() << std::endl;
    return 0;
  }
  if (message == exclusiveMessage) {
    KillTimer(hwnd, lockTimer);
    inFront = GetForegroundWindow();
    mouseLock = mouseShows() ? std::nullopt : mouseClip();
    const HMONITOR front = MonitorFromWindow(inFront, MONITOR_DEFAULTTOPRIMARY);
    std::cout << json({{"event", "exclusive"}, {"owned", fullscreenGame(front)}}).dump() << std::endl;
    return 0;
  }
  if (message == takeFocusMessage) {
    focusing = reinterpret_cast<HWND>(w);
    focusAttempts = 0;
    takeFocus(hwnd);
    return 0;
  }
  if (message == WM_TIMER && w == focusTimer) { takeFocus(hwnd); return 0; }
  if (message == focusBackMessage) {
    KillTimer(hwnd, focusTimer);
    if (!IsWindow(inFront) || IsIconic(inFront)) return 0;
    SetForegroundWindow(inFront);
    if (!mouseLock) return 0;
    lockSettlesAt = GetTickCount64() + 500;
    SetTimer(hwnd, lockTimer, 15, nullptr);
    return 0;
  }
  if (message == WM_TIMER && w == lockTimer) { holdMouseLock(hwnd); return 0; }
  if (message == releasedMessage || (message == WM_TIMER && w >= keyTimers)) {
    const auto key = message == WM_TIMER ? w - keyTimers : w;
    if (GetAsyncKeyState(int(key)) & 0x8000) { SetTimer(hwnd, keyTimers + key, 15, nullptr); return 0; }
    KillTimer(hwnd, keyTimers + key);
    std::cout << json({{"event", "released"}, {"key", key}}).dump() << std::endl;
    return 0;
  }
  if (message == WM_PAINT) {
    PAINTSTRUCT update{}; BeginPaint(hwnd, &update); EndPaint(hwnd, &update);
    if (IsWindowVisible(hwnd)) paint();
    return 0;
  }
  if (message == noticeMessage) {
    auto *input = reinterpret_cast<json *>(l);
    if (input->contains("sound") && (*input)["sound"].is_string()) {
      auto sound = wide(input->value("sound", ""));
      PlaySoundW(sound.c_str(), nullptr, SND_FILENAME | SND_ASYNC | SND_NODEFAULT);
    }
    if (!input->value("visual", true)) {
      if (!input->value("preserveBanner", false)) { KillTimer(hwnd, 1); ShowWindow(hwnd, SW_HIDE); }
      delete input; return 0;
    }
    const bool wasVisible = IsWindowVisible(hwnd);
    messageID = input->value("id", "");
    const auto now = animationTime();
    if (input->value("pulse", false)) recordPulseAt = now;
    else if (!wasVisible) recordPulseAt = 0;
    const bool nextError = input->value("error", false), nextSaving = input->value("saving", false);
    if (!wasVisible || (!saving && nextSaving)) spinningAt = now;
    const bool completed = input->value("completed", wasVisible && saving) && !nextSaving && !nextError;
    if (wasVisible && !saving && now - started > ULONGLONG(lifetime - 260)) {
      returnBackground = currentBackground; returnContent = currentContent; returningAt = now;
    } else if (!wasVisible) { returningAt = 0; returnBackground = returnContent = 0; }
    if (wasVisible && nextSaving && !nextError && input->value("replay", true)) {
      refreshFrom = currentContent; refreshedAt = now;
      returnContent = 0;
    } else if (!wasVisible) refreshedAt = 0;
    if (completed) {
      imageFromScale = wasVisible ? confirmationScale(now) : 1;
      confirmedAt = now; completing = true;
    } else if (!wasVisible || nextError) completing = false;
    auto nextText = wide(input->value("message", ""));
    auto nextDetail = wide(input->value("detail", "AcroClip"));
    if (nextError) {
      nextDetail = input->contains("errorTitle") ? wide(input->value("detail", input->value("message", ""))) : nextText;
      nextText = wide(input->value("errorTitle", "AcroClip needs attention"));
    }
    const auto nextStatus = input->value("recordingStatus", "");
    changeText(nextText, nextDetail, nextError || nextStatus == "warning", wasVisible, now);
    recordingStatus = nextStatus;
    artworkIcon = input->value("artworkIcon", false);
    loadArtwork(recordingStatus.empty() ? input->value("artwork", "") : "");
    error = input->value("error", false);
    saving = input->value("saving", false);
    if (input->contains("proofPath") && (*input)["proofPath"].is_string())
      proofPath = wide(input->value("proofPath", ""));
    lifetime = error || input->value("lingers", false) ? 6500 : 3200;
    HWND foreground = GetForegroundWindow();
    // A banner already up moves once the captured screen is known, but never just because another window got focus.
    const HMONITOR wanted = targetMonitor(*input);
    const HMONITOR place = visibleMonitor(wanted ? wanted : wasVisible ? screen : MonitorFromPoint({0, 0}, MONITOR_DEFAULTTOPRIMARY));
    if (!wasVisible || place != screen) {
      screen = place;
      MONITORINFO monitor{sizeof(MONITORINFO)};
      GetMonitorInfo(screen, &monitor);
      area = monitor.rcWork;
      area.right = monitor.rcMonitor.right;
      UINT dpiX = 96, dpiY = 96;
      scale = float(GetDpiForMonitor(screen, MDT_EFFECTIVE_DPI, &dpiX, &dpiY) == S_OK ? dpiX : GetDpiForSystem()) / 96.f;
    }
    delete input;
    foregroundAtNotice = foreground;
    shownReported = false;
    BOOL animations = TRUE;
    SystemParametersInfo(SPI_GETCLIENTAREAANIMATION, 0, &animations, 0);
    animate = animations != FALSE;
    started = animationTime();
    if (!wasVisible) entered = started;
    SetWindowDisplayAffinity(hwnd, 0x11);
    paint();
    SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0,
                 SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    SetTimer(hwnd, 1, animate ? 16 : 100, nullptr);
    return 0;
  }
  if (message == WM_TIMER) {
    if (!saving && animationTime() - started >= ULONGLONG(lifetime)) {
      KillTimer(hwnd, 1); ShowWindow(hwnd, SW_HIDE);
      std::cout << json({{"event", "hidden"}, {"id", messageID}}).dump() << std::endl;
    } else paint();
    return 0;
  }
  if (message == WM_MOUSEACTIVATE) return MA_NOACTIVATE;
  if (message == WM_LBUTTONUP && IsWindowVisible(hwnd)) {
    // The click is this process's input, so it may hand the foreground to the app it opens.
    AllowSetForegroundWindow(ASFW_ANY);
    KillTimer(hwnd, 1); ShowWindow(hwnd, SW_HIDE);
    std::cout << json({{"event", "clicked"}, {"id", messageID}}).dump() << std::endl;
    std::cout << json({{"event", "hidden"}, {"id", messageID}}).dump() << std::endl;
    return 0;
  }
  if (message == closeMessage || message == WM_CLOSE) {
    DestroyWindow(hwnd); return 0;
  }
  if (message == WM_DESTROY) { PostQuitMessage(0); return 0; }
  return DefWindowProc(hwnd, message, w, l);
}
}

std::wstring environmentValue(const wchar_t *name) {
  const DWORD length = GetEnvironmentVariableW(name, nullptr, 0);
  if (!length) return {};
  std::wstring value(length, L'\0');
  value.resize(GetEnvironmentVariableW(name, value.data(), length));
  return value;
}
std::string narrow(const std::wstring &value) {
  if (value.empty()) return {};
  const int size = WideCharToMultiByte(CP_UTF8, 0, value.c_str(), int(value.size()), nullptr, 0, nullptr, nullptr);
  std::string result(size_t(size), '\0');
  WideCharToMultiByte(CP_UTF8, 0, value.c_str(), int(value.size()), result.data(), size, nullptr, nullptr);
  return result;
}
std::unique_ptr<Bitmap> iconBitmap(HICON icon) {
  ICONINFO info{};
  if (!GetIconInfo(icon, &info)) return nullptr;
  std::unique_ptr<Bitmap> result;
  if (info.hbmColor) {
    BITMAP shape{};
    GetObject(info.hbmColor, sizeof(shape), &shape);
    const int width = shape.bmWidth, height = shape.bmHeight;
    BITMAPINFO layout{};
    layout.bmiHeader.biSize = sizeof(BITMAPINFOHEADER);
    layout.bmiHeader.biWidth = width;
    layout.bmiHeader.biHeight = -height;
    layout.bmiHeader.biPlanes = 1;
    layout.bmiHeader.biBitCount = 32;
    layout.bmiHeader.biCompression = BI_RGB;
    std::vector<uint32_t> pixels(size_t(width) * size_t(height));
    HDC screen = GetDC(nullptr);
    const bool read = width > 0 && height > 0 && GetDIBits(screen, info.hbmColor, 0, UINT(height), pixels.data(), &layout, DIB_RGB_COLORS) == height;
    ReleaseDC(nullptr, screen);
    if (read) {
      if (std::none_of(pixels.begin(), pixels.end(), [](uint32_t pixel) { return (pixel >> 24) != 0; }))
        for (auto &pixel : pixels) pixel |= 0xFF000000u;
      result = std::make_unique<Bitmap>(width, height, PixelFormat32bppARGB);
      BitmapData data{};
      Rect area(0, 0, width, height);
      if (result->LockBits(&area, ImageLockModeWrite, PixelFormat32bppARGB, &data) == Ok) {
        for (int row = 0; row < height; row++)
          memcpy(static_cast<BYTE *>(data.Scan0) + row * data.Stride, pixels.data() + size_t(row) * size_t(width), size_t(width) * 4);
        result->UnlockBits(&data);
      } else {
        result.reset();
      }
    }
    DeleteObject(info.hbmColor);
  }
  if (info.hbmMask) DeleteObject(info.hbmMask);
  return result;
}
std::string handlerIcon(IAssocHandler *handler) {
  PWSTR location = nullptr;
  int index = 0;
  if (FAILED(handler->GetIconLocation(&location, &index)) || !location) return {};
  const std::wstring path = location;
  CoTaskMemFree(location);
  std::unique_ptr<Bitmap> image;
  if (!path.empty() && path[0] == L'@') {
    wchar_t resolved[MAX_PATH]{};
    if (SUCCEEDED(SHLoadIndirectString(path.c_str(), resolved, MAX_PATH, nullptr))) image.reset(Bitmap::FromFile(resolved));
  } else {
    HICON large = nullptr, little = nullptr;
    if (SHDefExtractIconW(path.c_str(), index, 0, &large, &little, MAKELONG(32, 16)) == S_OK) {
      if (large) image = iconBitmap(large);
      if (large) DestroyIcon(large);
      if (little) DestroyIcon(little);
    }
  }
  if (!image || image->GetLastStatus() != Ok) return {};
  Bitmap scaled(32, 32, PixelFormat32bppARGB);
  {
    Graphics canvas(&scaled);
    canvas.SetInterpolationMode(InterpolationModeHighQualityBicubic);
    canvas.SetPixelOffsetMode(PixelOffsetModeHalf);
    canvas.Clear(Color(0, 0, 0, 0));
    canvas.DrawImage(image.get(), 0, 0, 32, 32);
  }
  IStream *stream = SHCreateMemStream(nullptr, 0);
  if (!stream) return {};
  const CLSID png{0x557cf406, 0x1a04, 0x11d3, {0x9a, 0x73, 0x00, 0x00, 0xf8, 0x1e, 0xf3, 0x2e}};
  std::string url;
  STATSTG stat{};
  if (scaled.Save(stream, &png, nullptr) == Ok && SUCCEEDED(stream->Stat(&stat, STATFLAG_NONAME)) && stat.cbSize.QuadPart < 256 * 1024) {
    std::vector<BYTE> bytes(size_t(stat.cbSize.QuadPart));
    LARGE_INTEGER start{};
    ULONG read = 0;
    if (SUCCEEDED(stream->Seek(start, STREAM_SEEK_SET, nullptr)) && SUCCEEDED(stream->Read(bytes.data(), ULONG(bytes.size()), &read)) &&
        read == bytes.size()) {
      DWORD size = 0;
      const DWORD flags = CRYPT_STRING_BASE64 | CRYPT_STRING_NOCRLF;
      if (CryptBinaryToStringA(bytes.data(), DWORD(bytes.size()), flags, nullptr, &size)) {
        std::string base64(size, '\0');
        if (CryptBinaryToStringA(bytes.data(), DWORD(bytes.size()), flags, base64.data(), &size)) {
          base64.resize(size);
          url = "data:image/png;base64," + base64;
        }
      }
    }
  }
  stream->Release();
  return url;
}
template <typename Visit> void eachOpenWithHandler(const std::wstring &extension, Visit visit) {
  IEnumAssocHandlers *handlers = nullptr;
  if (FAILED(SHAssocEnumHandlers(extension.c_str(), ASSOC_FILTER_RECOMMENDED, &handlers)) || !handlers) return;
  IAssocHandler *handler = nullptr;
  ULONG fetched = 0;
  while (handlers->Next(1, &handler, &fetched) == S_OK && fetched) {
    const bool stop = visit(handler);
    handler->Release();
    if (stop) break;
  }
  handlers->Release();
}
int listOpenWith() {
  const std::wstring extension = environmentValue(L"ACROCLIP_EXTENSION");
  if (extension.size() < 2 || extension[0] != L'.') return 2;
  wchar_t defaultName[512]{};
  DWORD defaultSize = 512;
  const bool knownDefault =
      SUCCEEDED(AssocQueryStringW(ASSOCF_INIT_IGNOREUNKNOWN, ASSOCSTR_FRIENDLYAPPNAME, extension.c_str(), nullptr, defaultName, &defaultSize));
  json apps = json::array();
  eachOpenWithHandler(extension, [&](IAssocHandler *handler) {
    PWSTR id = nullptr, name = nullptr;
    if (SUCCEEDED(handler->GetName(&id)) && SUCCEEDED(handler->GetUIName(&name)) && id && name && *name)
      apps.push_back({{"id", narrow(id)},
                      {"name", narrow(name)},
                      {"icon", handlerIcon(handler)},
                      {"default", knownDefault && _wcsicmp(name, defaultName) == 0}});
    CoTaskMemFree(id);
    CoTaskMemFree(name);
    return apps.size() >= 16;
  });
  std::cout << apps.dump(-1, ' ', false, json::error_handler_t::replace) << std::endl;
  return 0;
}
int openWith() {
  const std::wstring file = environmentValue(L"ACROCLIP_FILE"), wanted = environmentValue(L"ACROCLIP_HANDLER");
  if (file.empty() || wanted.empty() || GetFileAttributesW(file.c_str()) == INVALID_FILE_ATTRIBUTES) return 3;
  IShellItem *item = nullptr;
  IDataObject *data = nullptr;
  if (FAILED(SHCreateItemFromParsingName(file.c_str(), nullptr, IID_PPV_ARGS(&item))) || !item) return 4;
  const HRESULT bound = item->BindToHandler(nullptr, BHID_DataObject, IID_PPV_ARGS(&data));
  item->Release();
  if (FAILED(bound) || !data) return 4;
  bool found = false, opened = false;
  eachOpenWithHandler(PathFindExtensionW(file.c_str()), [&](IAssocHandler *handler) {
    PWSTR id = nullptr;
    found = SUCCEEDED(handler->GetName(&id)) && id && _wcsicmp(id, wanted.c_str()) == 0;
    CoTaskMemFree(id);
    if (found) opened = SUCCEEDED(handler->Invoke(data));
    return found;
  });
  data->Release();
  if (!opened) return found ? 6 : 5;
  std::cout << "opened" << std::endl;
  return 0;
}
int chooseOpenWith() {
  const std::wstring file = environmentValue(L"ACROCLIP_FILE");
  if (file.empty() || GetFileAttributesW(file.c_str()) == INVALID_FILE_ATTRIBUTES) return 3;
  OPENASINFO info{};
  info.pcszFile = file.c_str();
  info.oaifInFlags = OAIF_ALLOW_REGISTRATION | OAIF_REGISTER_EXT | OAIF_EXEC;
  return SUCCEEDED(SHOpenWithDialog(nullptr, &info)) ? 0 : 8;
}
template <typename Mode> int withShell(Mode mode) {
  const HRESULT com = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE);
  ULONG_PTR token = 0;
  GdiplusStartupInput graphics;
  const bool drawing = GdiplusStartup(&token, &graphics, nullptr) == Ok;
  const int result = mode();
  if (drawing) GdiplusShutdown(token);
  if (SUCCEEDED(com)) CoUninitialize();
  return result;
}
// The paths come in on stdin as UTF-8 lines, because a large selection outgrows a command line or environment variable.
int copyFilesToClipboard(HINSTANCE instance) {
  std::wstring paths;
  std::string line;
  while (std::getline(std::cin, line)) {
    if (line.empty()) continue;
    const std::wstring path = wide(line);
    if (GetFileAttributesW(path.c_str()) == INVALID_FILE_ATTRIBUTES) return 3;
    paths += path;
    paths += L'\0';
  }
  if (paths.empty()) return 2;
  HGLOBAL drop = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, sizeof(DROPFILES) + (paths.size() + 1) * sizeof(wchar_t));
  HGLOBAL effect = GlobalAlloc(GMEM_MOVEABLE, sizeof(DWORD));
  if (!drop || !effect) {
    if (drop) GlobalFree(drop);
    if (effect) GlobalFree(effect);
    return 4;
  }
  auto *files = static_cast<DROPFILES *>(GlobalLock(drop));
  files->pFiles = sizeof(DROPFILES);
  files->fWide = TRUE;
  memcpy(reinterpret_cast<BYTE *>(files) + sizeof(DROPFILES), paths.data(), paths.size() * sizeof(wchar_t));
  GlobalUnlock(drop);
  *static_cast<DWORD *>(GlobalLock(effect)) = DROPEFFECT_COPY;
  GlobalUnlock(effect);
  // The clipboard needs an owner window to accept the data.
  HWND owner = CreateWindowExW(0, L"STATIC", L"", 0, 0, 0, 0, 0, HWND_MESSAGE, nullptr, instance, nullptr);
  // Another app can hold the clipboard for a moment.
  bool opened = false;
  for (int attempt = 0; attempt < 40 && !(opened = OpenClipboard(owner)); attempt++) Sleep(25);
  if (!opened) {
    GlobalFree(drop);
    GlobalFree(effect);
    if (owner) DestroyWindow(owner);
    return 5;
  }
  EmptyClipboard();
  const bool placed = SetClipboardData(CF_HDROP, drop) != nullptr;
  if (!placed) GlobalFree(drop);
  if (!SetClipboardData(RegisterClipboardFormatW(CFSTR_PREFERREDDROPEFFECT), effect)) GlobalFree(effect);
  CloseClipboard();
  if (owner) DestroyWindow(owner);
  if (!placed) return 6;
  // An older helper would ignore the flag and exit cleanly, so success is said out loud.
  std::cout << "copied" << std::endl;
  return 0;
}
int WINAPI wWinMain(HINSTANCE instance, HINSTANCE, PWSTR arguments, int) {
  if (std::wstring(arguments) == L"--copy-files") return copyFilesToClipboard(instance);
  if (std::wstring(arguments) == L"--open-with-list") return withShell(listOpenWith);
  if (std::wstring(arguments) == L"--open-with") return withShell(openWith);
  if (std::wstring(arguments) == L"--open-with-choose") return withShell(chooseOpenWith);
  SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
  ULONG_PTR token; GdiplusStartupInput graphics;
  if (GdiplusStartup(&token, &graphics, nullptr) != Ok) return 1;
  if (std::wstring(arguments) == L"--render-proof") {
    renderOnly = true; animate = false;
    std::string line;
    while (std::getline(std::cin, line)) {
      try {
        auto value = json::parse(line);
        proofClock = 10000000;
        lifetime = value.value("lifetimeMs", value.value("error", false) ? 6500 : 3200);
        text = wide(value.value("message", "Clip saved"));
        detail = wide(value.value("detail", "AcroClip"));
        saving = value.value("saving", false); error = value.value("error", false);
        animate = value.contains("elapsedMs");
        scale = value.value("scale", 1.f);
        entered = animationTime() - value.value("elapsedMs", 1000);
        started = animationTime() - value.value("completionAgeMs", value.value("elapsedMs", 1000));
        completing = value.value("completed", false);
        confirmedAt = started; imageFromScale = value.value("imageFromScale", 1.f);
        recordPulseAt = value.value("pulse", false) ? started : 0;
        spinningAt = animationTime() - value.value("spinningAgeMs", value.value("elapsedMs", 1000));
        refreshedAt = value.contains("refreshAgeMs") ? animationTime() - value.value("refreshAgeMs", 0) : 0;
        refreshFrom = value.value("refreshFrom", 0.f);
        textTransition = value.contains("previousMessage");
        previousText = wide(value.value("previousMessage", "")); previousDetail = wide(value.value("previousDetail", ""));
        textChangedAt = animationTime() - value.value("textAgeMs", 1000);
        recordingStatus = value.value("recordingStatus", "");
        tall = error || recordingStatus == "warning"; previousTall = false;
        artworkIcon = value.value("artworkIcon", false);
        loadArtwork(recordingStatus.empty() ? value.value("artwork", "") : "");
        proofPath = wide(value.at("proofPath").get<std::string>());
        paint();
      } catch (...) { GdiplusShutdown(token); return 1; }
    }
    thumbnailLayer.reset(); artwork.reset(); if (artworkStream) artworkStream->Release();
    GdiplusShutdown(token); return 0;
  }
  WNDCLASS cls{}; cls.lpfnWndProc = events; cls.hInstance = instance;
  cls.hCursor = LoadCursor(nullptr, IDC_HAND);
  cls.lpszClassName = L"AcroClipNativeFeedback";
  RegisterClass(&cls);
  window = CreateWindowEx(WS_EX_LAYERED | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE |
                         WS_EX_TOPMOST,
                         cls.lpszClassName, L"AcroClip feedback", WS_POPUP,
                         0, 0, 368, 100, nullptr, nullptr, instance, nullptr);
  if (!window) { GdiplusShutdown(token); return 1; }
  std::thread input([] {
    std::string line;
    while (std::getline(std::cin, line)) {
      try {
        if (line.size() > 2 * 1024 * 1024) continue;
        auto value = json::parse(line);
        if (value.value("action", "") == "exit") break;
        if (value.value("action", "") == "metrics") { PostMessage(window, metricsMessage, 0, 0); continue; }
        if (value.value("action", "") == "exclusive") { PostMessage(window, exclusiveMessage, 0, 0); continue; }
        if (value.value("action", "") == "focus-back") { PostMessage(window, focusBackMessage, 0, 0); continue; }
        if (value.value("action", "") == "take-focus") {
          PostMessage(window, takeFocusMessage, WPARAM(value.value("window", uint64_t(0))), 0);
          continue;
        }
        if (value.value("action", "") == "watch") {
          auto keys = std::make_unique<std::vector<WatchedKey>>();
          for (const auto &item : value.at("keys")) keys->push_back({item.at("key").get<int>(), item.at("modifiers").get<UINT>()});
          if (PostMessage(window, watchMessage, 0, reinterpret_cast<LPARAM>(keys.get()))) (void)keys.release();
          continue;
        }
        if (value.value("action", "") == "released") {
          const auto key = value.value("key", 0);
          if (key > 0 && key < 0x100) PostMessage(window, releasedMessage, WPARAM(key), 0);
          continue;
        }
        if (!value.contains("message") || !value["message"].is_string()) continue;
        if (value["message"].get_ref<const std::string &>().size() > 4000) continue;
        auto *notice = new json(std::move(value));
        if (!PostMessage(window, noticeMessage, 0, reinterpret_cast<LPARAM>(notice))) delete notice;
      } catch (...) { /* Invalid feedback must never stop recording. */ }
    }
    PostMessage(window, closeMessage, 0, 0);
  });
  MSG event{};
  while (GetMessage(&event, nullptr, 0, 0) > 0) {
    TranslateMessage(&event); DispatchMessage(&event);
  }
  CancelSynchronousIo(input.native_handle());
  input.join(); thumbnailLayer.reset(); artwork.reset();
  if (artworkStream) artworkStream->Release();
  GdiplusShutdown(token);
  return 0;
}
