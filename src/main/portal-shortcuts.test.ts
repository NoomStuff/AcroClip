import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PORTAL_ASKING_MS, PORTAL_SETTLE_MS, PortalShortcuts, portalTrigger, type ShortcutChild } from "./portal-shortcuts";

beforeEach(() => void vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
afterEach(() => void vi.useRealTimers());

function fixture() {
   const children: Array<EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; kill: () => boolean }> = [];
   const events: string[] = [];
   const shortcuts = new PortalShortcuts(
      () => {
         const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
         children.push(child);
         return child as unknown as ShortcutChild;
      },
      {
         asking: () => events.push("asking"),
         missing: (labels) => events.push(`missing ${labels.join(",")}`),
         refused: (labels) => events.push(`refused ${labels.join(",")}`),
         unavailable: (reason) => events.push(`unavailable ${reason}`),
         warning: () => undefined,
      }
   );
   const sent = () =>
      children
         .map((child) => String((child.stdin.read() as Buffer | null) ?? ""))
         .join("")
         .split("\n")
         .filter(Boolean)
         .map((line) => JSON.parse(line) as { action: string; shortcuts: Array<{ id: string; description: string; trigger: string }> });
   const say = async (value: object) => {
      children.at(-1)!.stdout.write(`${JSON.stringify(value)}\n`);
      await new Promise((resolve) => setImmediate(resolve));
   };
   const settle = () => vi.advanceTimersByTime(PORTAL_SETTLE_MS);
   return { shortcuts, children, events, sent, say, settle };
}

it("names keys the way the portal does", () => {
   expect(portalTrigger("Alt+C")).toBe("ALT+c");
   expect(portalTrigger("Control+Alt+Shift+F16")).toBe("CTRL+ALT+SHIFT+F16");
   expect(portalTrigger("Super+PageDown")).toBe("LOGO+Next");
   expect(portalTrigger("AltGr+C")).toBeNull();
   expect(portalTrigger("Alt+Unknownkey")).toBeNull();
});

it("asks for every shortcut at once and runs the action the desktop reports", async () => {
   const { shortcuts, sent, say, settle, events } = fixture();
   let saves = 0;
   expect(shortcuts.register("Alt+C", () => saves++, "Save clip")).toBe(true);
   expect(shortcuts.register("Alt+C", () => undefined, "Save clip")).toBe(false);
   expect(shortcuts.register("Alt+X", () => undefined, "Start / stop capture")).toBe(true);
   settle();
   expect(sent()).toEqual([
      {
         action: "bind",
         shortcuts: [
            { id: "Save clip:Alt+C", description: "Save clip", trigger: "ALT+c" },
            { id: "Start / stop capture:Alt+X", description: "Start / stop capture", trigger: "ALT+x" },
         ],
      },
   ]);
   await say({ event: "bound", ids: ["Save clip:Alt+C", "Start / stop capture:Alt+X"] });
   vi.advanceTimersByTime(PORTAL_ASKING_MS * 2);
   await say({ event: "activated", id: "Save clip:Alt+C" });
   expect(saves).toBe(1);
   expect(events).toEqual([]);
});

it("says so when the desktop is asking the user, and when a shortcut got no key", async () => {
   const { shortcuts, say, settle, events } = fixture();
   shortcuts.register("Alt+C", () => undefined, "Save clip");
   shortcuts.register("Alt+X", () => undefined, "Start / stop capture");
   settle();
   // A slow portal isn't asking anyone anything yet.
   vi.advanceTimersByTime(PORTAL_ASKING_MS * 2);
   expect(events).toEqual([]);
   await say({ event: "requested" });
   vi.advanceTimersByTime(PORTAL_ASKING_MS);
   expect(events).toEqual(["asking"]);
   await say({ event: "bound", ids: ["Start / stop capture:Alt+X"] });
   expect(events).toEqual(["asking", "refused Save clip"]);
});

it("reports a key the keyboard layout leaves out once, and not as refused", async () => {
   const { shortcuts, say, settle, events } = fixture();
   shortcuts.register("F19", () => undefined, "Save clip");
   settle();
   await say({ event: "missing", ids: ["Save clip:F19"] });
   await say({ event: "bound", ids: [] });
   expect(events).toEqual(["missing Save clip"]);
   shortcuts.unregister("F19");
   shortcuts.register("F16", () => undefined, "Save clip");
   settle();
   await say({ event: "bound", ids: [] });
   expect(events).toEqual(["missing Save clip", "refused Save clip"]);
});

it("suspends without asking the desktop again, and asks about a changed key", async () => {
   const { shortcuts, sent, say, settle } = fixture();
   let saves = 0;
   shortcuts.register("Alt+C", () => saves++, "Save clip");
   settle();
   await say({ event: "bound", ids: ["Save clip:Alt+C"] });
   sent();
   shortcuts.unregister("Alt+C");
   await say({ event: "activated", id: "Save clip:Alt+C" });
   expect(saves).toBe(0);
   shortcuts.register("Alt+C", () => saves++, "Save clip");
   settle();
   expect(sent()).toEqual([]);
   await say({ event: "activated", id: "Save clip:Alt+C" });
   expect(saves).toBe(1);
   shortcuts.unregister("Alt+C");
   shortcuts.register("Alt+V", () => undefined, "Save clip");
   settle();
   expect(sent()[0]?.shortcuts.map((item) => item.id)).toEqual(["Save clip:Alt+V"]);
});

it("binds again after the portal or the helper goes away", async () => {
   const { shortcuts, children, sent, say, settle, events } = fixture();
   shortcuts.register("Alt+C", () => undefined, "Save clip");
   settle();
   await say({ event: "bound", ids: ["Save clip:Alt+C"] });
   sent();
   await say({ event: "lost" });
   vi.advanceTimersByTime(2000);
   expect(sent()).toHaveLength(1);
   await say({ event: "bound", ids: ["Save clip:Alt+C"] });
   children[0]!.emit("exit", 1);
   vi.advanceTimersByTime(2000);
   expect(children).toHaveLength(2);
   expect(sent()).toHaveLength(1);
   expect(events).toEqual([]);
   shortcuts.close();
   children[1]!.emit("exit", 0);
   vi.advanceTimersByTime(60_000);
   expect(children).toHaveLength(2);
});

it("reports a desktop without the portal once", async () => {
   const { shortcuts, say, settle, events, children } = fixture();
   shortcuts.register("Alt+C", () => undefined, "Save clip");
   settle();
   await say({ event: "unavailable", reason: "No such interface" });
   children[0]!.emit("exit", 0);
   shortcuts.register("Alt+X", () => undefined, "Start / stop capture");
   vi.advanceTimersByTime(60_000);
   expect(events).toEqual(["unavailable No such interface"]);
   expect(children).toHaveLength(1);
});
