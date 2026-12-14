import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GameCandidate } from "../shared/types";
import { CaptureSources } from "./capture-sources";

const electron = vi.hoisted(() => {
   const icon = { isEmpty: () => false, resize: () => ({ toDataURL: () => "data:image/png;base64,icon" }) };
   const display = {
      id: 7,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      size: { width: 1920, height: 1080 },
      scaleFactor: 1,
      nativeOrigin: { x: 0, y: 0 },
      label: "",
      internal: false,
   };
   interface Frame {
      id: string;
      name: string;
      display_id: string;
      thumbnail: { toDataURL: () => string };
   }
   const defaults: Frame[] = [
      { id: "screen:0:0", name: "Screen 1", display_id: "7", thumbnail: { toDataURL: () => "" } },
      { id: "window:42:0", name: "Application", display_id: "", thumbnail: { toDataURL: () => "" } },
   ];
   const queued = new Map<string, Frame[]>();
   const kind = (frame: Frame) => frame.id.split(":")[0]!;
   return {
      icon,
      generic: { ...icon, resize: () => ({ toDataURL: () => "data:image/png;base64,generic" }) },
      display,
      queued,
      queue(frames: Frame[]) {
         for (const type of ["screen", "window"])
            queued.set(
               type,
               frames.filter((frame) => kind(frame) === type)
            );
      },
      getAllDisplays: vi.fn(() => [display]),
      getFileIcon: vi.fn(async () => icon),
      getSources: vi.fn(async (options: { types: string[] }): Promise<Frame[]> =>
         options.types.flatMap((type) => {
            const frames = queued.get(type);
            queued.delete(type);
            return frames ?? defaults.filter((frame) => kind(frame) === type);
         })
      ),
   };
});
vi.mock("electron", () => ({
   app: { getFileIcon: (file: string) => (file.includes(".acroclip-generic-") ? Promise.resolve(electron.generic) : electron.getFileIcon()) },
   desktopCapturer: { getSources: electron.getSources },
   nativeImage: { createEmpty: () => ({ toDataURL: () => "" }) },
   screen: {
      getAllDisplays: electron.getAllDisplays,
      dipToScreenRect: (_window: unknown, bounds: unknown) => bounds,
   },
}));

const application: GameCandidate = { id: "window:42:0", name: "Application", pid: 88, executable: "C:\\Game.exe", foreground: true, fullscreen: false };
function recorder() {
   return {
      capturableApplications: vi.fn(async (): Promise<GameCandidate[]> => [application]),
      applicationCandidates: vi.fn(async (): Promise<GameCandidate[]> => []),
      capabilities: vi.fn(async () => ({ supported: true, hardwareEncoders: [], recommended: "standard" as const, message: "" })),
   };
}
beforeEach(() => {
   electron.getAllDisplays.mockReset().mockReturnValue([electron.display]);
   electron.getSources.mockClear();
   electron.queued.clear();
   electron.getFileIcon.mockReset().mockResolvedValue(electron.icon);
});
afterEach(() => vi.restoreAllMocks());

describe.skipIf(process.platform !== "win32")("Windows source discovery", () => {
   it("retains an unknown executable's identity while its native process is unchanged", async () => {
      const native = recorder();
      native.capturableApplications.mockResolvedValue([{ ...application, executable: "" }]);
      const sources = new CaptureSources(native, () => "999");
      const first = await sources.list();
      const now = Date.now();
      const time = vi.spyOn(Date, "now").mockReturnValue(now + 1000);
      expect((await sources.list())[1]?.applicationId).toBe(first[1]?.applicationId);
      native.capturableApplications.mockResolvedValue([{ ...application, executable: "", pid: 99 }]);
      time.mockReturnValue(now + 2000);
      expect((await sources.list())[1]?.applicationId).not.toBe(first[1]?.applicationId);
   });

   it("hydrates an Electron-owned window without replacing Electron's capture identity", async () => {
      electron.queue([{ id: "window:42:1", name: "Application", display_id: "", thumbnail: { toDataURL: () => "" } }]);
      const sources = new CaptureSources(recorder(), () => "999");
      const list = await sources.list();
      expect(list[0]).toMatchObject({ id: "window:42:1", processId: 88 });
      await expect.poll(() => sources.cached[0]?.appIcon).toBe("data:image/png;base64,icon");
      expect(sources.cached[0]?.id).toBe("window:42:1");
   });

   it("rejects preview when a window handle now belongs to a different process", async () => {
      const native = recorder();
      const sources = new CaptureSources(native, () => "999");
      await sources.list();
      native.capturableApplications.mockResolvedValue([{ ...application, pid: 99 }]);
      expect(await sources.preview(application.id)).toEqual([]);
   });
});

describe.skipIf(process.platform !== "linux")("Wayland portal ownership", () => {
   it("does not open an Electron picker when only the session type advertises Wayland", async () => {
      vi.stubEnv("WAYLAND_DISPLAY", "");
      vi.stubEnv("XDG_SESSION_TYPE", "wayland");
      try {
         const sources = new CaptureSources(recorder(), () => "999");
         expect(await sources.list(true)).toEqual([]);
         expect(electron.getSources).not.toHaveBeenCalled();
      } finally {
         vi.unstubAllEnvs();
      }
   });
});

describe("capture window exclusion", () => {
   it("excludes the application's own window by its media source identity", async () => {
      const native = recorder();
      native.capturableApplications.mockResolvedValue([application]);
      const sources = new CaptureSources(native, () => "42");
      expect((await sources.list()).some((source) => source.id === "window:42:0")).toBe(false);
   });
});

describe.skipIf(process.platform !== "linux")("Linux source discovery", () => {
   it("offers only application windows the native recorder can identify", async () => {
      const native = recorder();
      native.capturableApplications.mockResolvedValue([application]);
      expect((await new CaptureSources(native, () => "999").list()).map((source) => source.id)).toEqual(["screen:0:0", "window:42:0"]);
      native.capturableApplications.mockResolvedValue([]);
      expect((await new CaptureSources(native, () => "999").list()).map((source) => source.id)).toEqual(["screen:0:0"]);
   });
});

describe.skipIf(process.platform !== "linux")("Linux scaled display coordinates", () => {
   it("uses native pixel origins instead of multiplying mixed-scale logical positions", async () => {
      electron.getAllDisplays.mockReturnValue([
         {
            ...electron.display,
            bounds: { x: 1280, y: 0, width: 1093, height: 614 },
            size: { width: 1093, height: 614 },
            nativeOrigin: { x: 1920, y: 0 },
            scaleFactor: 1.25,
         },
      ]);
      const screen = (await new CaptureSources(recorder(), () => "999").list())[0]!;
      expect(screen.bounds).toEqual({ x: 1920, y: 0, width: 1366, height: 768 });
      expect(screen.pixelSize).toEqual({ width: 1366, height: 768 });
   });
});

describe.skipIf(process.platform === "darwin")("screen names", () => {
   it("names screens after their monitor, since Chromium numbers them by enumeration order", async () => {
      const second = { ...electron.display, id: 8, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, nativeOrigin: { x: 1920, y: 0 } };
      const frames = (labels: [string, string]) => {
         electron.queue([
            { id: "screen:1:0", name: "Screen 1", display_id: "7", thumbnail: { toDataURL: () => "" } },
            { id: "screen:2:0", name: "Screen 2", display_id: "8", thumbnail: { toDataURL: () => "" } },
         ]);
         electron.getAllDisplays.mockReturnValue([
            { ...electron.display, label: labels[0] },
            { ...second, label: labels[1] },
         ]);
      };
      frames(["LG Electronics LG ULTRAGEAR", "DELL P2419H"]);
      expect((await new CaptureSources(recorder(), () => "999").list()).filter((source) => source.kind === "screen").map((source) => source.name)).toEqual([
         "LG ULTRAGEAR",
         "DELL P2419H",
      ]);
      frames(["DELL P2419H", "DELL P2419H"]);
      expect((await new CaptureSources(recorder(), () => "999").list()).filter((source) => source.kind === "screen").map((source) => source.name)).toEqual([
         "Screen 1",
         "Screen 2",
      ]);
   });
});

describe("application processes", () => {
   it("remembers the process behind a window after the window leaves the list", () => {
      const sources = new CaptureSources(recorder(), () => "999");
      sources.cached = [
         { id: "screen:0:0", name: "Screen 1", kind: "screen", thumbnail: "" },
         { id: "window:42:0", name: "Starfall", kind: "app", thumbnail: "", processId: 88 },
      ];
      sources.cached = [];
      expect(sources.processOf("window:42:0")).toBe(88);
      expect(sources.processOf("screen:0:0")).toBeUndefined();
   });
});
