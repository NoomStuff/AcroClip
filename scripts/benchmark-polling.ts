import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

// Measures recurring checks with the real recorder, idle. Compare runs on one machine.
//   bun scripts/benchmark-polling.ts [--rounds 40]
if (process.platform !== "win32") throw new Error("The polling benchmark measures the Windows recorder");
const roundsFlag = process.argv.indexOf("--rounds");
const rounds = roundsFlag > 0 ? Math.max(5, Number(process.argv[roundsFlag + 1])) : 40;
const runtime = path.resolve("resources/recorder");
const recorder = path.join(runtime, "acroclip-recorder.exe");
if (!existsSync(recorder)) throw new Error("Build the recorder first with bun run build:native");

type Summary = { medianMs: number; p90Ms: number; maxMs: number; cpuMs: number };
const summary = (times: number[], cpuMs: number): Summary => {
   const sorted = [...times].sort((a, b) => a - b);
   const at = (share: number) => Number(sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]!.toFixed(2));
   return { medianMs: at(0.5), p90Ms: at(0.9), maxMs: Number(sorted.at(-1)!.toFixed(2)), cpuMs: Number(cpuMs.toFixed(2)) };
};
const cpuOf = (pid: number) =>
   Number(
      execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).TotalProcessorTime.TotalMilliseconds`], { encoding: "utf8" }).trim()
   );

const results: Record<string, unknown> = { rounds };

const spawned = JSON.parse(
   execFileSync(
      "powershell.exe",
      [
         "-NoProfile",
         "-Command",
         `$wall=@();$cpu=@();for($i=0;$i -lt ${rounds};$i++){$s=[Diagnostics.ProcessStartInfo]::new('${recorder}','"${runtime}" --candidates');$s.UseShellExecute=$false;$s.RedirectStandardOutput=$true;$s.CreateNoWindow=$true;$w=[Diagnostics.Stopwatch]::StartNew();$p=[Diagnostics.Process]::Start($s);$null=$p.StandardOutput.ReadToEnd();$p.WaitForExit();$w.Stop();$wall+=$w.Elapsed.TotalMilliseconds;$cpu+=$p.TotalProcessorTime.TotalMilliseconds;$p.Dispose()};@{wall=$wall;cpu=$cpu}|ConvertTo-Json -Compress`,
      ],
      { encoding: "utf8", maxBuffer: 1024 * 1024 }
   )
) as { wall: number[]; cpu: number[] };
results["discoverySpawn"] = summary(spawned.wall, spawned.cpu.reduce((a, b) => a + b, 0) / spawned.cpu.length);

const helper = spawn(recorder, [runtime], { cwd: runtime, windowsHide: true, stdio: "pipe" });
const lines: string[] = [];
const waiting = new Set<(line: string) => boolean>();
createInterface({ input: helper.stdout }).on("line", (line) => {
   lines.push(line);
   for (const check of [...waiting]) if (check(line)) waiting.delete(check);
});
const next = (match: (line: string) => boolean) =>
   new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`The recorder didn't answer: ${lines.slice(-4).join("\n")}`)), 15000);
      waiting.add((line) => {
         if (!match(line)) return false;
         clearTimeout(timer);
         resolve();
         return true;
      });
   });
async function inHelper(action: string): Promise<Summary> {
   const times: number[] = [];
   const before = cpuOf(helper.pid!);
   for (let round = 0; round < rounds; round++) {
      const id = randomUUID();
      const start = performance.now();
      const answered = next((line) => line.includes(`"id":"${id}"`));
      helper.stdin.write(`${JSON.stringify({ action, id })}\n`);
      await answered;
      times.push(performance.now() - start);
   }
   return summary(times, (cpuOf(helper.pid!) - before) / rounds);
}
try {
   await next((line) => line.includes('"event":"ready"'));
   results["discoveryInRecorder"] = await inHelper("candidates");
   results["statusInRecorder"] = await inHelper("status");
} finally {
   helper.stdin.write(`${JSON.stringify({ action: "exit" })}\n`);
   await new Promise((resolve) => setTimeout(resolve, 500));
   if (helper.exitCode === null) helper.kill();
}

async function levelReading(perSecond: number): Promise<number> {
   const line = JSON.stringify({ event: "audio-levels", capture: 0.42, microphone: 0.1, additional: { "source-audio": 0.3 } });
   const sender = spawn(
      process.execPath,
      [
         "-e",
         `const t=setInterval(()=>process.stdout.write(${JSON.stringify(line + "\n")}),${perSecond ? Math.round(1000 / perSecond) : 1e9});setTimeout(()=>{clearInterval(t)},5000)`,
      ],
      {
         stdio: ["ignore", "pipe", "ignore"],
      }
   );
   const kinds = new Set<string>();
   createInterface({ input: sender.stdout! }).on("line", (text) => {
      const value = JSON.parse(text) as { event?: string };
      if (value.event) kinds.add(value.event);
   });
   const before = process.cpuUsage();
   await new Promise((resolve) => sender.once("exit", resolve));
   const used = process.cpuUsage(before);
   return Number(((used.user + used.system) / 1000 / 5).toFixed(2));
}
results["levelMessagesCpuMsPerSecond"] = { none: await levelReading(0), thirtyPerSecond: await levelReading(30) };

const sessions = path.resolve(".cache/native-tests/Release/acroclip-audio-sessions-bench.exe");
if (existsSync(sessions)) {
   const run = spawnSync(sessions, [String(rounds * 25)], { encoding: "utf8", windowsHide: true });
   if (run.status === 0) {
      const audio = JSON.parse(run.stdout) as Record<string, { medianUs: number; cpuUs: number }>;
      results["desktopAudio"] = audio;
      const cost = (name: string, perSecond: number) => (audio[name]?.cpuUs ?? 0) * perSecond;
      results["desktopAudioCpuUsPerSecond"] = {
         polled: Math.round(cost("oldRound", 10) + cost("processSnapshot", 0.5)),
         eventDriven: Math.round(cost("watchedList", 0.5) + cost("sessionStartTimes", 0.5) + cost("processSnapshot", 1 / 30)),
      };
   } else results["desktopAudio"] = { error: run.stderr.trim() };
}
console.log(JSON.stringify(results, null, 2));

// Hosted runners vary in speed, so budgets compare the cheap path with the old one on the same machine.
if (process.argv.includes("--check")) {
   type Micro = { medianUs: number };
   const spawn = results["discoverySpawn"] as Summary;
   const listing = results["discoveryInRecorder"] as Summary;
   const status = results["statusInRecorder"] as Summary;
   const audio = results["desktopAudio"] as Record<string, Micro> | undefined;
   const failures: string[] = [];
   const expectThat = (passed: boolean, message: string) => passed || failures.push(message);
   expectThat(
      listing.medianMs * 5 < spawn.medianMs,
      `Listing apps through the recorder (${listing.medianMs} ms) must stay well under a new process (${spawn.medianMs} ms)`
   );
   expectThat(listing.p90Ms < 20, `Listing apps through the recorder must stay under 20 ms at p90, took ${listing.p90Ms} ms`);
   expectThat(status.medianMs < 5, `A status report must stay under 5 ms, took ${status.medianMs} ms`);
   if (!audio?.["round"] || !audio["oldRound"] || !audio["watchedList"] || !audio["sessionStartTimes"] || !audio["processSnapshot"])
      failures.push("The desktop audio benchmark didn't run");
   else {
      if (audio["otherOutputsKept"] && audio["otherOutputs"])
         expectThat(
            audio["otherOutputsKept"].medianUs < audio["otherOutputs"].medianUs,
            `Listing kept outputs (${audio["otherOutputsKept"].medianUs} us) must stay under opening them each time (${audio["otherOutputs"].medianUs} us)`
         );
      expectThat(
         audio["watchedList"].medianUs < audio["oldRound"].medianUs,
         `Listing watched sessions (${audio["watchedList"].medianUs} us) must stay under the old round (${audio["oldRound"].medianUs} us)`
      );
      expectThat(
         audio["round"].medianUs < audio["oldRound"].medianUs * 0.85,
         `A desktop audio round (${audio["round"].medianUs} us) must stay under 85% of the old one (${audio["oldRound"].medianUs} us)`
      );
      expectThat(
         audio["sessionStartTimes"].medianUs * 20 < audio["processSnapshot"].medianUs,
         `Checking session start times (${audio["sessionStartTimes"].medianUs} us) must stay far under a process snapshot (${audio["processSnapshot"].medianUs} us)`
      );
   }
   if (failures.length) throw new Error(failures.join("\n"));
   console.log("Polling stays within its budgets");
}
