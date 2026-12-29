import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { demoScenarios, isDemoScenario, seedDemo } from "./demo-data";
import { prepareRealCopy, realCopyBudget } from "./real-copy";
import { windowsDevExecutable } from "./windows-dev-identity";

// --demo runs on a profile and collection of its own in .cache/demo/<scenario>, filled with clips and
// history. Name a scenario to pick one; --fresh rebuilds it. --real-copy[=GB|all] runs on a refreshed
// copy of your real profile and collection instead, as scripts/real-copy.ts describes.
// --low-space pretends the collection's drive is almost full.
// --tray starts like at sign-in, so with "Start in tray" on, no window takes the focus from a running game.
const demo = process.argv.includes("--demo");
const named = process.argv.find((arg) => !arg.startsWith("-") && isDemoScenario(arg));
const unknown = process.argv.slice(2).find((arg) => !arg.startsWith("-"));
if (demo && unknown && !named) throw new Error(`No demo called "${unknown}". Try one of: ${Object.keys(demoScenarios).join(", ")}.`);
const scenario = isDemoScenario(named) ? named : "year";
const demoHome = resolve(".cache/demo", scenario);
const demoPaths = { profile: join(demoHome, "profile"), collection: join(demoHome, "collection") };
if (demo && process.argv.includes("--fresh")) await rm(demoHome, { recursive: true, force: true });
if (demo && !existsSync(join(demoPaths.collection, ".acroclip", "collection.json"))) {
   console.log(`Making the ${scenario} demo: ${demoScenarios[scenario].description}...`);
   await seedDemo(demoPaths, scenario);
}

const realBudget = realCopyBudget(process.argv);
if (demo && realBudget !== null) throw new Error("Pick --demo or --real-copy, not both.");
const realCopy = realBudget === null ? null : await prepareRealCopy(realBudget);

// A plain run shares the installed app's profile and single-instance lock. Installs before 0.37 ignore the
// handoff that asks them to exit, so close every AcroClip running from outside this checkout first.
if (!demo && !realCopy && process.platform === "win32") {
   const root = process.cwd().replaceAll("'", "''");
   const closed = spawnSync(
      "powershell.exe",
      [
         "-NoProfile",
         "-Command",
         `Get-CimInstance Win32_Process -Filter "Name = 'AcroClip.exe'" | Where-Object { $_.ExecutablePath -and -not $_.ExecutablePath.StartsWith('${root}', 'OrdinalIgnoreCase') } | ForEach-Object { taskkill /F /T /PID $_.ProcessId | Out-Null; $_.ExecutablePath }`,
      ],
      { encoding: "utf8", windowsHide: true }
   ).stdout.trim();
   if (closed) console.log(`Closed the installed AcroClip so this run gets its profile: ${[...new Set(closed.split(/\r?\n/))].join(", ")}`);
}

const executable = await windowsDevExecutable(process.cwd());
const child = spawn(
   process.execPath,
   [resolve("node_modules/electron-vite/bin/electron-vite.js"), "dev", ...(process.argv.includes("--tray") ? ["--", "--startup"] : [])],
   {
      stdio: "inherit",
      windowsHide: true,
      env: {
         ...process.env,
         ...(executable ? { ELECTRON_EXEC_PATH: executable } : {}),
         // Test mode keeps the demo from recording on its own, updating, or showing up on Discord.
         ...(demo ? { ACROCLIP_PROFILE: demoPaths.profile, ACROCLIP_TEST: "1" } : {}),
         ...realCopy?.env,
         ...(process.argv.includes("--low-space") ? { ACROCLIP_LOW_SPACE: "1" } : {}),
      },
   }
);
child.on("error", (error) => {
   console.error(error);
   process.exitCode = 1;
});
child.on("exit", (code) => {
   process.exitCode = code ?? 1;
});
