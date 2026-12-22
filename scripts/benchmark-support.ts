import { readFile, writeFile } from "node:fs/promises";

const results: Record<string, number> = {};

/** The median of `count` runs. An action that times itself returns its milliseconds. */
export async function measure(name: string, count: number, action: (index: number) => unknown): Promise<void> {
   const times: number[] = [];
   for (let index = 0; index < count; index++) {
      const start = performance.now();
      const reported = await action(index);
      times.push(typeof reported === "number" ? reported : performance.now() - start);
   }
   results[name] = times.sort((a, b) => a - b)[Math.floor(times.length / 2)]!;
}

/** Prints the results in milliseconds, saves them to the first argument and compares them with the second. */
export async function report(): Promise<void> {
   const [output, baseline] = process.argv.slice(2);
   if (output) await writeFile(output, JSON.stringify(results, null, 2));
   const before = baseline ? (JSON.parse(await readFile(baseline, "utf8")) as Record<string, number>) : {};
   for (const [name, after] of Object.entries(results)) {
      const old = before[name];
      console.log(
         `${name.padEnd(56)}${old === undefined ? "" : old.toFixed(2).padStart(10)}${after.toFixed(3).padStart(11)}${old ? `${(old / after).toFixed(1)}x`.padStart(10) : ""}`
      );
   }
}
