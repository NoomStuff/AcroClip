import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { x11KeyReleased, x11Reachable } from "./x11-shortcuts";

it("refuses F13 to F24 keys Chromium would grab under a name no key has", () => {
   const names = { F16: "XF86Launch7", F17: "F17", F19: "F19", F20: "XF86AudioMicMute", F24: "" };
   const reachable = (accelerator: string) => x11Reachable(accelerator, () => names);
   expect(reachable("Control+F16")).toBe(true);
   expect(reachable("F19")).toBe(true);
   for (const key of ["F17", "F20", "Alt+F24"]) expect(reachable(key)).toBe(false);
});

it("leaves other keys alone, and every key when the layout can't be read", () => {
   const unread = () => {
      throw new Error("Read the layout");
   };
   for (const key of ["Alt+C", "F12", "Control+F1"]) expect(x11Reachable(key, unread)).toBe(true);
   expect(x11Reachable("F20", () => null)).toBe(true);
});

it.skipIf(process.platform !== "linux")("asks the helper about the key without its modifiers, and settles when it can't tell", async () => {
   const directory = await mkdtemp(join(tmpdir(), "acroclip-released-"));
   try {
      const helper = join(directory, "helper");
      await writeFile(helper, `#!/bin/sh\necho "$@" > "${directory}/asked"\nexit 3\n`, { mode: 0o755 });
      await x11KeyReleased(helper, "Alt+PageUp");
      expect((await readFile(join(directory, "asked"), "utf8")).trim()).toBe("--key-released Prior");
      expect(x11KeyReleased(helper, "Alt+Nope")).toBeUndefined();
      await x11KeyReleased(join(directory, "missing"), "Alt+V");
   } finally {
      await rm(directory, { recursive: true });
   }
});
