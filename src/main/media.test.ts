import { describe, it, expect } from "vitest";
import { chooseShareRung, mediaFailure } from "./media";

describe("ffmpeg failures", () => {
   it("keeps why ffmpeg stopped, not every broken frame of a damaged video", () => {
      const stderr = [
         "it with size 47432",
         "[h264 @ 0000020b707b0c40] missing picture in access unit with size 46450",
         "    Last message repeated 1 times",
         "[h264 @ 0000020b707b0c40] error while decoding MB 46 31, bytestream -29",
         "[vist#0:0/h264 @ 0000020b6eff7680] [dec:h264 @ 0000020b712c0940] Decode error rate 0.75 exceeds maximum 0.666667",
         "[vist#0:0/h264 @ 0000020b6eff7680] [dec:h264 @ 0000020b712c0940] Task finished with error code: -1145393733 (Error number -1145393733 occurred)",
         "[vist#0:0/h264 @ 0000020b6eff7680] [dec:h264 @ 0000020b712c0940] Terminating thread with return code -1145393733 (Error number -1145393733 occurred)",
         "",
      ].join("\r\n");
      expect(mediaFailure(stderr)).toBe("error while decoding MB 46 31, bytestream -29 Decode error rate 0.75 exceeds maximum 0.666667");
      expect(mediaFailure("[mov,mp4,m4a,3gp,3g2,mj2 @ 0000025dbbf9eb00] moov atom not found\n")).toBe("moov atom not found");
      expect(mediaFailure("")).toBe("");
   });
});

describe("shareable size steps", () => {
   const steps = (width: number, height: number, frameRate: number) =>
      [20, 35, 41, 50].map((quantizer) => {
         const rung = chooseShareRung({ width, height, frameRate }, quantizer);
         return rung.frameRate ? `${rung.lines}@${rung.frameRate}` : String(rung.lines);
      });
   it("drops lines, then frames, as fewer bits are left for each block", () => {
      expect(steps(2560, 1440, 60)).toEqual(["1080", "720", "540", "540@30"]);
      expect(steps(1920, 1080, 30)).toEqual(["1080", "720", "540", "540"]);
   });
   it("steps portrait video down by its width", () => {
      expect(steps(1080, 1920, 60)).toEqual(steps(1920, 1080, 60));
   });
   it("caps high frame rates at 60", () => {
      expect(steps(1920, 1080, 144)).toEqual(["1080@60", "720@60", "540@60", "540@30"]);
   });
});
