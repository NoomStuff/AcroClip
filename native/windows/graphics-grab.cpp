// SPDX-License-Identifier: GPL-2.0-or-later
// The Windows SDK's WinRT headers include the old coroutine header, which newer compilers refuse.
#define _SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS
#include "graphics-grab.hpp"
#include <winrt/Windows.Foundation.h>
#include <winrt/Windows.Foundation.Metadata.h>
#include <winrt/Windows.Graphics.Capture.h>
#include <winrt/Windows.Graphics.DirectX.h>
#include <winrt/Windows.Graphics.DirectX.Direct3D11.h>
#include <d3d11_1.h>
#include <dxgi1_2.h>
#include <roapi.h>
#include <windows.graphics.capture.interop.h>
#include <windows.graphics.directx.direct3d11.interop.h>
#include <atomic>
#include <deque>
#include <map>
#include <thread>

namespace acroclip::windows {
namespace {
namespace capture = winrt::Windows::Graphics::Capture;
namespace directx = winrt::Windows::Graphics::DirectX;
using winrt::Windows::Foundation::Metadata::ApiInformation;
constexpr const wchar_t *sessionClass = L"Windows.Graphics.Capture.GraphicsCaptureSession";
constexpr const wchar_t *accessClass = L"Windows.Graphics.Capture.GraphicsCaptureAccess";
constexpr int32_t borderless = 0, allowed = 4;
constexpr int64_t shortest = 10000;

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
}

struct GraphicsGrab::Session {
  winrt::com_ptr<ID3D11Device1> reader;
  std::map<ID3D11Texture2D *, Microsoft::WRL::ComPtr<ID3D11Texture2D>> shared;
  capture::GraphicsCaptureItem item{nullptr};
  capture::Direct3D11CaptureFramePool pool{nullptr};
  capture::GraphicsCaptureSession session{nullptr};
  std::deque<capture::Direct3D11CaptureFrame> held;
  std::size_t heldPictures = 1;
  capture::GraphicsCaptureItem::Closed_revoker closed;
  winrt::Windows::Graphics::SizeInt32 size{};
  // The closed event can still be running on another thread while this goes away.
  std::shared_ptr<std::atomic<bool>> over = std::make_shared<std::atomic<bool>>(false);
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
Microsoft::WRL::ComPtr<ID3D11Device> GraphicsGrab::makeDevice(ID3D11Device *reader) {
  winrt::com_ptr<::IDXGIDevice> dxgi;
  winrt::com_ptr<IDXGIAdapter> adapter;
  Microsoft::WRL::ComPtr<ID3D11Device> device;
  winrt::check_hresult(reader->QueryInterface(IID_PPV_ARGS(dxgi.put())));
  winrt::check_hresult(dxgi->GetAdapter(adapter.put()));
  winrt::check_hresult(D3D11CreateDevice(adapter.get(), D3D_DRIVER_TYPE_UNKNOWN, nullptr, D3D11_CREATE_DEVICE_BGRA_SUPPORT, nullptr, 0, D3D11_SDK_VERSION, &device, nullptr, nullptr));
  return device;
}
GraphicsGrab::GraphicsGrab(ID3D11Device *reader, ID3D11Device *idle, HMONITOR monitor, bool hdr, int heldPictures) : session(std::make_unique<Session>()) {
  Session &s = *session;
  s.heldPictures = std::size_t(heldPictures);
  winrt::com_ptr<::IDXGIDevice> dxgi;
  winrt::check_hresult(reader->QueryInterface(IID_PPV_ARGS(s.reader.put())));
  winrt::check_hresult(idle->QueryInterface(IID_PPV_ARGS(dxgi.put())));
  winrt::com_ptr<::IInspectable> wrapped;
  winrt::check_hresult(CreateDirect3D11DeviceFromDXGIDevice(dxgi.get(), wrapped.put()));
  const auto items = winrt::get_activation_factory<capture::GraphicsCaptureItem, IGraphicsCaptureItemInterop>();
  winrt::check_hresult(items->CreateForMonitor(monitor, winrt::guid_of<ABI::Windows::Graphics::Capture::IGraphicsCaptureItem>(), winrt::put_abi(s.item)));
  s.size = s.item.Size();
  s.pool = capture::Direct3D11CaptureFramePool::CreateFreeThreaded(wrapped.as<directx::Direct3D11::IDirect3DDevice>(),
                                                                   hdr ? directx::DirectXPixelFormat::R16G16B16A16Float : directx::DirectXPixelFormat::B8G8R8A8UIntNormalized, heldPictures + 1, s.size);
  s.session = s.pool.CreateCaptureSession(s.item);
  s.session.IsCursorCaptureEnabled(false);
  auto *raw = reinterpret_cast<::IUnknown *>(winrt::get_abi(s.session));
  winrt::com_ptr<BorderedSession> bordered;
  winrt::check_hresult(raw->QueryInterface(__uuidof(BorderedSession), bordered.put_void()));
  winrt::check_hresult(bordered->put_IsBorderRequired(false));
  // Otherwise Windows holds pictures back until a sixtieth of a second has passed.
  if (winrt::com_ptr<PacedSession> pacing; SUCCEEDED(raw->QueryInterface(__uuidof(PacedSession), pacing.put_void()))) pacing->put_MinUpdateInterval(shortest);
  s.closed = s.item.Closed(winrt::auto_revoke, [over = s.over](auto &&...) { *over = true; });
  s.session.StartCapture();
}
GraphicsGrab::~GraphicsGrab() {
  try {
    session->closed.revoke();
    session->held.clear();
    if (session->session) session->session.Close();
    if (session->pool) session->pool.Close();
  } catch (...) {
  }
}
Microsoft::WRL::ComPtr<ID3D11Texture2D> GraphicsGrab::newest() {
  Session &s = *session;
  bool fresh = false;
  // Only the first call finds more than one, because every buffer starts out free.
  while (auto next = s.held.size() <= s.heldPictures ? s.pool.TryGetNextFrame() : nullptr) {
    s.held.push_back(std::move(next));
    fresh = true;
  }
  if (s.held.size() > s.heldPictures) {
    s.held.front().Close();
    s.held.pop_front();
  }
  if (!fresh) return nullptr;
  const auto now = s.held.back().ContentSize();
  if (now.Width != s.size.Width || now.Height != s.size.Height) {
    *s.over = true;
    return nullptr;
  }
  Microsoft::WRL::ComPtr<ID3D11Texture2D> texture;
  const auto access = s.held.back().Surface().as<::Windows::Graphics::DirectX::Direct3D11::IDirect3DDxgiInterfaceAccess>();
  winrt::check_hresult(access->GetInterface(IID_PPV_ARGS(&texture)));
  auto &shared = s.shared[texture.Get()];
  if (!shared) {
    Microsoft::WRL::ComPtr<IDXGIResource1> resource;
    winrt::check_hresult(texture.As(&resource));
    winrt::handle handle;
    winrt::check_hresult(resource->CreateSharedHandle(nullptr, DXGI_SHARED_RESOURCE_READ, nullptr, handle.put()));
    winrt::check_hresult(s.reader->OpenSharedResource1(handle.get(), IID_PPV_ARGS(&shared)));
  }
  return shared;
}
bool GraphicsGrab::ended() const { return *session->over; }
}
