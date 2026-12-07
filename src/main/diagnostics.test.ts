import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Diagnostics, homeRedactor, readSession } from "./diagnostics";

const folders: string[] = [];
afterEach(async () => {
   await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});
async function folder() {
   const directory = await mkdtemp(join(tmpdir(), "acroclip-diagnostics-"));
   folders.push(directory);
   return directory;
}

describe("Diagnostics", () => {
   it("reports a run that never closed cleanly", async () => {
      const directory = await folder();
      let now = 1000;
      const first = new Diagnostics({ directory, version: "0.19.0", pid: 1, now: () => now });
      expect(await first.begin()).toBeNull();
      first.crashed("TypeError: x is undefined");
      now = 2000;
      const second = new Diagnostics({ directory, version: "0.20.0", pid: 2, now: () => now });
      expect(await second.begin()).toMatchObject({ version: "0.19.0", clean: false, crash: "TypeError: x is undefined" });
      second.end();
      expect(readSession(directory)).toMatchObject({ version: "0.20.0", clean: true, endedAt: 2000 });
      const third = new Diagnostics({ directory, version: "0.20.0", pid: 3, now: () => now });
      expect(await third.begin()).toMatchObject({ clean: true });
      expect((await third.history()).map((session) => [session.version, session.clean])).toEqual([
         ["0.19.0", false],
         ["0.20.0", true],
      ]);
   });

   it("exports every log with the home folder removed", async () => {
      const directory = await folder();
      const diagnostics = new Diagnostics({ directory, version: "1.0.0" });
      await diagnostics.begin();
      diagnostics.log("opened /home/alex/Videos/AcroClip", "warn");
      diagnostics.recorderOutput("loaded /home/alex/.config/obs\n");
      const entries = await diagnostics.entries(homeRedactor("/home/alex", "linux"));
      const names = entries.map((entry) => entry.name);
      expect(names).toEqual(["logs/app.log", "logs/recorder.log"]);
      expect(String(entries[0]!.data)).toMatch(/WARN {2}opened ~\/Videos\/AcroClip/);
      expect(String(entries[1]!.data)).toContain("loaded ~/.config/obs");
   });
});
