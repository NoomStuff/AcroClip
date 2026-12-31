// SPDX-License-Identifier: GPL-2.0-or-later
#include "nvenc-encoder.hpp"
#include "frame-batching.hpp"
#include <obs-module.h>
#include <d3d10.h>
#include <nvEncodeAPI.h>
#include <algorithm>
#include <array>
#include <stdexcept>
#include <string>
#include <vector>

namespace acroclip::windows {
namespace {
using frame_batching::batch;

struct GraphicsContext {
  GraphicsContext() { obs_enter_graphics(); }
  ~GraphicsContext() { obs_leave_graphics(); }
  GraphicsContext(const GraphicsContext &) = delete;
  GraphicsContext &operator=(const GraphicsContext &) = delete;
};

const NV_ENCODE_API_FUNCTION_LIST &driver() {
  static const NV_ENCODE_API_FUNCTION_LIST functions = [] {
    NV_ENCODE_API_FUNCTION_LIST list{NV_ENCODE_API_FUNCTION_LIST_VER};
    const HMODULE library = LoadLibraryExW(L"nvEncodeAPI64.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    const auto create = library ? reinterpret_cast<NVENCSTATUS(NVENCAPI *)(NV_ENCODE_API_FUNCTION_LIST *)>(GetProcAddress(library, "NvEncodeAPICreateInstance")) : nullptr;
    if (!create || create(&list) != NV_ENC_SUCCESS) throw std::runtime_error("the driver has no usable encoder");
    return list;
  }();
  return functions;
}

class BatchedNvenc {
public:
  BatchedNvenc(obs_data_t *settings, obs_encoder_t *encoder) : api(driver()) {
    if (!obs_encoder_video_tex_active(encoder, VIDEO_FORMAT_NV12)) throw std::runtime_error("frames aren't NV12 textures");
    const GraphicsContext graphics;
    try {
      open(settings, encoder);
    } catch (...) {
      close();
      throw;
    }
    frame_batching::state().encoders++;
  }
  ~BatchedNvenc() {
    const GraphicsContext graphics;
    frame_batching::state().encoders--;
    close();
  }
  BatchedNvenc(const BatchedNvenc &) = delete;
  BatchedNvenc &operator=(const BatchedNvenc &) = delete;

  /** Takes a frame and gives back the one from a batch ago. Waiting for that one is what makes libOBS repeat frames instead of falling behind when the graphics card is too busy. */
  bool encode(gs_texture_t *texture, int64_t pts, encoder_packet &packet) {
    const bool full = taken + 1 - submitted >= batch;
    {
      const GraphicsContext graphics;
      if (gs_get_device_obj() != device) throw std::runtime_error("the graphics device was replaced");
      Picture &next = at(taken++);
      next.pts = pts;
      context->CopyResource(next.input.Get(), static_cast<ID3D11Texture2D *>(gs_texture_get_obj(texture)));
      if (full) frame_batching::submit();
    }
    if (full) encodeTaken();
    if (taken - returned <= batch) return false;
    Picture &done = at(returned++);
    read(done);
    packet.data = done.data.data();
    packet.size = done.data.size();
    packet.type = OBS_ENCODER_VIDEO;
    packet.pts = packet.dts = done.pts;
    packet.keyframe = done.keyframe;
    return true;
  }
  const std::vector<uint8_t> &extraData() const { return headers; }
  bool broken = false;

private:
  struct Picture {
    Microsoft::WRL::ComPtr<ID3D11Texture2D> input;
    NV_ENC_REGISTERED_PTR registered = nullptr;
    NV_ENC_INPUT_PTR mapped = nullptr;
    NV_ENC_OUTPUT_PTR output = nullptr;
    int64_t pts = 0;
    std::vector<uint8_t> data;
    bool keyframe = false;
  };

  void need(NVENCSTATUS status, const char *what) const {
    if (status == NV_ENC_SUCCESS) return;
    const char *detail = session ? api.nvEncGetLastErrorString(session) : nullptr;
    throw std::runtime_error(std::string(what) + " failed with " + std::to_string(status) + (detail && *detail ? std::string(", ") + detail : ""));
  }
  Picture &at(uint64_t frame) { return pictures[frame % pictures.size()]; }

  void open(obs_data_t *settings, obs_encoder_t *encoder) {
    device = static_cast<ID3D11Device *>(gs_get_device_obj());
    device->GetImmediateContext(&context);
    // The driver may use the device outside the graphics context, where a busy graphics card can make it wait.
    Microsoft::WRL::ComPtr<ID3D10Multithread> threads;
    if (FAILED(device->QueryInterface(IID_PPV_ARGS(&threads)))) throw std::runtime_error("the device can't be shared between threads");
    threads->SetMultithreadProtected(TRUE);

    NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS opening{NV_ENC_OPEN_ENCODE_SESSION_EX_PARAMS_VER};
    opening.deviceType = NV_ENC_DEVICE_TYPE_DIRECTX;
    opening.device = device;
    opening.apiVersion = NVENCAPI_VERSION;
    const auto opened = api.nvEncOpenEncodeSessionEx(&opening, &session);
    if (opened != NV_ENC_SUCCESS) {
      if (session) api.nvEncDestroyEncoder(session);
      session = nullptr;
      need(opened, "opening the encoder");
    }

    const video_output_info &video = *video_output_get_info(obs_encoder_video(encoder));
    const uint32_t width = video.width, height = video.height;
    NV_ENC_PRESET_CONFIG preset{NV_ENC_PRESET_CONFIG_VER};
    preset.presetCfg.version = NV_ENC_CONFIG_VER;
    need(api.nvEncGetEncodePresetConfigEx(session, NV_ENC_CODEC_H264_GUID, NV_ENC_PRESET_P4_GUID, NV_ENC_TUNING_INFO_HIGH_QUALITY, &preset), "reading the preset");
    NV_ENC_CONFIG config = preset.presetCfg;
    config.profileGUID = NV_ENC_H264_PROFILE_HIGH_GUID;
    config.gopLength = std::max(1u, video.fps_num / video.fps_den);
    config.frameIntervalP = 1;
    auto &rate = config.rcParams;
    rate.rateControlMode = NV_ENC_PARAMS_RC_VBR;
    rate.averageBitRate = 0;
    rate.vbvBufferSize = 0;
    rate.maxBitRate = uint32_t(obs_data_get_int(settings, "max_bitrate") * 1000);
    rate.targetQuality = uint8_t(obs_data_get_int(settings, "target_quality"));
    rate.multiPass = NV_ENC_MULTI_PASS_DISABLED;
    rate.qpMapMode = NV_ENC_QP_MAP_DELTA;
    rate.enableLookahead = 0;
    rate.enableAQ = 1;
    rate.aqStrength = 8;
    rate.enableTemporalAQ = 0;
    auto &h264 = config.encodeCodecConfig.h264Config;
    h264.idrPeriod = config.gopLength;
    h264.sliceMode = 3;
    h264.sliceModeData = 1;
    h264.useBFramesAsRef = NV_ENC_BFRAME_REF_MODE_DISABLED;
    h264.outputPictureTimingSEI = 1;
    auto &colour = h264.h264VUIParameters;
    colour.videoSignalTypePresentFlag = 1;
    colour.videoFullRangeFlag = video.range == VIDEO_RANGE_FULL;
    colour.colourDescriptionPresentFlag = 1;
    colour.colourPrimaries = NV_ENC_VUI_COLOR_PRIMARIES_BT709;
    colour.transferCharacteristics = NV_ENC_VUI_TRANSFER_CHARACTERISTIC_BT709;
    colour.colourMatrix = NV_ENC_VUI_MATRIX_COEFFS_BT709;

    NV_ENC_INITIALIZE_PARAMS start{NV_ENC_INITIALIZE_PARAMS_VER};
    start.encodeGUID = NV_ENC_CODEC_H264_GUID;
    start.presetGUID = NV_ENC_PRESET_P4_GUID;
    start.tuningInfo = NV_ENC_TUNING_INFO_HIGH_QUALITY;
    start.encodeWidth = start.darWidth = width;
    start.encodeHeight = start.darHeight = height;
    start.frameRateNum = video.fps_num;
    start.frameRateDen = video.fps_den;
    start.enablePTD = 1;
    start.encodeConfig = &config;
    need(api.nvEncInitializeEncoder(session, &start), "starting the encoder");

    const CD3D11_TEXTURE2D_DESC shape(DXGI_FORMAT_NV12, width, height, 1, 1, D3D11_BIND_RENDER_TARGET);
    for (Picture &picture : pictures) {
      if (FAILED(device->CreateTexture2D(&shape, nullptr, &picture.input))) throw std::runtime_error("no memory for its frames");
      NV_ENC_REGISTER_RESOURCE resource{NV_ENC_REGISTER_RESOURCE_VER};
      resource.resourceType = NV_ENC_INPUT_RESOURCE_TYPE_DIRECTX;
      resource.resourceToRegister = picture.input.Get();
      resource.width = width;
      resource.height = height;
      resource.bufferFormat = NV_ENC_BUFFER_FORMAT_NV12;
      resource.bufferUsage = NV_ENC_INPUT_IMAGE;
      need(api.nvEncRegisterResource(session, &resource), "registering a frame");
      picture.registered = resource.registeredResource;
      NV_ENC_CREATE_BITSTREAM_BUFFER buffer{NV_ENC_CREATE_BITSTREAM_BUFFER_VER};
      need(api.nvEncCreateBitstreamBuffer(session, &buffer), "making a buffer");
      picture.output = buffer.bitstreamBuffer;
    }
    uint32_t size = 0;
    headers.resize(1024);
    NV_ENC_SEQUENCE_PARAM_PAYLOAD payload{NV_ENC_SEQUENCE_PARAM_PAYLOAD_VER};
    payload.inBufferSize = uint32_t(headers.size());
    payload.spsppsBuffer = headers.data();
    payload.outSPSPPSPayloadSize = &size;
    need(api.nvEncGetSequenceParams(session, &payload), "reading the headers");
    headers.resize(size);
  }

  void close() {
    if (!session) return;
    if (!broken) try {
      while (returned < submitted) read(at(returned++));
    } catch (const std::exception &) {
    }
    for (Picture &picture : pictures) {
      if (picture.mapped) api.nvEncUnmapInputResource(session, picture.mapped);
      if (picture.registered) api.nvEncUnregisterResource(session, picture.registered);
      if (picture.output) api.nvEncDestroyBitstreamBuffer(session, picture.output);
    }
    api.nvEncDestroyEncoder(session);
    session = nullptr;
  }

  void encodeTaken() {
    for (; submitted < taken; submitted++) {
      Picture &next = at(submitted);
      NV_ENC_MAP_INPUT_RESOURCE mapping{NV_ENC_MAP_INPUT_RESOURCE_VER};
      mapping.registeredResource = next.registered;
      need(api.nvEncMapInputResource(session, &mapping), "mapping a frame");
      next.mapped = mapping.mappedResource;
      D3D11_TEXTURE2D_DESC shape;
      next.input->GetDesc(&shape);
      NV_ENC_PIC_PARAMS picture{NV_ENC_PIC_PARAMS_VER};
      picture.inputBuffer = next.mapped;
      picture.bufferFmt = NV_ENC_BUFFER_FORMAT_NV12;
      picture.inputWidth = picture.inputPitch = shape.Width;
      picture.inputHeight = shape.Height;
      picture.inputTimeStamp = uint64_t(next.pts);
      picture.frameIdx = uint32_t(submitted);
      picture.outputBitstream = next.output;
      picture.pictureStruct = NV_ENC_PIC_STRUCT_FRAME;
      need(api.nvEncEncodePicture(session, &picture), "encoding a frame");
    }
  }

  void read(Picture &picture) {
    NV_ENC_LOCK_BITSTREAM lock{NV_ENC_LOCK_BITSTREAM_VER};
    lock.outputBitstream = picture.output;
    need(api.nvEncLockBitstream(session, &lock), "reading a frame");
    const auto *bytes = static_cast<const uint8_t *>(lock.bitstreamBufferPtr);
    picture.data.assign(bytes, bytes + lock.bitstreamSizeInBytes);
    picture.keyframe = lock.pictureType == NV_ENC_PIC_TYPE_IDR;
    need(api.nvEncUnlockBitstream(session, picture.output), "releasing a frame");
    need(api.nvEncUnmapInputResource(session, std::exchange(picture.mapped, nullptr)), "releasing a frame's picture");
  }

  const NV_ENCODE_API_FUNCTION_LIST &api;
  void *session = nullptr;
  ID3D11Device *device = nullptr;
  Microsoft::WRL::ComPtr<ID3D11DeviceContext> context;
  std::vector<uint8_t> headers;
  // One batch is taken while the one before it is encoded.
  std::array<Picture, 2 * batch> pictures;
  uint64_t taken = 0, submitted = 0, returned = 0;
};
}

void registerBatchedNvenc(const char *id, void (*stopped)()) {
  static void (*report)() = nullptr;
  report = stopped;
  obs_encoder_info info{};
  info.id = id;
  info.type = OBS_ENCODER_VIDEO;
  info.codec = "h264";
  info.caps = OBS_ENCODER_CAP_PASS_TEXTURE;
  info.get_name = [](void *) { return "AcroClip NVENC H.264"; };
  info.create = [](obs_data_t *settings, obs_encoder_t *encoder) -> void * {
    try {
      return new BatchedNvenc(settings, encoder);
    } catch (const std::exception &error) {
      blog(LOG_WARNING, "The batched NVENC encoder can't be used: %s", error.what());
      return nullptr;
    }
  };
  info.destroy = [](void *data) { delete static_cast<BatchedNvenc *>(data); };
  // libOBS waits for itself when a texture encoder fails, so it never hears about that.
  info.encode_texture2 = [](void *data, encoder_texture *texture, int64_t pts, uint64_t key, uint64_t *nextKey, encoder_packet *packet, bool *received) {
    *nextKey = key;
    auto &encoder = *static_cast<BatchedNvenc *>(data);
    if (!encoder.broken) try {
      *received = encoder.encode(texture->tex[0], pts, *packet);
    } catch (const std::exception &error) {
      blog(LOG_ERROR, "The batched NVENC encoder stopped: %s", error.what());
      encoder.broken = true;
      report();
    }
    return true;
  };
  info.get_extra_data = [](void *data, uint8_t **bytes, size_t *size) {
    const auto &headers = static_cast<BatchedNvenc *>(data)->extraData();
    *bytes = const_cast<uint8_t *>(headers.data());
    *size = headers.size();
    return !headers.empty();
  };
  obs_register_encoder(&info);
}
}
