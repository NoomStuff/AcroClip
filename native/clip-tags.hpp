// SPDX-License-Identifier: GPL-2.0-or-later
#pragma once
#include <cstdint>
#include <filesystem>
#include <fstream>
#include <string>

namespace acroclip {

// MSVC reads std::string paths in the ANSI code page, so UTF-8 names like "Pokémon" need conversion.
inline std::filesystem::path utf8Path(const std::string &path) { return std::filesystem::u8path(path); }

namespace detail {
inline void bigEndian(std::string &out, uint32_t value) {
  for (int shift = 24; shift >= 0; shift -= 8) out.push_back(char((value >> shift) & 0xff));
}
inline std::string box(const char *type, const std::string &payload) {
  std::string out;
  bigEndian(out, uint32_t(8 + payload.size()));
  out.append(type, 4);
  return out + payload;
}
inline uint64_t bigEndian(const unsigned char *bytes, int count) {
  uint64_t value = 0;
  for (int i = 0; i < count; i++) value = (value << 8) | bytes[i];
  return value;
}
struct LastBox {
  std::string type;
  uint64_t offset = 0, size = 0, end = 0;
};
/** The last top-level MP4 box whose header could be read. */
inline LastBox lastBox(std::istream &file, uint64_t length) {
  LastBox last;
  while (last.end + 8 <= length) {
    unsigned char header[16]{};
    file.seekg(std::streamoff(last.end));
    if (!file.read(reinterpret_cast<char *>(header), 8)) return {};
    uint64_t size = bigEndian(header, 4);
    if (size == 1) {
      if (!file.read(reinterpret_cast<char *>(header + 8), 8)) return {};
      size = bigEndian(header + 8, 8);
    }
    if (size < 8) return {};
    last = {std::string(reinterpret_cast<char *>(header) + 4, 4), last.end, size, last.end + size};
  }
  return last;
}
}

// The muxer exits with success when a full drive cut its file short, so the container has to prove it was completed.
// Both formats only get there at the very end: MP4 writes its index last, Matroska fills in the size of everything before.
inline bool clipCompleted(const std::string &path) {
  std::ifstream file(utf8Path(path), std::ios::binary);
  file.seekg(0, std::ios::end);
  if (!file) return false;
  const uint64_t length = uint64_t(file.tellg());
  unsigned char head[64]{};
  file.seekg(0);
  if (!file.read(reinterpret_cast<char *>(head), sizeof(head))) return false;
  if (detail::bigEndian(head, 4) != 0x1a45dfa3) {
    const auto last = detail::lastBox(file, length);
    return last.type == "moov" && last.end == length;
  }
  const size_t segment = 5 + (head[4] & 0x7f);
  if (!(head[4] & 0x80) || segment + 12 > sizeof(head) || detail::bigEndian(head + segment, 4) != 0x18538067 || head[segment + 4] != 1) return false;
  return segment + 12 + detail::bigEndian(head + segment + 5, 7) == length;
}

// Append the box before moov's size grows, so an interrupted call leaves a playable file.
inline bool appendMp4Tag(const std::string &path, const std::string &key, const std::string &value) {
  using detail::bigEndian;
  using detail::box;
  std::fstream file(utf8Path(path), std::ios::in | std::ios::out | std::ios::binary);
  if (!file) return false;
  file.seekg(0, std::ios::end);
  const uint64_t length = uint64_t(file.tellg());
  const detail::LastBox last = detail::lastBox(file, length);
  if (last.type != "moov" || last.end != length) return false;
  std::string keys, ilst;
  bigEndian(keys, 0);
  bigEndian(keys, 1);
  bigEndian(keys, uint32_t(8 + key.size()));
  keys += "mdta" + key;
  std::string data;
  bigEndian(data, 1);
  bigEndian(data, 0);
  data += value;
  const std::string item = box("data", data);
  bigEndian(ilst, uint32_t(8 + item.size()));
  bigEndian(ilst, 1);
  ilst += item;
  std::string handler(8, '\0');
  handler += "mdta";
  handler += std::string(13, '\0');
  const std::string meta = box("meta", std::string(4, '\0') + box("hdlr", handler) + box("keys", keys) + box("ilst", ilst));
  if (last.size + meta.size() > 0xffffffffull) return false;
  file.clear();
  file.seekp(std::streamoff(length));
  if (!file.write(meta.data(), std::streamsize(meta.size()))) return false;
  file.flush();
  std::string size;
  bigEndian(size, uint32_t(last.size + meta.size()));
  file.seekp(std::streamoff(last.offset));
  if (!file.write(size.data(), 4)) return false;
  file.flush();
  return bool(file);
}

}
