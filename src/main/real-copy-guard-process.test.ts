import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { guardRealCopy } from "./real-copy-guard";

// Installing the guard patches this worker's fs and child_process, so it lives in its own file.
it("keeps promisified execFile output while refusing paths into the originals", async () => {
   const original = join(tmpdir(), "acroclip-original");
   guardRealCopy(mkdtempSync(join(tmpdir(), "acroclip-copy-")), [original]);
   const run = promisify(execFile);
   await expect(run(process.execPath, ["-e", "process.stdout.write('listed')"])).resolves.toMatchObject({ stdout: "listed" });
   await expect(run(process.execPath, [join(original, "script.js")])).rejects.toMatchObject({ code: "EACCES" });
});
