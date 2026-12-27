import { createHash } from "node:crypto";
import { chmod, link, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { renameSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { app, net } from "electron";
import type * as NodeFs from "node:fs";
import type * as FileOperations from "node:fs/promises";
import { UpdateManager, fetchAvailableUpdate, testUpdateServer } from "./update-manager";
import { Updates } from "./updates";

vi.mock("electron", () => ({ app: { isPackaged: true, getVersion: () => "0.14.1", getPath: vi.fn() }, net: { fetch: vi.fn() } }));
vi.mock("node:fs", async (original) => {
   const actual = await original<typeof NodeFs>();
   return { ...actual, existsSync: (path: string) => path.endsWith("app-update.yml") || actual.existsSync(path) };
});
vi.mock("node:fs/promises", async (original) => {
   const actual = await original<typeof FileOperations>();
   return { ...actual, link: vi.fn(actual.link) };
});
const automatic = await vi.hoisted(async () => {
   const { EventEmitter } = await import("node:events");
   return Object.assign(new EventEmitter(), { setFeedURL: vi.fn(), checkForUpdates: vi.fn(), quitAndInstall: vi.fn() });
});
vi.mock("electron-updater", () => ({ autoUpdater: automatic }));
const folders: string[] = [];
afterEach(async () => {
   vi.useRealTimers();
   vi.unstubAllEnvs();
   vi.resetAllMocks();
   automatic.removeAllListeners();
   Reflect.deleteProperty(automatic, "installerPath");
   for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
});
const release = { version: "0.15.0", name: "next", url: "https://github.com/NoomStuff/AcroClip/releases/tag/v0.15.0", mode: "releases" as const };
function manager() {
   const send = vi.fn();
   return { manager: new UpdateManager((status) => send("update:status", status)), send };
}
it.skipIf(process.platform === "darwin")("keeps one automatic download active and associates readiness with the downloaded version", async () => {
   vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "");
   vi.stubEnv("APPIMAGE", "/test/app");
   Object.defineProperty(process, "resourcesPath", { value: tmpdir(), configurable: true });
   let finish!: () => void;
   automatic.checkForUpdates.mockResolvedValueOnce({
      downloadPromise: new Promise<void>((resolve) => {
         finish = resolve;
      }),
   });
   const { manager: updates, send } = manager();
   await updates.offer(release);
   await vi.waitFor(() => expect(automatic.checkForUpdates).toHaveBeenCalledTimes(1));
   await updates.offer(release);
   const next = { ...release, version: "0.16.0" };
   await updates.offer(next);
   expect(automatic.checkForUpdates).toHaveBeenCalledTimes(1);
   automatic.emit("download-progress", { percent: 50 });
   expect(send).toHaveBeenLastCalledWith("update:status", expect.objectContaining({ version: release.version, phase: "downloading" }));
   automatic.emit("update-downloaded", { version: release.version });
   expect(updates.isReady).toBe(false);
   expect(() => updates.install()).toThrow("isn't ready");
   automatic.checkForUpdates.mockResolvedValueOnce({ downloadPromise: Promise.resolve([]) });
   finish();
   await vi.waitFor(() => expect(automatic.checkForUpdates).toHaveBeenCalledTimes(2));
   automatic.emit("update-downloaded", { version: next.version });
   expect(updates.isReady).toBe(true);
   await updates.offer(next);
   expect(automatic.checkForUpdates).toHaveBeenCalledTimes(2);
   expect(automatic.listenerCount("download-progress")).toBe(1);
   expect(automatic.listenerCount("update-downloaded")).toBe(1);
});

it.skipIf(process.platform !== "win32").each(["headers", "release body", "download body"])("cancels stalled portable %s and allows a retry", async (stage) => {
   vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "portable.exe");
   const folder = await mkdtemp(join(tmpdir(), "attacut-update-"));
   folders.push(folder);
   vi.mocked(app.getPath).mockReturnValue(folder);
   const name = `AcroClip-windows-${process.arch}-portable.exe`;
   const response =
      stage === "release body"
         ? new Response(new ReadableStream())
         : Response.json({
              assets: [{ name, browser_download_url: "https://example.com/app", digest: "sha256:" + "a".repeat(64) }],
           });
   if (stage === "headers") vi.mocked(net.fetch).mockImplementationOnce(() => new Promise(() => {}));
   else vi.mocked(net.fetch).mockResolvedValueOnce(response);
   vi.mocked(net.fetch).mockResolvedValueOnce(new Response(new ReadableStream()));
   const { manager: updates } = manager();
   await updates.offer(release);
   vi.useFakeTimers();
   const pending = updates.downloadPortable(release.version);
   const rejected = expect(pending).rejects.toThrow("stalled");
   // File creation uses real I/O before the body watchdog starts.
   if (stage === "download body") await vi.waitFor(() => expect(net.fetch).toHaveBeenCalledTimes(2));
   await vi.advanceTimersByTimeAsync(31_000);
   await rejected;
   expect(vi.mocked(net.fetch).mock.calls[0]![1]!.signal!.aborted).toBe(true);
   expect((await readdir(folder)).some((file) => file.endsWith(".part"))).toBe(false);
   vi.mocked(net.fetch).mockReset().mockRejectedValue(new Error("Retry reached network"));
   await expect(updates.downloadPortable(release.version)).rejects.toThrow("Retry reached network");
});
it.skipIf(process.platform !== "win32").each(["checksum", "interrupted", "success", "success on exFAT"])("portable download: %s", async (scenario) => {
   vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "portable.exe");
   const folder = await mkdtemp(join(tmpdir(), "attacut-update-"));
   folders.push(folder);
   vi.mocked(app.getPath).mockReturnValue(folder);
   const bytes = Buffer.from("verified executable");
   const name = `AcroClip-windows-${process.arch}-portable.exe`;
   const local = `AcroClip-${release.version}-windows-${process.arch}-portable.exe`;
   await writeFile(join(folder, local), "existing download");
   vi.mocked(net.fetch).mockResolvedValueOnce(
      Response.json({
         assets: [{ name, browser_download_url: "https://example.com/app", digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") }],
      })
   );
   const body =
      scenario === "interrupted"
         ? new ReadableStream({
              start(controller) {
                 controller.enqueue(bytes);
              },
              pull(controller) {
                 controller.error(new Error("lost connection"));
              },
           })
         : scenario === "checksum"
           ? Buffer.from("corrupt")
           : bytes;
   vi.mocked(net.fetch).mockResolvedValueOnce(new Response(body));
   const { manager: updates, send } = manager();
   await updates.offer(release);
   if (scenario === "success on exFAT") vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("EISDIR: link"), { code: "EISDIR" }));
   if (scenario.startsWith("success")) {
      await updates.downloadPortable(release.version);
      expect(await readFile(updates.downloadedPath!)).toEqual(bytes);
      expect(send).toHaveBeenLastCalledWith("update:status", expect.objectContaining({ phase: "downloaded", percent: 100 }));
   } else {
      await expect(updates.downloadPortable(release.version)).rejects.toThrow();
      expect(updates.downloadedPath).toBeNull();
      expect(send).toHaveBeenLastCalledWith("update:status", expect.objectContaining({ phase: "error" }));
   }
   expect(await readFile(join(folder, local), "utf8")).toBe("existing download");
   expect((await readdir(folder)).some((file) => file.endsWith(".part"))).toBe(false);
});

it.skipIf(process.platform === "darwin")("shares ready state and asks before restarting through the recording-safe boundary", async () => {
   vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "");
   vi.stubEnv("APPIMAGE", "/test/app");
   Object.defineProperty(process, "resourcesPath", { value: tmpdir(), configurable: true });
   vi.mocked(net.fetch).mockResolvedValueOnce(
      Response.json({
         tag_name: "v0.15.0",
         name: "Next",
         html_url: "https://github.com/NoomStuff/AcroClip/releases/tag/v0.15.0",
         draft: false,
         prerelease: false,
      })
   );
   let finish!: () => void;
   automatic.checkForUpdates.mockResolvedValueOnce({
      downloadPromise: new Promise<void>((resolve) => {
         finish = resolve;
      }),
   });
   const profile = await mkdtemp(join(tmpdir(), "acroclip-update-record-"));
   folders.push(profile);
   vi.mocked(app.getPath).mockReturnValue(profile);
   const updates = new Updates(() => {});
   await updates.check();
   await vi.waitFor(() => expect(updates.state.state).toBe("downloading"));
   automatic.emit("update-downloaded", { version: "0.15.0" });
   finish();
   expect(updates.state.state).toBe("ready");
   const recover = vi.fn();
   const messages: string[] = [];
   await updates.install({ prepare: async () => false, recover });
   expect(automatic.quitAndInstall).not.toHaveBeenCalled();
   expect(updates.state.state).toBe("ready");
   await updates.install({
      prepare: async (progress) => {
         progress("Finishing clip save");
         messages.push(updates.state.message);
         return true;
      },
      recover,
   });
   expect(messages).toEqual(["Finishing clip save"]);
   expect(automatic.quitAndInstall).toHaveBeenCalledWith(true, true);
   expect(updates.state.state).toBe("installing");
   expect(JSON.parse(await readFile(join(profile, "update-install.json"), "utf8"))).toMatchObject({ fromVersion: "0.14.1", targetVersion: "0.15.0" });
   // electron-updater reports a failed installer launch as an error instead of quitting.
   automatic.emit("error", new Error("spawn EACCES"));
   expect(recover).toHaveBeenCalledOnce();
   expect(updates.state).toMatchObject({ state: "error", version: "0.15.0" });
   await vi.waitFor(async () => expect(await readdir(profile)).toEqual([]));
});

it.skipIf(process.platform !== "linux").each(["installs", "download gone", "folder read-only", "install fails"])(
   "never leaves an AppImage without an app: %s",
   async (scenario) => {
      const apps = await mkdtemp(join(tmpdir(), "acroclip-appimage-"));
      const downloads = await mkdtemp(join(tmpdir(), "acroclip-appimage-download-"));
      folders.push(apps, downloads);
      const appImage = join(apps, "AcroClip.AppImage");
      const download = join(downloads, "AcroClip-linux-x64.AppImage");
      await writeFile(appImage, "old");
      if (scenario !== "download gone") await writeFile(download, "new");
      if (scenario === "folder read-only") await chmod(apps, 0o555);
      vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "");
      vi.stubEnv("APPIMAGE", appImage);
      Object.defineProperty(process, "resourcesPath", { value: tmpdir(), configurable: true });
      const updater = Object.assign(automatic, { installerPath: download });
      // What electron-updater does: delete the old app first, then move the new one over it.
      updater.quitAndInstall.mockImplementation(() => {
         if (scenario === "install fails") return void updater.emit("error", new Error("busy"));
         expect(dirname(dirname(updater.installerPath))).toBe(apps);
         unlinkSync(appImage);
         renameSync(updater.installerPath, appImage);
      });
      updater.checkForUpdates.mockResolvedValueOnce(null);
      const { manager: updates } = manager();
      updates.offer(release);
      await vi.waitFor(() => expect(updater.checkForUpdates).toHaveBeenCalled());
      updater.emit("update-downloaded", { version: release.version });
      const failed = vi.fn();
      const install = () => updates.install(failed);
      if (scenario === "download gone") expect(install).toThrow("Check for updates to download it again.");
      else if (scenario === "folder read-only") expect(install).toThrow("Download it from the release page.");
      else install();
      expect(failed).toHaveBeenCalledTimes(scenario === "install fails" ? 1 : 0);
      expect(await readFile(appImage, "utf8")).toBe(scenario === "installs" ? "new" : "old");
      expect(await readdir(apps)).toEqual(["AcroClip.AppImage"]);
      await chmod(apps, 0o755);
      expect(await readdir(downloads)).toEqual(["folder read-only", "install fails"].includes(scenario) ? ["AcroClip-linux-x64.AppImage"] : []);
   }
);

it("reports an install that did not change the version on the next launch", async () => {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-update-review-"));
   folders.push(profile);
   vi.mocked(app.getPath).mockReturnValue(profile);
   const updates = new Updates(() => {});
   const record = join(profile, "update-install.json");
   expect(await updates.reviewPreviousInstall()).toBeNull();
   await writeFile(record, JSON.stringify({ fromVersion: "0.14.1", targetVersion: "0.15.0", startedAt: Date.now() }));
   expect(await updates.reviewPreviousInstall()).toMatch("0.15.0 didn't install");
   expect(await readdir(profile)).toEqual([]);
   for (const fromVersion of ["0.14.0", "0.13.0"]) {
      await writeFile(record, JSON.stringify({ fromVersion, targetVersion: "0.14.1", startedAt: Date.now() }));
      expect(await updates.reviewPreviousInstall()).toBeNull();
   }
   await writeFile(record, "not json");
   expect(await updates.reviewPreviousInstall()).toBeNull();
   expect(await readdir(profile)).toEqual([]);
});

it("only serves updates from a local server during tests", async () => {
   expect(testUpdateServer({ ACROCLIP_UPDATE_SERVER: "http://127.0.0.1:4000/" })).toBeNull();
   expect(testUpdateServer({ ACROCLIP_TEST: "1", ACROCLIP_UPDATE_SERVER: "http://127.0.0.1:4000/" })).toBe("http://127.0.0.1:4000");
   expect(testUpdateServer({ ACROCLIP_TEST: "1", ACROCLIP_UPDATE_SERVER: "https://example.com/" })).toBeNull();
});

it.skipIf(process.platform !== "win32").each(["destination", "temporary"])("keeps another download's %s created in flight", async (scope) => {
   vi.stubEnv("PORTABLE_EXECUTABLE_FILE", "/portable.exe");
   const folder = await mkdtemp(join(tmpdir(), "acroclip-update-race-"));
   folders.push(folder);
   vi.mocked(app.getPath).mockReturnValue(folder);
   const name = `AcroClip-windows-${process.arch}-portable.exe`,
      local = `AcroClip-${release.version}-windows-${process.arch}-portable.exe`,
      bytes = Buffer.from("verified package"),
      digest = createHash("sha256").update(bytes).digest("hex");
   vi.mocked(net.fetch).mockResolvedValueOnce(
      Response.json({ assets: [{ name, browser_download_url: "https://example.com/app", digest: `sha256:${digest}` }] })
   );
   const other = join(folder, local + (scope === "temporary" ? ".part" : ""));
   vi.mocked(net.fetch).mockImplementationOnce(async () => {
      await writeFile(other, "Another download owns this");
      return new Response(bytes);
   });
   const { manager: updates } = manager();
   await updates.offer(release);
   await expect(updates.downloadPortable(release.version)).rejects.toThrow();
   expect(await readFile(other, "utf8")).toBe("Another download owns this");
   expect(updates.downloadedPath).toBeNull();
});

it("rejects release links outside this project's releases", async () => {
   for (const html_url of [
      "https://example.com/releases/v99.0.0",
      "http://github.com/NoomStuff/AcroClip/releases/tag/v99.0.0",
      "https://github.com/NoomStuff/Other/releases/tag/v99.0.0",
   ])
      await expect(
         fetchAvailableUpdate("0.14.1", async () => Response.json({ tag_name: "v99.0.0", name: null, html_url, draft: false, prerelease: false }))
      ).rejects.toThrow("unexpected release URL");
});
it("checks in the background without touching the update button, and still answers someone who asks meanwhile", async () => {
   const seen: string[] = [];
   const updates: Updates = new Updates(() => seen.push(updates.state.state));
   const replies: (() => void)[] = [];
   vi.mocked(net.fetch).mockImplementation(
      () =>
         new Promise((resolve) => {
            replies.push(() => resolve(Response.json({ tag_name: "v0.14.1", name: null, html_url: release.url, draft: false, prerelease: false })));
         })
   );
   const background = updates.check(false);
   await vi.waitFor(() => expect(replies).toHaveLength(1));
   expect(seen).toEqual([]);
   const asked = updates.check();
   replies[0]!();
   await background;
   await vi.waitFor(() => expect(replies).toHaveLength(2));
   expect(seen.at(-1)).toBe("checking");
   replies[1]!();
   await asked;
   expect(updates.state.message).toBe("You're up to date");
});
