import { describe, expect, it } from "vitest";
import type { Clip, SavingClip } from "../../shared/types";
import { landedClip, pendingSaves, trackArrivals } from "./saving-clips";
import type { Arrival } from "./saving-clips";

const clip = (path: string) => ({ id: path, path }) as Clip;
const saving = (id: string, path?: string): SavingClip => ({ id, requestedAt: 0, name: "Desktop", ...(path ? { path } : {}) });

describe("saving clips", () => {
   it("waits for a destination before matching a clip", () => {
      expect(landedClip(saving("a"), [clip("/clips/a.mp4")], "linux")).toBeUndefined();
   });
   it("finds the clip at the save's path, ignoring case off Linux", () => {
      expect(landedClip(saving("a", "C:\\Clips\\A.mp4"), [clip("c:\\clips\\a.mp4")], "win32")?.id).toBe("c:\\clips\\a.mp4");
      expect(landedClip(saving("a", "/clips/A.mp4"), [clip("/clips/a.mp4")], "linux")).toBeUndefined();
   });
   it("drops saves whose clip arrived", () => {
      expect(pendingSaves([saving("a", "/a.mp4"), saving("b")], [clip("/a.mp4")], "linux").map((item) => item.id)).toEqual(["b"]);
   });
   it("hands a clip its save's slot and picture when the save leaves in the same update", () => {
      const tracked = new Map<string, SavingClip>();
      const arrivals = new Map<string, Arrival>();
      trackArrivals(tracked, arrivals, [{ ...saving("a", "/a.mp4"), thumbnail: "data:image/png;base64,AAAA" }, saving("b")], [], "linux");
      trackArrivals(tracked, arrivals, [], [clip("/a.mp4")], "linux");
      expect(arrivals.get("/a.mp4")).toEqual({ layoutKey: "saving:a", thumbnail: "data:image/png;base64,AAAA" });
      expect(tracked.size).toBe(0);
   });
});
