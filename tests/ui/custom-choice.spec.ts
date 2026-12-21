import { test, expect, _electron as electron } from "@playwright/test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../../src/shared/defaults";

// The press animation still runs when a normal click lands, which an instant scripted click never reaches.
const heldMs = 120;

test("the highlight slides back from Custom after a normal click", async () => {
   const profile = await mkdtemp(join(tmpdir(), "acroclip-custom-choice-"));
   await writeFile(
      join(profile, "preferences.json"),
      JSON.stringify({ ...defaultPreferences, collection: join(profile, "clips"), setupComplete: true, shortcut: "Control+Alt+Shift+F4" })
   );
   const app = await electron.launch({ args: [resolve("."), "--disable-gpu-sandbox"], env: { ...process.env, ACROCLIP_TEST: "1", ACROCLIP_PROFILE: profile } });
   try {
      const page = await app.firstWindow();
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      const choices = page.getByRole("group", { name: "Default shareable size choices" });
      await choices.getByRole("button", { name: "Custom", exact: true }).click();
      await expect(choices.getByRole("spinbutton")).toBeFocused();
      await page.waitForTimeout(700);
      await choices.evaluate((group) => {
         const marker = group.querySelector(".selection-indicator")!;
         const seen: number[] = [];
         Object.assign(window, { seen });
         const sample = () => {
            seen.push(marker.getBoundingClientRect().left);
            requestAnimationFrame(sample);
         };
         sample();
      });
      await choices.getByRole("button", { name: "10 MB", exact: true }).click({ delay: heldMs });
      await page.waitForTimeout(900);
      const seen = await page.evaluate(() => (window as unknown as { seen: number[] }).seen);
      const start = seen[0]!;
      const end = seen.at(-1)!;
      expect(start - end).toBeGreaterThan(50);
      const between = new Set(seen.filter((left) => left < start - 5 && left > end + 5).map(Math.round));
      expect(between.size).toBeGreaterThan(3);
   } finally {
      await app.close();
   }
});
