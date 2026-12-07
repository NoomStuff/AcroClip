import { describe, expect, it, vi } from "vitest";
import { OpenWith } from "./open-with";
import type { OpenWithPlatform } from "./open-with";

const app = (id: string, isDefault = false) => ({ id, name: id.toUpperCase(), icon: "", isDefault });

describe("open with", () => {
   it("opens only an app it listed", async () => {
      const platform: OpenWithPlatform = {
         list: vi.fn(async () => ({ apps: [app("vlc", true), app("mpv")], canChoose: true })),
         open: vi.fn(async () => undefined),
      };
      const openWith = new OpenWith(platform);
      await openWith.list("C:\\Clips\\a.mp4");
      await openWith.open("C:\\Clips\\a.mp4", "mpv");
      expect(platform.open).toHaveBeenCalledWith("C:\\Clips\\a.mp4", app("mpv"));
      // An id the renderer made up, such as a path to some other program, never reaches the system.
      await expect(openWith.open("C:\\Clips\\a.mp4", "C:\\Windows\\System32\\cmd.exe")).rejects.toThrow(/no longer available/);
      expect(platform.open).toHaveBeenCalledTimes(1);
   });
});
