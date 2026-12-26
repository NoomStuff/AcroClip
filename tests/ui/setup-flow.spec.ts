import { selectOption } from "./select-option";
import { test, expect, _electron as electron } from "@playwright/test";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";

test("onboarding UI persists choices without starting recording or OS startup", async () => {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-setup-flow-"));
   const collection = join(profile, "clips");
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({ ...defaultPreferences, collection, shortcuts: { ...defaultPreferences.shortcuts, toggleRecording: "" } })
   );
   const desktop = await electron.launch({
      args: [resolve("."), "--disable-gpu-sandbox"],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile, ACROCLIP_COLLECTION: collection },
   });
   try {
      const page = await desktop.firstWindow();
      await expect(page.getByRole("heading", { name: "How should clips look and sound?", exact: true })).toBeVisible();
      await expect(page.getByRole("combobox", { name: "Microphone input", exact: true })).toHaveAttribute("data-value", "default");
      const cleanup = page.getByRole("button", { name: "Voice cleanup", exact: true });
      await expect(cleanup).toHaveAttribute("aria-pressed", "false");
      await cleanup.click();
      await expect(cleanup).toHaveAttribute("aria-pressed", "true");
      await selectOption(page, "Microphone input", "none");
      await expect(cleanup).toBeDisabled();
      await expect(cleanup).toHaveAttribute("aria-pressed", "false");
      const standard = page.getByRole("radio", { name: /^Standard/ });
      const high = page.getByRole("radio", { name: /^High/ });
      await standard.click();
      await expect(standard).toHaveAttribute("aria-checked", "true");
      await standard.press("ArrowDown");
      await expect(high).toHaveAttribute("aria-checked", "true");
      await expect(high).toBeFocused();
      await expect(standard).toHaveAttribute("aria-checked", "false");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Pick your clip shortcut", exact: true })).toBeVisible();
      await page.getByRole("spinbutton", { name: "Clip length in seconds" }).fill("30");
      await page.getByRole("button", { name: "Back", exact: true }).click();
      await expect(page.getByRole("combobox", { name: "Microphone input", exact: true })).toHaveAttribute("data-value", "none");
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByRole("spinbutton", { name: "Clip length in seconds" })).toHaveValue("30");
      await page.getByRole("spinbutton", { name: "Clip length in seconds" }).fill("");
      await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeDisabled();
      await expect(page.locator(".onboarding")).toContainText("Choose 5 to 1800 whole seconds.");
      await page.getByRole("spinbutton", { name: "Clip length in seconds" }).fill("45");
      await page.getByRole("button", { name: "Clip shortcut", exact: true }).click();
      await expect(page.getByRole("button", { name: "Clip shortcut", exact: true })).toHaveText(/Press a shortcut/);
      await page.getByRole("button", { name: "Clip shortcut", exact: true }).press("Control+Alt+Shift+F9");
      await page.waitForTimeout(300);
      await page.getByRole("button", { name: "Continue", exact: true }).click();
      await expect(page.getByRole("heading", { name: "How should it start?", exact: true })).toBeVisible();
      const startup = page.getByRole("checkbox", { name: "Start with your computer", exact: true });
      const tray = page.getByRole("checkbox", { name: "Start in the tray", exact: true });
      await expect(startup).toBeChecked();
      await expect(tray).toBeChecked();
      await startup.uncheck();
      await expect(tray).toBeDisabled();
      const autoRecord = await page.getByRole("checkbox", { name: "Start capturing when AcroClip opens", exact: true }).isChecked();
      expect(existsSync(collection), "Setup must not create the collection folder before it finishes").toBe(false);
      await page.getByRole("button", { name: "Finish", exact: true }).click();
      await expect(page.locator(".onboarding"), "Setup should close after saving")
         .toHaveCount(0)
         .catch(async (error: unknown) => {
            console.log("Setup feedback", await page.locator(".toast").allTextContents());
            throw error;
         });
      expect(existsSync(collection)).toBe(true);
      const state = await page.evaluate(() => window.acroClip.state());
      const capabilities = await page.evaluate(() => window.acroClip.recordingCapabilities());
      const softwareOffered = capabilities.supported && capabilities.hardwareEncoders.length === 0;
      expect(state.preferences).toMatchObject({
         collection,
         clipSeconds: 45,
         shortcut: "Control+Alt+Shift+F9",
         allowSoftwareEncoder: softwareOffered,
         shareSizeMB: 20,
         autoShare: false,
         setupComplete: true,
         microphone: true,
         microphoneDevice: "default",
         microphoneMuted: true,
         autoRecord,
         startWithOS: false,
         quality: "high",
         resolutionLimit: 0,
         sourceKind: "screen",
      });
      expect(state.preferences.audioSources.find((source) => source.kind === "input")!.filters).toEqual([]);
      expect(state.recorder.state).toBe("stopped");
      await page.getByRole("slider", { name: "Desktop level", exact: true }).fill("0.5");
      await expect.poll(async () => (await page.evaluate(() => window.acroClip.state())).preferences.captureVolume).toBe(0.125);
      await page.getByRole("button", { name: "Mute desktop", exact: true }).click();
      await expect.poll(async () => (await page.evaluate(() => window.acroClip.state())).preferences.captureMuted).toBe(true);
      await expect(page.getByRole("button", { name: "Unmute desktop", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.locator(".settings-sidebar").getByRole("button", { name: "Recording", exact: true }).click();
      await selectOption(page, "Resolution limit", "720");
      await expect(page.getByRole("combobox", { name: "Resolution limit" })).toHaveAttribute("data-value", "720");
      await expect(page.getByRole("button", { name: "Audio", exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: /^High/ }).click();
      await expect(page.getByRole("button", { name: /^High/ })).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("combobox", { name: "Resolution limit" })).toHaveAttribute("data-value", "0");
      await page.getByRole("combobox", { name: "Resolution limit" }).click();
      await expect(page.getByRole("option").last()).toHaveText("Source");
      await expect(page.getByRole("option", { name: "Original", exact: true })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("slider", { name: "Capture compression", exact: true })).toHaveValue("20");
      await selectOption(page, "Resolution limit", "1440");
      await expect(page.locator(".quality-options").getByRole("button", { name: /^Custom/ })).toHaveAttribute("aria-pressed", "true");
      await page.getByRole("group", { name: "Frame rate choices", exact: true }).getByRole("button", { name: "Custom", exact: true }).click();
      await page.getByRole("spinbutton", { name: "Capture frame rate" }).fill("48");
      await page.getByRole("slider", { name: "Capture compression" }).fill("25");
      await expect(page.getByRole("checkbox", { name: /Allow software encoding/ })).toBeVisible();
      await expect(page.getByRole("combobox", { name: "Replay memory" })).toHaveAttribute("data-value", "0");
      await selectOption(page, "Replay memory", "1024");
      await expect(page.locator(".quality-options").getByRole("button", { name: /^Custom/ })).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("checkbox", { name: /Allow software encoding/ })).toBeChecked({ checked: softwareOffered });
      await page.getByRole("checkbox", { name: /Allow software encoding/ }).check();
      await page.waitForTimeout(300);
      await expect
         .poll(async () => (await page.evaluate(() => window.acroClip.state())).preferences)
         .toMatchObject({ resolutionLimit: 1440, customFPS: 48, customCQ: 25, allowSoftwareEncoder: true, replayMemoryMB: 1024 });
      await page.locator(".settings-sidebar").getByRole("button", { name: "Clips", exact: true }).click();
      const sizes = page.getByRole("group", { name: "Default shareable size choices", exact: true });
      await expect(sizes.getByRole("button", { name: "20 MB", exact: true })).toHaveAttribute("aria-pressed", "true");
      await sizes.getByRole("button", { name: "Custom", exact: true }).click();
      await expect(page.getByRole("spinbutton", { name: "Shareable size in MB" })).toHaveValue("20");
      await page.getByRole("spinbutton", { name: "Shareable size in MB" }).fill("50");
      await expect.poll(async () => (await page.evaluate(() => window.acroClip.state())).preferences.shareSizeMB).toBe(50);
      await page.locator(".settings-sidebar").getByRole("button", { name: "Clips", exact: true }).click();
      await selectOption(page, "Filename preset", "custom");
      const pattern = page.getByRole("textbox", { name: "Name pattern" });
      await pattern.fill("Moment ");
      await page.locator(".filename-tokens").locator('[data-tooltip="{source}"]').click();
      await expect(pattern).toHaveValue("Moment {source}");
      await pattern.press("Control+Z");
      await expect(pattern).toHaveValue("Moment ");
      await pattern.fill("{unknown}");
      await expect(pattern).toHaveAttribute("aria-invalid", "true");
      await pattern.fill("../outside");
      await expect(pattern).toHaveAttribute("aria-invalid", "true");
      await pattern.fill("Moment {source} {date} {time}");
      await expect(page.locator(".filename-preview")).toContainText("Moment Desktop 2026-10-08 19-42-10.mp4");
      await page.waitForTimeout(300);
      await expect
         .poll(async () => (await page.evaluate(() => window.acroClip.state())).preferences)
         .toMatchObject({ filenamePreset: "custom", filenameTemplate: "Moment {source} {date} {time}", folderLayout: "application" });
   } finally {
      await desktop.close();
   }
});

test("voice cleanup chosen in setup shows on the Capture page's microphone", async () => {
   test.skip(process.platform === "darwin", "Saving an active microphone asks macOS for permission");
   const profile = await mkdtemp(join(tmpdir(), "acroclip-setup-voice-"));
   const desktop = await electron.launch({
      args: [resolve("."), "--disable-gpu-sandbox"],
      env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile, ACROCLIP_COLLECTION: join(profile, "clips") },
   });
   try {
      const page = await desktop.firstWindow();
      await page.getByRole("button", { name: "Voice cleanup", exact: true }).click();
      await page.getByRole("button", { name: "Skip setup", exact: true }).click();
      await expect(page.locator(".onboarding")).toHaveCount(0);
      await expect(
         page.getByRole("button", { name: "Microphone filters: High-pass, Noise suppression, Soft gate, Compressor, Limiter", exact: true })
      ).toBeVisible();
      const { preferences } = await page.evaluate(() => window.acroClip.state());
      expect(preferences).toMatchObject({ microphone: true, microphoneMuted: false, microphoneDevice: "default" });
   } finally {
      await desktop.close();
   }
});
