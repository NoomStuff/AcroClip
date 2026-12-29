import { test, expect, _electron as electron } from "@playwright/test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defaultPreferences } from "../../src/shared/defaults";
import { assertSound, recordSources } from "../media-sources";
import { mediaTool } from "./media-tool";

async function launch(profile: string, collection: string) {
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({
         ...defaultPreferences,
         shortcuts: { ...defaultPreferences.shortcuts, toggleRecording: "" },
         audioSourcesVersion: undefined,
         audioSources: [],
         collection,
         setupComplete: true,
         shortcut: "Control+Alt+Shift+F11",
      })
   );
   return electron.launch({
      args: [resolve("."), "--disable-gpu-sandbox"],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile },
   });
}

test("a clip trims as a copy, in place, again from its untrimmed recording, and back to whole", async () => {
   const testInfo = test.info();
   test.setTimeout(120000);
   const profile = await mkdtemp(join(tmpdir(), "acroclip-trim-flow-"));
   const collection = join(profile, "clips");
   await mkdir(collection, { recursive: true });
   const source = join(collection, "Trim moment.mp4");
   await promisify(execFile)(
      mediaTool("ffmpeg"),
      [
         "-v",
         "error",
         "-f",
         "lavfi",
         "-i",
         "testsrc2=size=960x540:rate=30",
         "-f",
         "lavfi",
         "-i",
         "sine=frequency=440:sample_rate=48000",
         "-f",
         "lavfi",
         "-i",
         "sine=frequency=660:sample_rate=48000",
         "-t",
         "10",
         "-map",
         "0",
         "-map",
         "1",
         "-map",
         "2",
         "-c:v",
         "libx264",
         "-preset",
         "ultrafast",
         "-bf",
         "0",
         "-g",
         "30",
         "-sc_threshold",
         "0",
         "-pix_fmt",
         "yuv420p",
         "-c:a",
         "aac",
         "-metadata:s:a:0",
         "title=Game",
         "-metadata:s:a:1",
         "title=Microphone",
         source,
      ],
      { windowsHide: true }
   );
   const desktop = await launch(profile, collection);
   const clips = async () => (await desktop.firstWindow().then((page) => page.evaluate(() => window.acroClip.state()))).clips;
   try {
      const page = await desktop.firstWindow();
      await expect.poll(async () => (await clips()).length).toBe(1);
      await page.getByRole("button", { name: "Library", exact: true }).click();
      await page.getByRole("button", { name: "Actions for Trim moment", exact: true }).click();
      await page.getByRole("menuitem", { name: "Trim clip", exact: true }).click();
      const start = page.getByRole("slider", { name: "Trim start", exact: true });
      const end = page.getByRole("slider", { name: "Trim end", exact: true });
      await expect(start).toBeVisible();
      await expect(page.locator(".viewer-title h1")).toHaveText("Trim moment");
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.readyState)).toBeGreaterThanOrEqual(2);
      await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      await start.focus();
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Shift+ArrowRight");
      await expect(start).toHaveAttribute("aria-valuetext", "0:02.0");
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.currentTime)).toBeCloseTo(2, 1);
      await end.focus();
      for (let press = 0; press < 3; press++) await page.keyboard.press("Shift+ArrowLeft");
      await page.keyboard.press("ArrowRight");
      await expect(end).toHaveAttribute("aria-valuetext", "0:07.0");
      await start.focus();
      await page.keyboard.press("End");
      await expect(start).toHaveAttribute("aria-valuetext", "0:06.9");
      await page.keyboard.press("Home");
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Shift+ArrowRight");
      await page.locator(".player-controls").screenshot({ path: testInfo.outputPath("trim-player.png") });
      await expect(page.getByRole("button", { name: "Show clip in folder", exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Copy clip", exact: true })).toHaveCount(0);
      // A pointer drag here depended on hitting the playhead's dot mid-glide, which flaked under Xvfb.
      const playhead = page.getByRole("slider", { name: "Playback position", exact: true });
      await playhead.focus();
      await page.keyboard.press("End");
      await expect(start).toHaveAttribute("aria-valuetext", "0:02.0");
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.currentTime)).toBeGreaterThan(7);
      expect(await page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.currentTime)).toBeLessThan(7.05);
      await expect(page.getByRole("button", { name: "Next", exact: true })).toBeDisabled();
      await page.getByRole("button", { name: "Play", exact: true }).click();
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => !node.paused && node.currentTime < 3)).toBe(true);
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.paused), { timeout: 15000 }).toBe(true);
      const stopped = await page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.currentTime);
      expect(stopped).toBeGreaterThan(6.95);
      expect(stopped).toBeLessThan(7.05);
      // The bar stays at the end instead of jumping back to where playback began.
      await expect.poll(async () => Number(await page.locator('input[aria-label="Playback position"]').inputValue())).toBeGreaterThan(6.9);

      await page.getByRole("combobox", { name: "Save options: Save", exact: true }).click();
      await page.getByRole("option", { name: "Save as copy", exact: true }).click();
      await page.getByRole("button", { name: "Save as copy", exact: true }).click();
      await expect.poll(async () => (await clips()).length, { timeout: 30000 }).toBe(2);
      await expect(page.locator(".viewer-title h1")).toHaveText("Trim moment (Trim)");
      await expect(start).toHaveCount(0);
      const copy = (await clips()).find((clip) => clip.name === "Trim moment (Trim)");
      await expect(page.locator(".reveal-row").getByRole("button", { name: "Copy clip", exact: true })).toBeEnabled();
      expect(copy?.duration).toBeCloseTo(5, 1);
      await expect
         .poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.currentTime), { timeout: 10000 })
         .toBeGreaterThan(4.5);
      expect(copy?.tracks.map((track) => track.title)).toEqual(["Game", "Microphone"]);
      expect((await clips()).find((clip) => clip.name === "Trim moment")?.duration).toBeCloseTo(10, 1);

      const trimButton = page.getByRole("button", { name: "Trim clip", exact: true });
      await trimButton.click();
      await expect(start).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(start).toHaveCount(0);
      await trimButton.click();
      await page.getByRole("button", { name: "Cancel trim", exact: true }).click();
      await expect(start).toHaveCount(0);
      // A and D cut at the playhead, opening the trim when it isn't open yet.
      const moveTo = (time: number) =>
         page.locator(".viewer-main video").evaluate((node: HTMLVideoElement, at) => {
            node.pause();
            node.currentTime = at;
         }, time);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await moveTo(1);
      await page.keyboard.press("a");
      await expect(start).toHaveAttribute("aria-valuetext", "0:01.0");
      await moveTo(3);
      await page.keyboard.press("d");
      await expect(end).toHaveAttribute("aria-valuetext", "0:03.0");
      await page.keyboard.press("Escape");
      await expect(start).toHaveCount(0);
      await trimButton.click();
      await end.focus();
      await page.keyboard.press("Shift+ArrowLeft");
      await page.locator(".viewer-sidebar-bottom").screenshot({ path: testInfo.outputPath("trim-actions.png") });
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await clips()).find((clip) => clip.id === copy?.id)?.duration, { timeout: 30000 }).toBeLessThan(4.1);
      await expect(start).toHaveCount(0);
      expect((await clips()).length).toBe(2);
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.duration)).toBeLessThan(4.1);
      expect((await readdir(collection)).filter((name) => name.startsWith(".acroclip-trim-"))).toEqual([]);
      const untrimmedFolder = join(collection, ".acroclip", "untrimmed");
      expect(await readdir(untrimmedFolder)).toHaveLength(1);

      // Trimming again shows the whole recording, with the handles where the trim sits.
      await trimButton.click();
      await expect(end).toHaveAttribute("aria-valuetext", "0:04.0");
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.duration)).toBeGreaterThan(4.9);
      await expect(page.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(start).toHaveCount(0);
      await expect.poll(() => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.duration)).toBeLessThan(4.1);

      // Dragging the handles back out to the ends restores the clip.
      await trimButton.click();
      await end.focus();
      await page.keyboard.press("End");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await clips()).find((clip) => clip.id === copy?.id)?.duration, { timeout: 30000 }).toBeGreaterThan(4.9);
      expect((await clips()).find((clip) => clip.id === copy?.id)?.untrimmed).toBeUndefined();
      expect(await readdir(untrimmedFolder)).toEqual([]);
   } finally {
      await desktop.close();
   }
});

test("a trim leaves out a source, plays what it will sound like, and brings it back", async () => {
   test.setTimeout(120000);
   const profile = await mkdtemp(join(tmpdir(), "acroclip-trim-sources-"));
   const collection = join(profile, "clips");
   await mkdir(collection, { recursive: true });
   const path = await recordSources(join(collection, "Team fight.mp4"));
   const all = ["Application", "Microphone", "Music", "Discord"];
   const quiet = ["Application", "Music", "Discord"];
   const saved = (kept: string[]) => [kept, ...kept.map((name) => [name])];
   const desktop = await launch(profile, collection);
   try {
      const page = await desktop.firstWindow();
      const clip = async () => (await page.evaluate(() => window.acroClip.state())).clips[0];
      const sources = page.getByRole("combobox", { name: "Sources to keep", exact: true });
      const source = (name: string) => page.getByRole("option", { name, exact: true });
      const save = page.getByRole("button", { name: "Save", exact: true });
      const heard = () => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.src);
      await expect.poll(async () => (await clip())?.name).toBe("Team fight");
      await page.getByRole("button", { name: "Library", exact: true }).click();
      await page.getByRole("button", { name: "Actions for Team fight", exact: true }).click();
      await page.getByRole("menuitem", { name: "Trim clip", exact: true }).click();
      await expect(sources).toHaveText("All audio");
      await expect(page.getByRole("combobox", { name: /^Audio tracks/ })).toHaveCount(0);
      await expect(save).toBeDisabled();
      await expect.poll(heard).not.toBe("");
      const recording = await heard();

      await sources.click();
      for (const name of all) await expect(source(name)).toHaveAttribute("aria-selected", "true");
      await source("Microphone").click();
      await expect(source("Microphone")).toHaveAttribute("aria-selected", "false");
      await expect(sources).toHaveText("Without Microphone");
      await expect.poll(heard).not.toBe(recording);
      const [mix] = await readdir(join(collection, ".acroclip", "playback"));
      await assertSound(join(collection, ".acroclip", "playback", mix!), [quiet], "the player");
      await source("Application").click();
      await source("Music").click();
      await expect(sources).toHaveText("Only Discord");
      const muted = () => page.locator(".viewer-main video").evaluate((node: HTMLVideoElement) => node.muted);
      expect(await muted()).toBe(false);
      await source("Discord").click();
      await expect(sources).toHaveText("No audio");
      await expect.poll(muted).toBe(true);
      await source("Discord").click();
      await expect.poll(muted).toBe(false);
      await source("Application").click();
      await source("Music").click();
      await page.keyboard.press("Escape");
      await expect(source("Discord")).toHaveCount(0);
      await expect(sources).toHaveText("Without Microphone");
      await save.click();
      await expect.poll(async () => (await clip())?.tracks.map((track) => track.title)).toEqual(["Master", ...quiet]);
      await expect(sources).toHaveCount(0);
      await assertSound(path, saved(quiet), "the saved clip");

      await page.getByRole("button", { name: "Trim clip", exact: true }).click();
      await expect(sources).toHaveText("Without Microphone");
      await expect(save).toBeDisabled();
      await page.getByRole("combobox", { name: /^Save options/ }).click();
      await page.getByRole("option", { name: "Save as shareable", exact: true }).click();
      await sources.click();
      await source("Music").click();
      await expect(sources).toHaveText("Without Microphone, Music");
      await page.getByRole("button", { name: /^Save as shareable/ }).click();
      await expect.poll(async () => (await clip())?.shareables.length, { timeout: 30000 }).toBe(1);
      await assertSound((await clip())!.shareables[0]!.path, [["Application", "Discord"]], "the shareable");

      await page.getByRole("button", { name: "Trim clip", exact: true }).click();
      await expect(sources).toHaveText("Without Microphone");
      await sources.click();
      await source("Microphone").click();
      await expect(sources).toHaveText("All audio");
      await save.click();
      await expect.poll(async () => (await clip())?.tracks.map((track) => track.title)).toEqual(["Master", ...all]);
      expect((await clip())!.untrimmed).toBeUndefined();
      await assertSound(path, saved(all), "the restored clip");
   } finally {
      await desktop.close();
   }
});
