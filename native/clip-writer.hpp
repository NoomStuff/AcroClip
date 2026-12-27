// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <obs.h>
#include <string>
#include <thread>
#include <vector>

namespace acroclip {

// Footage from one encoder run. One file holds one stream, because the picture size can't change partway through.
struct Stream {
  int width = 0, height = 0, fps = 0;
  std::vector<std::string> audioNames;
  std::vector<std::vector<uint8_t>> headers;
  // Start of the longest saved clip that runs up to the end of this stream.
  std::atomic<int64_t> savedFrom{INT64_MAX};
  Stream(int width, int height, int fps, std::vector<std::string> audioNames)
      : width(width), height(height), fps(fps), audioNames(std::move(audioNames)) {}
};

struct Packet {
  encoder_packet p{};
  std::shared_ptr<Stream> stream;
  // Video frames cut from the timeline before this packet, so footage on both sides of a lost source plays back to back.
  int64_t gapFrames = 0;
  Packet(const encoder_packet &value, std::shared_ptr<Stream> stream);
  Packet(Packet &&value) noexcept;
  Packet(const Packet &value);
  ~Packet();
};

struct ClipRequest {
  std::string id, path, source;
  int64_t end;
  std::string sourceId;
  std::string tag;
  int seconds = 0;
  // The part of a clip from before the picture size changed, saved next to the clip that was asked for.
  bool earlier = false;
};

// The writer only reads sealed job data, never live encoders or capture sources.
struct ClipJob {
  ClipRequest request;
  int64_t end = 0;
  bool reduceOverlap = false;
  // Nothing more is coming in this job's stream.
  bool streamEnded = false;
  double secondsSinceCapture = 0;
  std::vector<Packet> packets;
  std::vector<std::string> audioNames;
};

struct ClipResult {
  ClipRequest request;
  bool saved = false, alreadySaved = false;
  double secondsSinceCapture = 0, overlapSeconds = 0, gapSeconds = 0;
  std::string error;
};

// Footage shorter than this is never its own clip when a size change splits it off.
inline constexpr int64_t shortestPartUsec = 1000000;

class ClipWriter {
public:
  using Completion = std::function<void(const ClipResult &)>;
  ClipWriter(std::string executable, Completion completion);
  ~ClipWriter();
  ClipWriter(const ClipWriter &) = delete;
  ClipWriter &operator=(const ClipWriter &) = delete;

  // Each accepted request ends through submit or reject exactly once, including while awaiting its final packet.
  void accept();
  void reject(const ClipRequest &request, const std::string &error);
  void submit(ClipJob job);
  int pending() const;
  size_t retainedBytes(int64_t oldestSharedUsec);
  void resetOverlap();
  void finish();

private:
  std::string executable;
  Completion completion;
  std::mutex mutex;
  std::condition_variable wake;
  std::deque<ClipJob> jobs;
  const ClipJob *writing = nullptr;
  std::thread thread;
  bool closing = false;
  std::atomic<int> pendingRequests{0};
  std::atomic<int64_t> previousEnd{0};
  void run();
  ClipResult write(ClipJob &job);
};

}
