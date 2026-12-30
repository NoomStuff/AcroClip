// SPDX-License-Identifier: GPL-2.0-or-later
// The Windows SDK's WinRT headers include the old coroutine header, which newer compilers refuse.
#define _SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS
#include "graphics-grab.hpp"
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <dxgi.h>
#include <roapi.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <atomic>
#include <thread>

namespace acroclip::windows {
namespace {
namespace capture = winrt::Windows::Graphics::Capture;
namespace directx = winrt::Windows::Graphics::DirectX;
using winrt::Windows::Foundation::Metadata::ApiInformation;
constexpr const wchar_t *sessionClass = L"Windows.Graphics.Capture.GraphicsCaptureSession";
constexpr const wchar_t *accessClass = L"Windows.Graphics.Capture.GraphicsCaptureAccess";
constexpr int32_t borderless = 0, allowed = 4;

// Newer than the oldest Windows SDK this builds with.
struct __declspec(uuid("f2cdd966-22ae-5ea1-9596-3a289344c3be")) BorderedSession : ::IInspectable {
  virtual HRESULT __stdcall get_IsBorderRequired(boolean *value) = 0;
  virtual HRESULT __stdcall put_IsBorderRequired(boolean value) = 0;
};
struct __declspec(uuid("67c0ea62-1f85-5061-925a-239be0ac09cb")) PacedSession : ::IInspectable {
  virtual HRESULT __stdcall get_MinUpdateInterval(int64_t *value) = 0;
  virtual HRESULT __stdcall put_MinUpdateInterval(int64_t value) = 0;
};
struct __declspec(uuid("743ed370-06ec-5040-a58a-901f0f757095")) CaptureAccess : ::IInspectable {
  virtual HRESULT __stdcall RequestAccessAsync(int32_t kind, ::IInspectable **operation) = 0;
};
struct AccessAnswer : ::IInspectable {
  virtual HRESULT __stdcall put_Completed(::IUnknown *handler) = 0;
  virtual HRESULT __stdcall get_Completed(::IUnknown **handler) = 0;
  virtual HRESULT __stdcall GetResults(int32_t *status) = 0;
};

bool askBorderless() {
  if (!ApiInformation::IsPropertyPresent(sessionClass, L"IsBorderRequired") || !ApiInformation::IsPropertyPresent(sessionClass, L"IsCursorCaptureEnabled")) return false;
  const winrt::hstring name(accessClass);
  winrt::com_ptr<CaptureAccess> access;
  winrt::com_ptr<::IInspectable> operation;
  if (FAILED(RoGetActivationFactory(static_cast<HSTRING>(winrt::get_abi(name)), __uuidof(CaptureAccess), access.put_void())) || FAILED(access->RequestAccessAsync(borderless, operation.put()))) return false;
  const auto progress = operation.as<winrt::Windows::Foundation::IAsyncInfo>();
  for (int waited = 0; progress.Status() == winrt::Windows::Foundation::AsyncStatus::Started; ++waited) {
    if (waited == 200) return false;
    Sleep(5);
  }
  int32_t status = 0;
  return progress.Status() == winrt::Windows::Foundation::AsyncStatus::Completed && SUCCEEDED(reinterpret_cast<AccessAnswer *>(operation.get())->GetResults(&status)) && status == allowed;
}
uint32_t refreshRate(HMONITOR monitor) {
  MONITORINFOEXW info{};
  info.cbSize = sizeof(info);
  DEVMODEW mode{};
  mode.dmSize = sizeof(mode);
  return GetMonitorInfoW(monitor, &info) && EnumDisplaySettingsW(info.szDevice, ENUM_CURRENT_SETTINGS, &mode) ? mode.dmDisplayFrequency : 0;
}
}

struct GraphicsGrab::Session {
  capture::GraphicsCaptureItem item{nullptr};
  capture::Direct3D11CaptureFramePool pool{nullptr};
  capture::GraphicsCaptureSession session{nullptr};
  capture::Direct3D11CaptureFrame shown{nullptr};
  capture::GraphicsCaptureItem::Closed_revoker closed;
  winrt::Windows::Graphics::SizeInt32 size{};
  // The closed event can still be running on another thread while this goes away.
  std::shared_ptr<std::atomic<bool>> over = std::make_shared<std::atomic<bool>>(false);
  bool paced = false;
};

bool GraphicsGrab::supported() {
  static const bool answer = [] {
    bool result = false;
    std::thread([&] {
      try {
        winrt::init_apartment();
        result = capture::GraphicsCaptureSession::IsSupported() && askBorderless();
      } catch (...) {
      }
    }).join();
    return result;
  }();
  return answer;
}
GraphicsGrab::GraphicsGrab(ID3D11Device *device, HMONITOR monitor, bool hdr, uint64_t frameNs) : session(std::make_unique<Session>()) {
  Session &s = *session;
  winrt::com_ptr<::IDXGIDevice> dxgi;
  winrt::check_hresult(device->QueryInterface(__uuidof(::IDXGIDevice), dxgi.put_void()));
  winrt::com_ptr<::IInspectable> wrapped;
  winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(), wrapped.put()));
  const auto items = winrt::get_activation_factory<capture::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
  winrt::check_hresult(items->CreateForMonitor(monitor, winrt::guid_of<ABI::Windows::Graphics::Capture::IGraphicsCaptureItem>(), winrt::put_abi(s.item)));
  s.size = s.item.Size();
  s.pool = capture::Direct3D11CaptureFramePool::CreateFreeThreaded(wrapped.as<directx::Direct3D11::IDirect3DDevice>(),
                                                                   hdr ? directx::DirectXPixelFormat::R16G16B16A16Float : directx::DirectXPixelFormat::B8G8R8A8UIntNormalized, 2, s.size);
  s.session = s.pool.CreateCaptureSession(s.item);
  s.session.IsCursorCaptureEnabled(false);
  auto *raw = reinterpret_cast<::IUnknown *>(winrt::get_abi(s.session));
  winrt::com_ptr<BorderedSession> bordered;
  winrt::check_hresult(raw->QueryInterface(__uuidof(BorderedSession), bordered.put_void()));
  winrt::check_hresult(bordered->put_IsBorderRequired(false));
  if (const int64_t interval = grabInterval(refreshRate(monitor), frameNs)) {
    winrt::com_ptr<PacedSession> pacing;
    s.paced = SUCCEEDED(raw->QueryInterface(__uuidof(PacedSession), pacing.put_void())) && SUCCEEDED(pacing->put_MinUpdateInterval(interval));
  }
  s.closed = s.item.Closed(winrt::auto_revoke, [over = s.over](auto &&...) { *over = true; });
  s.session.StartCapture();
}
GraphicsGrab::~GraphicsGrab() {
  try {
    release();
    session->closed.revoke();
    if (session->session) session->session.Close();
    if (session->pool) session->pool.Close();
  } catch (...) {
  }
}
Microsoft::WRL::ComPtr<ID3D11Texture2D> GraphicsGrab::newest() {
  Session &s = *session;
  release();
  while (auto next = s.pool.TryGetNextFrame()) {
    release();
    s.shown = std::move(next);
  }
  if (!s.shown) return nullptr;
  const auto now = s.shown.ContentSize();
  if (now.Width != s.size.Width || now.Height != s.size.Height) {
    *s.over = true;
    release();
    return nullptr;
  }
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
  const auto access = s.shown.Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
  winrt::check_hresult(access->GetInterface(IID_PPV_ARGS(&texture)));
  return texture;
}
void GraphicsGrab::release() {
  if (!session->shown) return;
  session->shown.Close();
  session->shown = nullptr;
}
bool GraphicsGrab::ended() const { return *session->over; }
bool GraphicsGrab::paced() const { return session->paced; }
}
