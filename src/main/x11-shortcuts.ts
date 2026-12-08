import { execFileSync } from "node:child_process";
import { dirname } from "node:path";
import { linuxRecorderEnvironment } from "./linux-runtime";

const chromiumNames: Record<string, string> = {
   F13: "XF86Tools",
   F14: "XF86Launch5",
   F15: "XF86Launch6",
   F16: "XF86Launch7",
   F17: "XF86Launch8",
   F18: "XF86Launch9",
};

// Reports true for F13 to F24 even when the layout gives them no name, so those shortcuts never fire.
export function x11Reachable(accelerator: string, names: () => Record<string, string> | null): boolean {
   const key = /(?:^|\+)(F(?:1[3-9]|2[0-4]))$/.exec(accelerator)?.[1];
   if (!key) return true;
   const known = names();
   return !known || known[key] === (chromiumNames[key] ?? key);
}

export function functionKeyNames(helper: string): Record<string, string> | null {
   try {
      const directory = dirname(helper);
      const output = execFileSync(helper, ["--function-keys"], { cwd: directory, env: linuxRecorderEnvironment(directory), encoding: "utf8", timeout: 1500 });
      return JSON.parse(output) as Record<string, string>;
   } catch {
      return null;
   }
}
