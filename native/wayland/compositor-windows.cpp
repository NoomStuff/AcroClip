// SPDX-License-Identifier: GPL-2.0-or-later
#include "compositor-windows.hpp"
#include "../vendor/json.hpp"
#include <cstdlib>
#include <cstring>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

namespace acroclip::wayland {
namespace {
using json = nlohmann::json;
std::string environment(const char *name) {
  const char *value = std::getenv(name);
  return value ? value : "";
}
std::string hyprlandSocket() {
  const auto runtime = environment("XDG_RUNTIME_DIR"), instance = environment("HYPRLAND_INSTANCE_SIGNATURE");
  return runtime.empty() || instance.empty() ? "" : runtime + "/hypr/" + instance + "/.socket.sock";
}
class Socket {
public:
  explicit Socket(const std::string &path) {
    sockaddr_un address{};
    address.sun_family = AF_UNIX;
    if (path.empty() || path.size() >= sizeof(address.sun_path))
      return;
    std::memcpy(address.sun_path, path.c_str(), path.size() + 1);
    fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0)
      return;
    // A desktop that hangs must not hang the source list with it.
    timeval limit{0, 500000};
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &limit, sizeof(limit));
    if (connect(fd, reinterpret_cast<sockaddr *>(&address), sizeof(address)) != 0)
      close();
  }
  ~Socket() { close(); }
  Socket(const Socket &) = delete;
  Socket &operator=(const Socket &) = delete;
  bool send(const std::string &data) {
    size_t done = 0;
    while (fd >= 0 && done < data.size()) {
      const auto count = ::send(fd, data.data() + done, data.size() - done, MSG_NOSIGNAL);
      if (count <= 0)
        return false;
      done += size_t(count);
    }
    return fd >= 0;
  }
  /** Up to `limit` bytes, or to the end of the stream when `exact` is false. */
  std::string receive(size_t limit, bool exact) {
    std::string result;
    char buffer[16384];
    while (fd >= 0 && result.size() < limit) {
      const auto count = recv(fd, buffer, std::min(sizeof(buffer), limit - result.size()), 0);
      if (count <= 0)
        break;
      result.append(buffer, size_t(count));
    }
    return exact && result.size() != limit ? std::string() : result;
  }

private:
  void close() {
    if (fd >= 0)
      ::close(fd);
    fd = -1;
  }
  int fd = -1;
};
constexpr size_t replyLimit = 8 * 1024 * 1024;
void collectSway(const json &node, std::map<std::string, CompositorWindow> &result) {
  if (!node.is_object())
    return;
  const auto identifier = node.find("foreign_toplevel_identifier");
  if (identifier != node.end() && identifier->is_string()) {
    CompositorWindow window;
    if (const auto pid = node.find("pid"); pid != node.end() && pid->is_number_integer() && pid->get<int64_t>() > 0)
      window.pid = pid->get<uint32_t>();
    window.foreground = node.value("focused", false);
    window.fullscreen = node.value("fullscreen_mode", 0) > 0;
    result[identifier->get<std::string>()] = window;
  }
  for (const char *children : {"nodes", "floating_nodes"})
    if (const auto list = node.find(children); list != node.end() && list->is_array())
      for (const auto &child : *list)
        collectSway(child, result);
}
} // namespace

std::map<std::string, CompositorWindow> parseHyprlandClients(const std::string &reply) {
  std::map<std::string, CompositorWindow> result;
  const auto clients = json::parse(reply, nullptr, false);
  if (!clients.is_array())
    return result;
  for (const auto &client : clients) try {
      const auto identifier = client.value("stableId", std::string());
      const auto pid = client.value("pid", int64_t(0));
      if (identifier.empty() || pid <= 0 || !client.value("mapped", true))
        continue;
      CompositorWindow window;
      window.pid = uint32_t(pid);
      window.foreground = client.value("focusHistoryID", -1) == 0;
      // 1 is maximised, 2 is fullscreen and 3 is both.
      const auto mode = client.find("fullscreen");
      if (mode != client.end())
        window.fullscreen = mode->is_boolean() ? mode->get<bool>() : mode->is_number_integer() && (mode->get<int>() & 2);
      result[identifier] = window;
    } catch (const json::exception &) {
      // One odd window must not hide the others.
    }
  return result;
}
std::map<std::string, CompositorWindow> parseSwayTree(const std::string &reply) {
  std::map<std::string, CompositorWindow> result;
  const auto tree = json::parse(reply, nullptr, false);
  try {
    collectSway(tree, result);
  } catch (const json::exception &) {
  }
  return result;
}
bool compositorWindowsAvailable() { return !hyprlandSocket().empty() || !environment("SWAYSOCK").empty(); }
std::map<std::string, CompositorWindow> compositorWindows() {
  if (const auto path = hyprlandSocket(); !path.empty()) {
    Socket socket(path);
    return socket.send("j/clients") ? parseHyprlandClients(socket.receive(replyLimit, false)) : std::map<std::string, CompositorWindow>{};
  }
  Socket socket(environment("SWAYSOCK"));
  // i3-ipc: magic, payload length, message type 4 (GET_TREE).
  const uint32_t header[2] = {0, 4};
  std::string request = "i3-ipc";
  request.append(reinterpret_cast<const char *>(header), sizeof(header));
  if (!socket.send(request))
    return {};
  const auto answer = socket.receive(6 + sizeof(header), true);
  if (answer.size() != 6 + sizeof(header) || answer.compare(0, 6, "i3-ipc") != 0)
    return {};
  uint32_t length = 0;
  std::memcpy(&length, answer.data() + 6, sizeof(length));
  return length && length <= replyLimit ? parseSwayTree(socket.receive(length, true)) : std::map<std::string, CompositorWindow>{};
}
} // namespace acroclip::wayland
