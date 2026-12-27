// SPDX-License-Identifier: GPL-2.0-or-later
// Mux protocol follows OBS Studio's ffmpeg-mux/ffmpeg-mux.h, Copyright Lain Bailey.
#include "clip-writer.hpp"
#include "clip-tags.hpp"
#include "clip-timing.hpp"
#include <algorithm>
#include <cctype>
#include <chrono>
#include <cstdlib>
#include <filesystem>
#include <map>
#include <memory>
#include <stdexcept>
#include <util/base.h>
#include <util/pipe.h>
#ifndef _WIN32
#include <cerrno>
#include <fcntl.h>
#include <unistd.h>
#endif

namespace acroclip {
namespace {
struct PacketInfo {
  int64_t pts, dts;
  uint32_t size, index;
  int type;
  bool keyframe;
};

bool writePacket(os_process_pipe_t *pipe, const encoder_packet &packet,
                 int64_t offset) {
  PacketInfo info{};
  info.pts = packet.pts;
  info.dts = packet.dts;
  info.size = uint32_t(packet.size);
  info.index = uint32_t(packet.track_idx);
  info.type = packet.type == OBS_ENCODER_VIDEO ? 0 : 1;
  info.keyframe = packet.keyframe;
  info.pts -= offset;
  info.dts -= offset;
  return os_process_pipe_write(pipe, reinterpret_cast<uint8_t *>(&info),
                               sizeof(info)) == sizeof(info) &&
         os_process_pipe_write(pipe, packet.data, packet.size) == packet.size;
}

// The picture size tells both files of one save apart, and sizes only grow while a source stays the same.
std::string earlierPath(const std::string &path, const Stream &stream) {
  const auto extension = utf8Path(path).extension().string();
  const auto stem = path.substr(0, path.size() - extension.size()) + " (" + std::to_string(stream.width) + "x" + std::to_string(stream.height) + ")";
  auto free = stem + extension;
  for (int number = 2; std::filesystem::exists(utf8Path(free)); number++)
    free = stem + " (" + std::to_string(number) + ")" + extension;
  return free;
}

#ifndef _WIN32
// Linux may hold a new file in memory for half a minute, and a power cut would take it. A slow drive needs seconds to
// confirm a write, so nothing waits for this. Windows lets nobody open a file during a flush, which would hold up the library.
void flushInBackground(std::filesystem::path path) {
  std::thread([path = std::move(path)] {
    const int file = open(path.c_str(), O_RDONLY | O_CLOEXEC);
    if (file < 0)
      return;
    fsync(file);
    close(file);
  }).detach();
}

// POSIX rename overwrites, and a hard link doesn't. Drives without links, like exFAT, reserve the name with an empty file and replace that.
void publishWithoutOverwrite(const std::filesystem::path &source, const std::filesystem::path &destination) {
  std::error_code unlinked;
  std::filesystem::create_hard_link(source, destination, unlinked);
  if (!unlinked) {
    std::filesystem::remove(source);
    return;
  }
  if (unlinked == std::errc::file_exists)
    throw std::filesystem::filesystem_error("The clip name was taken", source, destination, unlinked);
  const int reserved = open(destination.c_str(), O_CREAT | O_EXCL | O_WRONLY | O_CLOEXEC, 0644);
  if (reserved < 0)
    throw std::filesystem::filesystem_error("The clip name could not be reserved", source, destination, std::error_code(errno, std::generic_category()));
  close(reserved);
  std::error_code failed;
  std::filesystem::rename(source, destination, failed);
  if (!failed)
    return;
  std::error_code ignored;
  std::filesystem::remove(destination, ignored);
  throw std::filesystem::filesystem_error("The clip could not get its final name", source, destination, failed);
}
#endif
}

Packet::Packet(const encoder_packet &value, std::shared_ptr<Stream> stream) : stream(std::move(stream)) {
  auto copy = value;
  obs_encoder_packet_ref(&p, &copy);
}
Packet::Packet(Packet &&value) noexcept : p(value.p), stream(std::move(value.stream)), gapFrames(value.gapFrames) { value.p = {}; }
Packet::Packet(const Packet &value) : Packet(value.p, value.stream) { gapFrames = value.gapFrames; }
Packet::~Packet() {
  if (p.data)
    obs_encoder_packet_release(&p);
}

ClipWriter::ClipWriter(std::string executable, Completion completion)
    : executable(std::move(executable)), completion(std::move(completion)) {
  thread = std::thread([this] { run(); });
}
ClipWriter::~ClipWriter() { finish(); }
void ClipWriter::accept() { pendingRequests++; }
int ClipWriter::pending() const { return pendingRequests.load(); }
void ClipWriter::reject(const ClipRequest &request, const std::string &error) {
  ClipResult result;
  result.request = request;
  result.error = error;
  completion(result);
  pendingRequests--;
}
void ClipWriter::submit(ClipJob job) {
  {
    std::lock_guard<std::mutex> lock(mutex);
    if (closing)
      throw std::runtime_error("The clip writer is shutting down");
    jobs.emplace_back(std::move(job));
  }
  wake.notify_one();
}
size_t ClipWriter::retainedBytes(int64_t oldestSharedUsec) {
  std::lock_guard<std::mutex> lock(mutex);
  size_t total = 0;
  auto add = [&](const ClipJob &job) {
    for (const auto &packet : job.packets)
      if (packet.p.sys_dts_usec < oldestSharedUsec)
        total += packet.p.size;
  };
  for (const auto &job : jobs)
    add(job);
  if (writing)
    add(*writing);
  return total;
}
void ClipWriter::resetOverlap() {
  if (pending())
    throw std::runtime_error("Wait for clip saves to finish before restarting");
  previousEnd = 0;
}
void ClipWriter::finish() {
  {
    std::lock_guard<std::mutex> lock(mutex);
    closing = true;
  }
  wake.notify_one();
  if (thread.joinable())
    thread.join();
}
void ClipWriter::run() {
  for (;;) {
    ClipJob job;
    {
      std::unique_lock<std::mutex> lock(mutex);
      wake.wait(lock, [this] { return closing || !jobs.empty(); });
      if (jobs.empty() && closing)
        return;
      job = std::move(jobs.front());
      jobs.pop_front();
      writing = &job;
    }
    ClipResult result;
    try {
      result = write(job);
    } catch (const std::exception &error) {
      result.request = job.request;
      result.error = error.what();
    }
    {
      std::lock_guard<std::mutex> lock(mutex);
      writing = nullptr;
    }
    if (!result.alreadySaved)
      completion(result);
    pendingRequests--;
#ifndef _WIN32
    if (result.saved)
      flushInBackground(utf8Path(result.request.path));
#endif
  }
}

ClipResult ClipWriter::write(ClipJob &job) {
  if (auto *gate = std::getenv("ACROCLIP_NATIVE_TEST_WRITER_GATE")) {
    for (int i = 0; i < 1000 && !std::filesystem::exists(utf8Path(gate)); i++)
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
  }
  ClipResult result;
  result.request = job.request;
  result.secondsSinceCapture = job.secondsSinceCapture;
  if (job.packets.empty() || job.packets.front().stream->headers.empty() ||
      job.audioNames.size() + 1 != job.packets.front().stream->headers.size())
    throw std::runtime_error("The saved clip has incomplete encoded media");
  Stream &stream = *job.packets.front().stream;
  const int64_t jobStart = job.packets.front().p.sys_dts_usec;
  size_t start = 0;
  int64_t cutoff = job.reduceOverlap ? previousEnd.load() : 0;
  if (cutoff)
    for (size_t i = 0; i < job.packets.size(); i++)
      if (job.packets[i].p.type == OBS_ENCODER_VIDEO &&
          job.packets[i].p.keyframe && job.packets[i].p.sys_dts_usec <= cutoff)
        start = i;
  result.overlapSeconds =
      cutoff > 0 ? std::max(0., double(std::min(cutoff, job.end) -
                                     job.packets[start].p.sys_dts_usec) /
                                   1000000.)
                 : 0.;
  if (job.request.earlier) {
    if (stream.savedFrom <= jobStart || job.end - job.packets[start].p.sys_dts_usec < shortestPartUsec) {
      result.alreadySaved = true;
      return result;
    }
    job.request.path = result.request.path = earlierPath(job.request.path, stream);
  }
  // The muxer picks its container from the temporary file's extension.
  auto extension = utf8Path(job.request.path).extension().string();
  std::transform(extension.begin(), extension.end(), extension.begin(),
                 [](unsigned char c) { return char(std::tolower(c)); });
  if (extension != ".mkv" && extension != ".mp4")
    throw std::runtime_error("Clips can be saved as MKV or MP4 only");
  std::string temporary = job.request.path + ".saving" + extension;
  const auto destinationTaken = [&] {
    return std::filesystem::exists(utf8Path(job.request.path));
  };
  if (destinationTaken())
    throw std::runtime_error(
        "A file already exists at the clip destination. The existing file was "
        "preserved");
  struct Cleanup {
    const std::string &path;
    bool keep = false;
    ~Cleanup() {
      std::error_code ignored;
      if (!keep)
        std::filesystem::remove(utf8Path(path), ignored);
    }
  } cleanup{temporary};
  using Arguments =
      std::unique_ptr<os_process_args_t, decltype(&os_process_args_destroy)>;
  Arguments arguments(os_process_args_create(executable.c_str()),
                      &os_process_args_destroy);
  auto add = [&](std::string value) {
    os_process_args_add_arg(arguments.get(), value.c_str());
  };
  add(temporary);
  add("1");
  add(std::to_string(stream.headers.size() - 1));
  add("h264");
  add("10000");
  add(std::to_string(stream.width));
  add(std::to_string(stream.height));
  for (auto value : {1, 1, 1, 1, 1, 0})
    add(std::to_string(value));
  add(std::to_string(stream.fps));
  add("1");
  add("0");
  if (stream.headers.size() > 1) {
    add("aac");
    for (const auto &name : job.audioNames) {
      add(name);
      add("160");
      add("48000");
      add("1024");
#if LIBOBS_API_VER >= MAKE_SEMANTIC_VERSION(32, 2, 0)
      // The pinned OBS 30 muxer has no initial-padding argument.
      add("0");
#endif
      add("2");
    }
  }
  add("");
  add(extension == ".mp4" ? mp4MuxerSettings : "");
  using Pipe =
      std::unique_ptr<os_process_pipe_t, decltype(&os_process_pipe_destroy)>;
  Pipe pipe(os_process_pipe_create2(arguments.get(), "w"),
            &os_process_pipe_destroy);
  bool okay = bool(pipe);
  if (pipe) {
    for (size_t i = 0; i < stream.headers.size(); i++) {
      encoder_packet packet{};
      packet.data = stream.headers[i].data();
      packet.size = stream.headers[i].size();
      packet.type = i ? OBS_ENCODER_AUDIO : OBS_ENCODER_VIDEO;
      packet.track_idx = i ? i - 1 : 0;
      packet.timebase_den = 1;
      if (!writePacket(pipe.get(), packet, 0))
        okay = false;
    }
    const auto &first = job.packets[start];
    std::map<std::pair<int, size_t>, int64_t> lastDts;
    for (size_t i = start; i < job.packets.size(); i++) {
      const auto &packet = job.packets[i].p;
      const int64_t offset =
          clipOrigin(first.p.dts, first.p.timebase_den, packet.timebase_den) +
          gapTicks(job.packets[i].gapFrames - first.gapFrames, first.p.timebase_num, first.p.timebase_den,
                   packet.timebase_num, packet.timebase_den);
      const auto track = std::make_pair(int(packet.type), packet.track_idx);
      const auto previous = lastDts.find(track);
      // Audio that started just before the source came back would overlap the footage before the gap.
      if (packet.type == OBS_ENCODER_AUDIO && previous != lastDts.end() && packet.dts - offset <= previous->second)
        continue;
      lastDts[track] = packet.dts - offset;
      if (!writePacket(pipe.get(), packet, offset)) {
        okay = false;
        break;
      }
    }
    if (first.p.timebase_den)
      result.gapSeconds = double(job.packets.back().gapFrames - first.gapFrames) *
                          (first.p.timebase_num ? first.p.timebase_num : 1) / first.p.timebase_den;
    int code = os_process_pipe_destroy(pipe.release());
    okay = okay && code == 0;
  }
  okay = okay && clipCompleted(temporary);
  if (okay && extension == ".mp4" && !job.request.tag.empty() && !appendMp4Tag(temporary, "acroclip", job.request.tag))
    blog(LOG_WARNING, "The clip was saved without its AcroClip tag");
  if (!okay) {
    uint64_t needed = 0;
    for (size_t i = start; i < job.packets.size(); i++)
      needed += job.packets[i].p.size;
    std::error_code ignored;
    const auto folder = utf8Path(temporary).parent_path();
    std::filesystem::remove(utf8Path(temporary), ignored);
    std::error_code unknown;
    const auto space = std::filesystem::space(folder, unknown);
    result.error = !unknown && space.available < needed + needed / 50 + 65536
                       ? "The drive is full. Free up some space, then save again"
                       : "The clip could not be finalized. Check free storage and "
                         "folder permissions";
    return result;
  }
  if (destinationTaken())
    throw std::runtime_error(
        "A file already exists at the clip destination. The existing file was "
        "preserved");
  // A finished file that fails to publish stays on disk rather than being lost.
  cleanup.keep = true;
#ifdef _WIN32
  std::filesystem::rename(utf8Path(temporary), utf8Path(job.request.path));
#else
  publishWithoutOverwrite(utf8Path(temporary), utf8Path(job.request.path));
#endif
  previousEnd = std::max(previousEnd.load(), job.end);
  if (job.streamEnded)
    stream.savedFrom = std::min(stream.savedFrom.load(), jobStart);
  result.saved = true;
  return result;
}
}
