import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HyprlandShortcuts, hyprlandBinding } from "./hyprland-shortcuts";

describe("hyprland bindings", () => {
   it("names keys and modifiers the way Hyprland binds them", () => {
      expect(hyprlandBinding("Alt+C")).toEqual({ key: "C", modmask: 8 });
      expect(hyprlandBinding("CommandOrControl+Alt+Shift+F16")).toEqual({ key: "F16", modmask: 13 });
      expect(hyprlandBinding("Control+Shift+num4")).toEqual({ key: "KP_4", modmask: 5 });
      expect(hyprlandBinding("Alt+PageDown")?.key).toBe("Next");
      expect(hyprlandBinding("Alt+,")?.key).toBe("comma");
      expect(hyprlandBinding("Super+Space")).toEqual({ key: "space", modmask: 64 });
      expect(hyprlandBinding("F13")).toEqual({ key: "F13", modmask: 0 });
      expect(hyprlandBinding("Hyper+C")).toBeNull();
      expect(hyprlandBinding("Alt+Unknownkey")).toBeNull();
   });
});

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
   for (const step of cleanup.splice(0).reverse()) await step();
});

async function session() {
   const runtime = await mkdtemp(join(tmpdir(), "acroclip-hypr-"));
   cleanup.push(() => rm(runtime, { recursive: true, force: true }));
   await mkdir(join(runtime, "hypr", "sig"), { recursive: true });
   const clients: Socket[] = [];
   const server: Server = createServer((socket) => clients.push(socket));
   await new Promise<void>((resolve) => server.listen(join(runtime, "hypr", "sig", ".socket2.sock"), resolve));
   cleanup.push(
      () =>
         new Promise<void>((resolve) => {
            for (const client of clients) client.destroy();
            server.close(() => resolve());
         })
   );
   const calls: string[][] = [];
   const existing: Array<{ modmask: number; key: string; keycode?: number; submap: string; description: string }> = [
      { modmask: 12, key: "C", submap: "", description: "" },
      // Left behind by a run that crashed.
      { modmask: 13, key: "F16", submap: "", description: "AcroClip shortcut" },
      { modmask: 13, key: "", keycode: 194, submap: "", description: "AcroClip shortcut" },
      { modmask: 0, key: "XF86AudioMicMute", submap: "", description: "" },
      { modmask: 0, key: "", keycode: 200, submap: "", description: "" },
   ];
   const run = (args: string[]) => {
      calls.push(args);
      if (args[0] === "binds") return JSON.stringify(existing);
      return "ok";
   };
   const environment = { HYPRLAND_INSTANCE_SIGNATURE: "sig", XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: "wayland-1" };
   const shortcuts = HyprlandShortcuts.detect(environment, () => undefined, run);
   if (shortcuts) cleanup.push(() => shortcuts.close());
   const connected = async () => {
      await expect.poll(() => clients.length).toBe(1);
      return clients[0]!;
   };
   return { shortcuts, calls, connected };
}

describe.skipIf(process.platform !== "linux")("hyprland shortcuts", () => {
   it("binds free keys, refuses taken ones and runs the action on its event", async () => {
      const { shortcuts, calls, connected } = await session();
      expect(shortcuts).not.toBeNull();
      expect(calls).toContainEqual(["eval", 'hl.unbind("CTRL + ALT + SHIFT + F16")']);
      expect(shortcuts!.register("Control+Alt+Shift+F16", () => undefined)).toBe(true);
      let saves = 0;
      expect(shortcuts!.register("Control+Alt+C", () => undefined)).toBe(false);
      expect(shortcuts!.register("Alt+C", () => saves++)).toBe(true);
      expect(calls).toContainEqual(["eval", 'hl.bind("ALT + C", hl.dsp.event("acroclip:shortcut:2"), { description = "AcroClip shortcut" })']);
      const events = await connected();
      events.write("activewindow>>foot,foot\ncustom>>acroclip:shortcut:2\ncustom>>someone:else\n");
      await expect.poll(() => saves).toBe(1);
      calls.length = 0;
      events.write("configreloaded>>\n");
      await expect.poll(() => calls).toContainEqual(["eval", 'hl.bind("ALT + C", hl.dsp.event("acroclip:shortcut:2"), { description = "AcroClip shortcut" })']);
      shortcuts!.unregister("Alt+C");
      expect(calls).toContainEqual(["eval", 'hl.unbind("ALT + C")']);
      events.write("custom>>acroclip:shortcut:2\n");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(saves).toBe(1);
   });
   it("binds F13 to F24 by key code too, and runs the action once when both binds fire", async () => {
      const { shortcuts, calls, connected } = await session();
      expect(calls).toContainEqual(["eval", 'hl.unbind("CTRL + ALT + SHIFT + code:194")']);
      let saves = 0;
      calls.length = 0;
      expect(shortcuts!.register("F16", () => saves++)).toBe(true);
      const bind = (key: string) => ["eval", `hl.bind("${key}", hl.dsp.event("acroclip:shortcut:1"), { description = "AcroClip shortcut" })`];
      expect(calls).toContainEqual(bind("F16"));
      expect(calls).toContainEqual(bind("code:194"));
      (await connected()).write("custom>>acroclip:shortcut:1\ncustom>>acroclip:shortcut:1\n");
      await expect.poll(() => saves).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 60));
      (await connected()).write("custom>>acroclip:shortcut:1\n");
      await expect.poll(() => saves).toBe(2);
      shortcuts!.unregister("F16");
      expect(calls).toContainEqual(["eval", 'hl.unbind("F16")']);
      expect(calls).toContainEqual(["eval", 'hl.unbind("code:194")']);
      // Taken under the name the layout gives the key, and by its code.
      expect(shortcuts!.register("F20", () => undefined)).toBe(false);
      expect(shortcuts!.register("F22", () => undefined)).toBe(false);
   });
   it("stays off outside a Lua Hyprland session", () => {
      expect(HyprlandShortcuts.detect({ WAYLAND_DISPLAY: "wayland-1" })).toBeNull();
      expect(
         HyprlandShortcuts.detect(
            { HYPRLAND_INSTANCE_SIGNATURE: "missing", XDG_RUNTIME_DIR: tmpdir(), WAYLAND_DISPLAY: "wayland-1" },
            () => undefined,
            () => "ok"
         )
      ).toBeNull();
   });
});
