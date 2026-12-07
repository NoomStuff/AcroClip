import { lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { allowPlasmaCapture, kwinExec, plasmaEntry, plasmaEntryName } from "./plasma-capture";

/** KDE's desktop file unescaping, then QProcess::splitCommand, which is how KWin finds the program. */
function kwinProgram(line: string): string | undefined {
   const value = line.replace(/\\([\\tnrs])/g, (_, char: string) => ({ t: "\t", n: "\n", r: "\r", s: " " })[char] ?? char);
   const words: string[] = [];
   let word = "";
   let quotes = 0;
   let quoted = false;
   for (const char of value) {
      if (char === '"') {
         if (++quotes === 3) {
            quotes = 0;
            word += char;
         }
         continue;
      }
      if (quotes === 1) quoted = !quoted;
      quotes = 0;
      if (!quoted && /\s/.test(char)) {
         if (word) words.push(word);
         word = "";
      } else word += char;
   }
   if (word) words.push(word);
   return words[0];
}
async function desktop(name = "acroclip-plasma-") {
   const root = await mkdtemp(join(tmpdir(), name));
   const data = join(root, "data");
   const runtime = join(root, "run");
   await mkdir(runtime);
   const recorder = join(root, "mount", "acroclip-recorder");
   await mkdir(join(root, "mount"));
   await writeFile(recorder, "recorder");
   const environment = { XDG_CURRENT_DESKTOP: "KDE", XDG_DATA_HOME: data, XDG_RUNTIME_DIR: runtime };
   return { root, data, runtime, recorder, environment, entry: join(data, "applications", plasmaEntryName), link: join(runtime, "acroclip", "recorder") };
}

describe.skipIf(process.platform === "win32")("Plasma capture permission", () => {
   it("writes an Exec line that KWin reads back as the same path", () => {
      for (const path of [
         "/opt/AcroClip/resources/recorder/acroclip-recorder",
         "/home/me/My Apps/acroclip-recorder",
         '/apps/quote" dollar$ tick` back\\slash percent% tab\t/acroclip-recorder',
         '/apps/"whole"/acroclip-recorder',
      ])
         expect(kwinProgram(kwinExec(path))).toBe(path);
   });
   it("names a link to the recorder in the entry", async () => {
      const { recorder, environment, entry, link } = await desktop("acroclip plasma ");
      expect(await allowPlasmaCapture(recorder, environment)).toBe(true);
      const exec = /^Exec=(.*)$/m.exec(await readFile(entry, "utf8"))?.[1] ?? "";
      expect(kwinProgram(exec)).toBe(link);
      expect(await realpath(link)).toBe(await realpath(recorder));
   });
   it("keeps the entry untouched when the AppImage mounts elsewhere, and only moves the link", async () => {
      const { root, recorder, environment, entry, link, data, runtime } = await desktop();
      await allowPlasmaCapture(recorder, environment);
      const past = new Date("2020-01-01T00:00:00Z");
      await utimes(entry, past, past);
      const moved = join(root, "mount2", "acroclip-recorder");
      await mkdir(join(root, "mount2"));
      await writeFile(moved, "recorder");
      expect(await allowPlasmaCapture(moved, environment)).toBe(true);
      expect(await readlink(link)).toBe(moved);
      expect((await stat(entry)).mtime).toEqual(past);
      expect(await readdir(join(data, "applications"))).toEqual([plasmaEntryName]);
      expect(await readdir(join(runtime, "acroclip"))).toEqual(["recorder"]);
   });
   it("repairs an entry or link that something else changed", async () => {
      const { recorder, environment, entry, link } = await desktop();
      await mkdir(join(entry, ".."), { recursive: true });
      await mkdir(join(link, ".."), { recursive: true });
      await writeFile(entry, "[Desktop Entry]\nExec=/old\n");
      await writeFile(link, "not a link");
      expect(await allowPlasmaCapture(recorder, environment)).toBe(true);
      expect(await readFile(entry, "utf8")).toBe(plasmaEntry(link));
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
   });
});
