import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { electronMacArchives, electronSourcePins, hasPinnedElectronSources } from "./electron-source-evidence";

it("pins the installed Electron version and its official Mac archives", async () => {
   const read = async (file: string) => JSON.parse(await readFile(`node_modules/electron/${file}`, "utf8")) as Record<string, unknown>;
   const version = (await read("package.json"))["version"];
   const checksums = await read("checksums.json");
   expect(electronSourcePins.electronVersion).toBe(version);
   for (const [arch, sha256] of Object.entries(electronMacArchives)) expect(checksums[`electron-v${String(version)}-darwin-${arch}.zip`]).toBe(sha256);
});

it("reuses published source inputs only when every reviewed Electron dependency pin matches", () => {
   expect(hasPinnedElectronSources({ ...electronSourcePins, platform: "win32" })).toBe(true);
   for (const key of Object.keys(electronSourcePins)) {
      expect(hasPinnedElectronSources({ ...electronSourcePins, [key]: "changed" })).toBe(false);
      const missing: Record<string, unknown> = { ...electronSourcePins };
      delete missing[key];
      expect(hasPinnedElectronSources(missing)).toBe(false);
   }
   for (const invalid of [null, [], "source", {}]) expect(hasPinnedElectronSources(invalid)).toBe(false);
});
