import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";

export interface NativeEvent {
   event: string;
   id?: string;
   requestId?: string;
   message?: string;
}

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Starts the Windows recorder on its own and collects everything it reports. */
export function startRecorder<Event extends NativeEvent>({
   runtime = path.resolve("resources/recorder"),
   env,
}: { runtime?: string; env?: Record<string, string> } = {}) {
   const events: Event[] = [];
   const logs: string[] = [];
   const helper = spawn(path.join(runtime, "acroclip-recorder.exe"), [runtime], {
      cwd: runtime,
      windowsHide: true,
      stdio: "pipe",
      env: { ...process.env, ...env },
   });
   helper.stderr.on("data", (value: Buffer) => logs.push(value.toString()));
   createInterface({ input: helper.stdout }).on("line", (line) => events.push({ ...(JSON.parse(line) as Event), receivedAt: performance.now() }));
   const send = (value: Record<string, unknown>): void => {
      helper.stdin.write(`${JSON.stringify(value)}\n`);
   };
   /** The first event that fits, looking from `after` on. */
   const wait = async (predicate: (event: Event) => boolean, after = 0): Promise<Event> => {
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline) {
         const found = events.slice(after).find(predicate);
         if (found) return found;
         if (helper.exitCode !== null) throw new Error(`Recorder exited ${helper.exitCode}: ${logs.join("").slice(-2000)}`);
         await delay(20);
      }
      throw new Error(`Recorder timed out: ${JSON.stringify(events.slice(-20))}`);
   };
   const request = (value: Record<string, unknown>): Promise<Event> => {
      const id = randomUUID();
      send({ ...value, id });
      return wait((event) => event.id === id && ["response", "error"].includes(event.event));
   };
   const command = async (value: Record<string, unknown>, expected = "response"): Promise<Event> => {
      const reply = await request(value);
      assert.equal(reply.event, expected, reply.message ?? "Native command failed");
      return reply;
   };
   /** Polls like the app, since status advances capture readiness and recovery. */
   const pollStatus = () =>
      setInterval(() => {
         if (helper.exitCode === null && helper.stdin.writable) send({ action: "status" });
      }, 250);
   return { helper, events, logs, send, wait, request, command, pollStatus };
}

/** Runs FFmpeg to the end and returns what it printed. */
function runFfmpeg(args: string[], ffmpeg = path.resolve("resources/media/ffmpeg.exe")): string {
   const result = spawnSync(ffmpeg, ["-v", "error", ...args], { encoding: "utf8", windowsHide: true });
   assert.equal(result.status, 0, result.stderr);
   return result.stdout;
}
export const assertDecodes = (file: string, ffmpeg?: string): void => void runFfmpeg(["-i", file, "-f", "null", "-"], ffmpeg);
/** How loud each tone is in a second of one audio track, in dB. */
export function toneLevels(file: string, track: number, frequencies: readonly number[], ffmpeg: string): Record<string, number> {
   const result = spawnSync(ffmpeg, ["-v", "error", "-i", file, "-map", `0:a:${track}`, "-ac", "1", "-ar", "48000", "-f", "s16le", "-"], {
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
   });
   if (result.error) throw result.error;
   assert.equal(result.status, 0, result.stderr.toString());
   const samples = Float32Array.from({ length: result.stdout.length / 2 }, (_, index) => result.stdout.readInt16LE(index * 2) / 32768).slice(24000, 72000);
   assert(samples.length > 20000, "Saved audio is too short to measure");
   return Object.fromEntries(
      frequencies.map((frequency) => {
         let power = 0,
            blocks = 0;
         for (let offset = 0; offset + 4800 <= samples.length; offset += 4800) {
            let a = 0,
               b = 0;
            for (let i = 0; i < 4800; i++) {
               const sample = samples[offset + i]! * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 4799));
               a += sample * Math.cos((2 * Math.PI * frequency * i) / 48000);
               b += sample * Math.sin((2 * Math.PI * frequency * i) / 48000);
            }
            power += ((4 * Math.hypot(a, b)) / 4800) ** 2;
            blocks++;
         }
         return [String(frequency), 20 * Math.log10(Math.max(1e-10, Math.sqrt(power / blocks)))];
      })
   );
}
/** The average brightness and blue in the middle of every frame, or only the one at `at` seconds. */
export function middlePixels(file: string, at?: string): { luma: number[]; blue: number[] } {
   const middle = ["-i", file, "-vf", "crop=2:2:iw/2:ih/2,signalstats,metadata=print:file=-"];
   const printed = runFfmpeg([...(at ? ["-ss", at, ...middle, "-frames:v", "1"] : middle), "-an", "-f", "null", "-"]);
   const read = (key: string) => [...printed.matchAll(new RegExp(`lavfi.signalstats.${key}=([\\d.]+)`, "g"))].map((match) => Number(match[1]));
   return { luma: read("YAVG"), blue: read("UAVG") };
}
/** The D3D fixture fills its window with a moving blue. */
export function assertBlueFixture(file: string): void {
   const { luma, blue } = middlePixels(file, "0.4");
   assert(luma[0]! > 35 && luma[0]! < 160 && blue[0]! > 140, `Expected actual blue D3D image, got Y/U ${luma[0]}/${blue[0]}`);
}
