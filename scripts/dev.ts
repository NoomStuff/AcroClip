import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { seedDemo } from "./demo-data";
import { windowsDevExecutable } from "./windows-dev-identity";

// --demo runs on a profile and collection of its own in .cache/demo, filled with a year of clips and
// history. --fresh rebuilds it.
const demo = process.argv.includes("--demo");
const demoHome = resolve(".cache/demo");
const demoPaths = { profile: join(demoHome, "profile"), collection: join(demoHome, "collection") };
if (demo && process.argv.includes("--fresh")) await rm(demoHome, { recursive: true, force: true });
if (demo && !existsSync(demoPaths.collection)) {
   console.log("Making the demo collection...");
   await seedDemo(demoPaths);
}

const executable = await windowsDevExecutable(process.cwd());
const child = spawn(process.execPath, [resolve("node_modules/electron-vite/bin/electron-vite.js"), "dev"], {
   stdio: "inherit",
   windowsHide: true,
   env: {
      ...process.env,
      ...(executable ? { ELECTRON_EXEC_PATH: executable } : {}),
      // Test mode keeps the demo from recording on its own, updating, or showing up on Discord.
      ...(demo ? { ACROCLIP_PROFILE: demoPaths.profile, ACROCLIP_TEST: "1" } : {}),
   },
});
child.on("error", (error) => {
   console.error(error);
   process.exitCode = 1;
});
child.on("exit", (code) => {
   process.exitCode = code ?? 1;
});
