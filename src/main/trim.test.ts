import { describe, expect, it } from "vitest";
import { nearestFrame, planTrim } from "./trim";
import type { PacketPoint, TrimSource, TrimStream } from "./trim";

function stream(index: number, type: string, codec: string): TrimStream {
   return {
      index,
      type,
      codec,
      pixelFormat: type === "video" ? "yuv420p" : "",
      width: type === "video" ? 1920 : 0,
      height: type === "video" ? 1080 : 0,
      sampleAspectRatio: "1:1",
      colorPrimaries: "",
      colorTransfer: "",
      colorSpace: "",
      colorRange: "",
      chromaLocation: "",
      fieldOrder: "progressive",
      frameRate: type === "video" ? 30 : 0,
      rotation: 0,
      timecode: false,
      sampleRate: type === "audio" ? 48000 : 0,
      channels: type === "audio" ? 2 : 0,
      channelLayout: "",
      timeBase: 1 / 90000,
      startTime: 0,
      attachedPicture: false,
      default: true,
      title: "",
   };
}
function source(overrides: Partial<TrimSource> = {}, codec = "h264"): TrimSource {
   return {
      path: "clip.mp4",
      extension: ".mp4",
      duration: 10,
      startOffset: 0,
      streams: [stream(0, "video", codec), stream(1, "audio", "aac"), stream(2, "audio", "aac")],
      ...overrides,
   };
}
function packets(seconds = 10, keyEvery = 30): PacketPoint[] {
   return Array.from({ length: seconds * 30 }, (_, frame) => ({ time: frame / 30, order: frame / 30, key: frame % keyEvery === 0, duration: 1 / 30 }));
}
/** Two B-frames shown before each P-frame, and before each later keyframe when groups are open. */
function reordered(open = false): PacketPoint[] {
   return packets().map((packet, index) => {
      const place = index % 30;
      const anchor = place % 3 === 0;
      const order = anchor ? (place === 0 && !open ? index : index - 2.5) : place > 27 && !open ? index : index + 0.6;
      return { ...packet, order };
   });
}
const plan = (start: number, end: number, value = source(), list = packets()) => planTrim(value, start, end, list, list);

describe("trim planning", () => {
   it("encodes only up to the first keyframe and copies the rest", () => {
      const result = plan(2.5, 7.5);
      expect(result.kind).toBe("cut");
      if (result.kind !== "cut") return;
      expect(result.spans.map(({ start, end, encode }) => [start, end, encode])).toEqual([
         [2.5, 3, true],
         [3, 7.5, false],
      ]);
      expect(result.encodedSeconds).toBeCloseTo(0.5);
      expect(result.spans[0]!.readStart).toBe(2);
      expect(result.copiedChecks).toEqual(expect.arrayContaining([3, 7.5 - 1 / 30]));
      expect(result.encodedChecks).toEqual(expect.arrayContaining([2.5]));
   });
   it("treats an end a moment past the probed length as the clip's end", () => {
      // Chromium can report a few frames more than ffprobe.
      const result = plan(3, 10.04);
      expect(result.kind === "cut" && result.spans.map(({ start, end, encode }) => [start, end, encode])).toEqual([[3, 10, false]]);
   });
   it("cuts other codecs too when no frame needs encoding", () => {
      expect(plan(3, 10, source({}, "hevc")).kind).toBe("cut");
   });
   it("copies up to the last frame that needs nothing after the cut, and encodes the reordered rest", () => {
      const result = plan(2.5, 7.4, source(), reordered());
      expect(result.kind).toBe("cut");
      if (result.kind !== "cut") return;
      const copied = result.spans.find((span) => !span.encode)!;
      expect(copied.end).toBeCloseTo(7 + 10 / 30);
      expect(result.spans.at(-1)).toMatchObject({ start: copied.end, encode: true });
      expect(result.end).toBeCloseTo(7.4);
   });
   it("widens to clean cuts instead of joining an encoded start to a keyframe with frames ahead of it", () => {
      const open = reordered(true);
      const result = plan(2.5, 7.4, source(), open);
      expect(result.kind === "cut" && result.spans.map(({ encode }) => encode)).toEqual([false]);
      expect(result.kind === "cut" && result.start).toBe(2);
   });
   it("cuts codecs it can't encode from the keyframe before the chosen range", () => {
      const result = plan(2.5, 7.5, source({}, "hevc"));
      expect(result.kind).toBe("cut");
      if (result.kind !== "cut") return;
      expect(result.spans.map(({ start, end, encode }) => [start, end, encode])).toEqual([[2, 7.5, false]]);
      expect([result.start, result.end]).toEqual([2, 7.5]);
      expect(result.extended).toBeCloseTo(0.5);
      expect(result.encodedSeconds).toBe(0);
   });
   it("keeps a keyframe cut on the chosen side of frames that decode after the next keyframe", () => {
      const reordered = packets().map((packet) => (Math.abs(packet.time - (8 - 1 / 30)) < 1e-9 ? { ...packet, order: 8.01 } : packet));
      const result = plan(2.5, 7.99, source({}, "av1"), reordered);
      expect(result.kind === "cut" && result.end).toBeCloseTo(8 + 1 / 30);
   });
   it("re-encodes interlaced H.264 at the cuts like any other H.264 clip", () => {
      const value = source();
      value.streams[0]!.fieldOrder = "tt";
      const result = plan(2.5, 7.5, value);
      expect(result.kind === "cut" && result.extended).toBe(0);
   });
   it("trims a clip whose only extra track is a timecode", () => {
      expect(plan(2.5, 7.5, source({ streams: [...source().streams, { ...stream(3, "data", "unknown"), timecode: true }] })).kind).toBe("cut");
   });
   it("keeps tracks a trim couldn't carry and formats it can't write untouched", () => {
      expect(plan(2.5, 7.5, source({ streams: [...source().streams, stream(3, "subtitle", "mov_text")] })).kind).toBe("unsupported");
      expect(plan(2.5, 7.5, source({ streams: [stream(0, "video", "h264"), stream(1, "audio", "pcm_s16le")] })).kind).toBe("unsupported");
      expect(plan(2.5, 7.5, source({ extension: ".avi" })).kind).toBe("unsupported");
      expect(plan(2.5, 7.5, source({ streams: [stream(1, "audio", "aac")] })).kind).toBe("unsupported");
   });
   it("keeps the first frame when a clip's video starts after zero", () => {
      const late = packets().map((packet) => ({ ...packet, time: packet.time + 0.07, order: packet.order + 0.07 }));
      expect(nearestFrame(late, 0, 10)).toBeCloseTo(0.07);
      expect(nearestFrame(late, 10, 10)).toBe(10);
   });
});
