import { spawnSync } from "node:child_process";

const hdiutil = (args: string[]) => spawnSync("hdiutil", args, { encoding: "utf8", timeout: 60_000 });
const pause = (milliseconds: number) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

/** macOS can hold a mounted image for a while after its last use. Only for read-only mounts, since the last try is forced. */
export function detachImage(mount: string, run: (args: string[]) => { status: number | null; stderr: string } = hdiutil, wait = pause) {
   for (let attempt = 1; ; attempt++) {
      const result = run(attempt === 5 ? ["detach", mount, "-force"] : ["detach", mount]);
      if (result.status === 0) return;
      if (attempt === 5 || !result.stderr.includes("Resource busy")) throw new Error(`hdiutil could not detach ${mount}: ${result.stderr}`);
      wait(attempt * 2000);
   }
}
