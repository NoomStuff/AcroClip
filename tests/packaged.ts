import "../scripts/interactive-test-guard";
import { _electron as electron, chromium, expect } from "@playwright/test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { createServer } from "node:net";
import sharp from "sharp";
import { defaultPreferences } from "../src/shared/defaults";
import { packagedShareSource } from "./packaged-share-source";
import { closeTestApplication } from "../scripts/close-test-application";

// runner supplies a private X11/PulseAudio fixture and explicit software opt-in.
if (process.platform !== "win32" && process.platform !== "linux") throw new Error("Packaged capture verification requires Windows or Linux X11");
const linux = process.platform === "linux";
if (linux && process.env["ACROCLIP_PACKAGED_PRIVATE_X11"] !== "1") throw new Error("Use scripts/test-linux-packaged.py for isolated Linux capture.");
const profile = await mkdtemp(join(tmpdir(), "acroclip-packaged-"));
const collection = join(profile, "clips");
const executable = resolve(process.env["ACROCLIP_PACKAGED_EXE"] ?? (linux ? "release/linux-unpacked/acroclip" : "release/win-unpacked/AcroClip.exe"));
await mkdir(collection);
await writeFile(
   join(profile, "preferences.json"),
   JSON.stringify({
      ...defaultPreferences,
      collection,
      setupComplete: true,
      clipSeconds: 10,
      quality: "low",
      shortcut: "Control+Alt+Shift+F12",
      notificationStartBanner: false,
      notificationStartSound: false,
      notificationStopBanner: false,
      notificationStopSound: false,
      notificationSaveBanner: false,
      notificationSaveSound: false,
      notificationErrorBanner: true as const,
      notificationErrorSound: false,
      allowSoftwareEncoder: linux || process.env["ACROCLIP_PACKAGED_TEST_SOFTWARE"] === "1",
   })
);
const portable = process.env["ACROCLIP_PACKAGED_PORTABLE"] === "1";
/** Ends a portable copy together with its launcher, like signing out does, and returns the folder it leaves in temp. */
async function abandonPortable(): Promise<string> {
   const temp = tmpdir();
   const before = new Set(await readdir(temp));
   const abandoned = join(profile, "abandoned");
   const launcher = spawn(executable, ["--disable-gpu-sandbox"], {
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: abandoned, ACROCLIP_COLLECTION: join(abandoned, "clips") },
   });
   let folder = "";
   await expect
      .poll(
         async () => {
            const name = (await readdir(temp)).find((name) => !before.has(name) && existsSync(join(temp, name, "app", "AcroClip-app.exe")));
            if (name) folder = join(temp, name);
            return !!name && existsSync(join(abandoned, "instance-owner"));
         },
         { timeout: 60000 }
      )
      .toBe(true);
   await promisify(execFile)("taskkill", ["/F", "/T", "/PID", String(launcher.pid)], { windowsHide: true });
   assert(existsSync(folder), "Ending the launcher must leave its folder behind for this check to mean anything");
   return folder;
}
let closeApplication: (() => Promise<void>) | undefined;
let startAgain: (() => Promise<void>) | undefined;
try {
   let page;
   if (portable) {
      const leftover = await abandonPortable();
      const reservation = createServer();
      await new Promise<void>((resolve, reject) => {
         reservation.once("error", reject);
         reservation.listen(0, "127.0.0.1", resolve);
      });
      const address = reservation.address();
      if (!address || typeof address === "string") throw new Error("Could not reserve a portable test port");
      await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
      const launcher = spawn(executable, [`--remote-debugging-port=${address.port}`, "--disable-gpu-sandbox"], {
         windowsHide: true,
         stdio: "ignore",
         env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile, ACROCLIP_COLLECTION: collection },
      });
      closeApplication = async () => {
         if (launcher.exitCode === null) launcher.kill();
      };
      const endpoint = `http://127.0.0.1:${address.port}`;
      const deadline = Date.now() + 60000;
      while (true) {
         try {
            if ((await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1000) })).ok) break;
         } catch {}
         if (Date.now() >= deadline) throw new Error("Portable application did not open its test connection");
         await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const browser = await chromium.connectOverCDP(endpoint);
      page = browser.contexts()[0]?.pages()[0];
      if (!page) throw new Error("Portable application did not open its window");
      const portablePage = page;
      await expect.poll(() => existsSync(leftover), { timeout: 60000, message: "A portable copy must remove what an earlier one left in temp" }).toBe(false);
      startAgain = async () => {
         const second = spawn(executable, ["--disable-gpu-sandbox"], {
            windowsHide: true,
            stdio: "ignore",
            env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile, ACROCLIP_COLLECTION: collection },
         });
         const code = await Promise.race([
            new Promise<number | null>((resolve) => second.once("exit", resolve)),
            new Promise<"still running">((resolve) => setTimeout(() => resolve("still running"), 60000)),
         ]);
         if (code !== 0) second.kill();
         assert.equal(code, 0, "Starting the portable again must hand over to the running copy and exit");
      };
      closeApplication = async () => {
         await portablePage.evaluate(() => window.acroClip.exit()).catch(() => undefined);
         await browser.close().catch(() => undefined);
         if (launcher.exitCode === null) launcher.kill();
      };
   } else {
      // Playwright attaches to the Electron runtime. On Windows the product exe is the splash
      // launcher in front of it, which does not pass the runtime's debugger output on.
      const runtime = join(dirname(executable), "AcroClip-app.exe");
      const application = await electron.launch({
         executablePath: !linux && existsSync(runtime) ? runtime : executable,
         args: linux ? ["--no-sandbox", "--disable-gpu-sandbox"] : ["--disable-gpu-sandbox"],
         env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile, ACROCLIP_COLLECTION: collection },
      });
      closeApplication = async () => {
         await closeTestApplication(application);
      };
      page = await application.firstWindow();
   }
   await page.waitForFunction(() => !!window.acroClip);
   const sources = await page.evaluate(() => window.acroClip.sources());
   const source = sources.find((item) => item.kind === "screen");
   assert(source, "A screen source must be available");
   await page.evaluate(async (id) => {
      const state = await window.acroClip.state();
      await window.acroClip.savePreferences({ ...state.preferences, sourceId: id, sourceKind: "screen" });
   }, source.id);
   await page.evaluate(async () => {
      const starting = window.acroClip.startRecording();
      const state = await window.acroClip.state();
      let blocked = false;
      try {
         await window.acroClip.savePreferences({ ...state.preferences, quality: "high" });
      } catch {
         blocked = true;
      }
      if (!blocked) throw new Error("Settings changed during capture startup");
      await starting;
   });
   await expect.poll(() => page.evaluate(async () => (await window.acroClip.state()).recorder.state), { timeout: 30000 }).toBe("recording");
   if (linux) await page.evaluate(() => window.acroClip.window("minimize"));
   await expect.poll(() => page.evaluate(async () => (await window.acroClip.state()).recorder.availableSeconds), { timeout: 30000 }).toBeGreaterThanOrEqual(5);
   // Saving starts programs from the unpacked folder, so it fails if the second start deleted them.
   await startAgain?.();
   await page.evaluate(() => window.acroClip.saveClip());
   await page.waitForTimeout(1000);
   await page.evaluate(async () => {
      await window.acroClip.saveClip();
      await window.acroClip.stopRecording();
   });
   await expect
      .poll(
         () =>
            page.evaluate(async () => {
               const state = await window.acroClip.state();
               return state.clips.length === 2 && state.recorder.pendingSaves === 0;
            }),
         { timeout: 60000 }
      )
      .toBe(true);
   const state = await page.evaluate(() => window.acroClip.state());
   assert.equal(state.recorder.state, "stopped");
   assert.equal(state.recorder.availableSeconds, 0);
   for (const saved of state.clips) assert.equal(saved.source, "Desktop", "Each completed screen clip must use the stable Desktop source name");
   const clip = state.clips[0]!;
   assert(clip.duration >= 4, "Queued capture must retain footage when stopped");
   assert(clip.tracks.length >= 2, "Master and capture audio must exist");
   const hash = (data: Buffer) => createHash("sha256").update(data).digest("hex");
   const originalHash = hash(await readFile(clip.path));
   const ffmpeg = portable
      ? resolve("release/win-unpacked/resources/media/ffmpeg.exe")
      : join(dirname(executable), "resources/media", linux ? "ffmpeg" : "ffmpeg.exe");
   for (const saved of state.clips) await promisify(execFile)(ffmpeg, ["-v", "error", "-i", saved.path, "-f", "null", "-"], { windowsHide: true });
   if (linux) {
      const frame = await promisify(execFile)(
         ffmpeg,
         // Footage starts before minimization, so assert on the recent desktop fixture, not that earlier moment.
         ["-v", "error", "-sseof", "-1", "-i", clip.path, "-frames:v", "1", "-c:v", "png", "-threads", "1", "-f", "image2pipe", "-"],
         { encoding: "buffer", maxBuffer: 4 * 1024 * 1024 }
      );
      const pixels = await sharp(frame.stdout).greyscale().raw().toBuffer();
      assert(pixels.length > 0, "The packaged capture must decode real pixels");
      const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
      const evidence = process.env["ACROCLIP_TEST_EVIDENCE"];
      if (evidence) {
         await writeFile(join(evidence, "capture-frame.png"), frame.stdout);
         await copyFile(clip.path, join(evidence, `packaged-capture${extname(clip.path)}`));
         await writeFile(join(evidence, "report.json"), JSON.stringify({ source, recorder: state.recorder, mean, clip }, null, 2));
      }
      assert(mean > 10, "The packaged X11 fixture must appear in the captured frame");
   }
   if (linux || process.env["ACROCLIP_PACKAGED_PRIVATE_AUDIO"] === "1") {
      for (const track of [0, 1]) {
         const audio = await promisify(execFile)(ffmpeg, ["-hide_banner", "-i", clip.path, "-map", `0:a:${track}`, "-af", "volumedetect", "-f", "null", "-"]);
         const level = /mean_volume: (-?[\d.]+) dB/.exec(audio.stderr)?.[1];
         assert(level && Number(level) > -40 && Number(level) < -15, "The private tone must exist in both master and isolated capture audio");
      }
   }
   const shareSource = await packagedShareSource(page, ffmpeg, clip);
   const shareSourceHash = hash(await readFile(shareSource.path));
   await page.evaluate((id) => window.acroClip.createShareable(id, 1), shareSource.id);
   await expect
      .poll(() => page.evaluate(async (id) => (await window.acroClip.state()).clips.find((item) => item.id === id)?.shareables.length, shareSource.id), {
         timeout: 120000,
      })
      .toBe(1)
      .catch(async (error: unknown) => {
         const current = await page.evaluate(() => window.acroClip.state());
         const clips = current.clips.map((item) => ({ id: item.id, path: item.path, size: item.size, shareables: item.shareables.length }));
         throw new Error(
            `${error instanceof Error ? error.message : String(error)}
Share source: ${JSON.stringify({ id: shareSource.id, path: shareSource.path })}
Clips: ${JSON.stringify(clips)}
Jobs: ${JSON.stringify(current.jobs)}`
         );
      });
   const updated = await page.evaluate(() => window.acroClip.state());
   const shareable = updated.clips.find((item) => item.id === shareSource.id)!.shareables[0]!;
   assert((await stat(shareable.path)).size <= 1_000_000);
   assert.equal(hash(await readFile(clip.path)), originalHash);
   assert.equal(hash(await readFile(shareSource.path)), shareSourceHash);
   await promisify(execFile)(ffmpeg, ["-v", "error", "-i", shareable.path, "-f", "null", "-"], { windowsHide: true });
   const url = await page.evaluate((file) => window.acroClip.playback(file), clip.path);
   await page.evaluate(async (url) => {
      const video = document.createElement("video");
      video.dataset["packagedPlayback"] = "original";
      document.body.appendChild(video);
      await new Promise<void>((resolve, reject) => {
         video.onloadeddata = () => resolve();
         video.onerror = () => reject(new Error("Packaged original playback failed"));
         video.src = url;
      });
      if (video.videoWidth === 0) throw new Error("Playback did not decode a video frame");
      await video.play();
      if (video.muted || video.paused) throw new Error("Original playback did not start with audio enabled");
   }, url);
   await expect
      .poll(() => page.evaluate(() => document.querySelector<HTMLVideoElement>('video[data-packaged-playback="original"]')?.currentTime ?? 0), {
         timeout: 10000,
      })
      .toBeGreaterThan(0.25);
   await page.evaluate(() => {
      const video = document.querySelector<HTMLVideoElement>('video[data-packaged-playback="original"]');
      video?.pause();
      video?.remove();
   });
   console.log(
      `Packaged capture, repeated saves followed by stop, separate audio, full decoding, playback, and size-limited sharing passed. Isolated files: ${profile}`
   );
} catch (error) {
   console.error("Packaged application verification failed before cleanup:", error);
   throw error;
} finally {
   await closeApplication?.();
}
