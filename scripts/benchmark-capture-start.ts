import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { defaultPreferences } from "../src/shared/defaults";
import type { CaptureSource, RecorderState } from "../src/shared/types";
import { Recorder } from "../src/main/recorder";

// Times a cold capture start and a source switch with the real recorder, inside the private desktop:
//   python3 scripts/run-linux-ui.py bun scripts/benchmark-capture-start.ts [rounds]
if (process.platform !== "linux") throw new Error("The capture start benchmark drives the Linux recorder");
const rounds = Math.max(1, Number(process.argv[2] ?? 5));
const root = await mkdtemp(join(tmpdir(), "acroclip-capture-start-"));
const titles = ["AcroClip benchmark one", "AcroClip benchmark two"];
const fixtureEnvironment = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "LD_LIBRARY_PATH"));
const fixtures = titles.map((title) =>
   spawn("ffplay", ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30", "-window_title", title, "-an"], {
      env: fixtureEnvironment,
      stdio: "ignore",
   })
);
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
try {
   const starts: number[] = [];
   const switches: number[] = [];
   for (let round = 0; round < rounds; round++) {
      let state: RecorderState["state"] = "stopped";
      const recorder = new Recorder({
         nativePath: resolve("resources/recorder/acroclip-recorder"),
         gameCatalogPath: join(root, "catalog.json"),
         onState: (value) => (state = value.state),
         onSaved: () => undefined,
         onError: () => undefined,
      });
      const recording = async () => {
         const deadline = Date.now() + 20_000;
         while (state !== "recording") {
            if (Date.now() > deadline) throw new Error(`Capture never started, state ${state}`);
            await new Promise((done) => setTimeout(done, 5));
         }
      };
      const sourcesFor = async () => {
         for (let attempt = 0; attempt < 100; attempt++) {
            const candidates = await recorder.applicationCandidates();
            const found = titles.map((title) => candidates.find((candidate) => candidate.name === title));
            if (found.every(Boolean))
               return found.map((candidate): CaptureSource => ({
                  id: candidate!.id,
                  kind: "app",
                  name: candidate!.name,
                  thumbnail: "",
                  processId: candidate!.pid,
               }));
            await new Promise((done) => setTimeout(done, 100));
         }
         throw new Error("The benchmark windows never appeared");
      };
      const started = performance.now();
      const sources = await sourcesFor();
      const preferences = (source: CaptureSource) => ({
         ...defaultPreferences,
         sourceKind: "app" as const,
         allowSoftwareEncoder: true,
         sourceId: source.id,
         audioSources: defaultPreferences.audioSources.map((item) => ({ ...item, enabled: false })),
      });
      await recorder.start(preferences(sources[0]!), sources);
      await recording();
      starts.push(performance.now() - started);
      const switched = performance.now();
      await recorder.switchSource(preferences(sources[1]!), sources);
      switches.push(performance.now() - switched);
      await recorder.stop();
      await recorder.close();
   }
   console.log(JSON.stringify({ rounds, "cold capture start ms": median(starts), "source switch ms": median(switches), starts, switches }, null, 2));
} finally {
   for (const fixture of fixtures) fixture.kill();
   await rm(root, { recursive: true, force: true });
}
