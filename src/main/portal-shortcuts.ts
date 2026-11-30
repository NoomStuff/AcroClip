import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { hyprlandBinding } from "./hyprland-shortcuts";
import { linuxRecorderEnvironment } from "./linux-runtime";

/**
 * Global shortcuts on Wayland desktops other than Hyprland. The desktop asks the user to allow them
 * and owns the keys from then on, so registering only requests a shortcut. The answer comes later.
 */

interface Binding {
   id: string;
   description: string;
   trigger: string;
   callback: () => void;
}
export type ShortcutChild = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr" | "on" | "kill">;
export interface PortalShortcutEvents {
   /** The desktop is showing its request, and shortcuts wait for the user's answer. */
   asking: () => void;
   /** Shortcuts the desktop left without a key, by label. */
   refused: (labels: string[]) => void;
   /** Shortcuts on keys the keyboard layout leaves out, by label. Nothing can press those. */
   missing: (labels: string[]) => void;
   /** The desktop has no shortcut portal, or it failed. */
   unavailable: (reason: string) => void;
   warning: (message: string) => void;
}

/** An Electron accelerator in the portal's notation, or null when it can't name the key. */
export function portalTrigger(accelerator: string): string | null {
   const binding = hyprlandBinding(accelerator);
   // The portal has no AltGr.
   if (!binding || binding.modmask & 128) return null;
   const names = [
      [4, "CTRL"],
      [8, "ALT"],
      [1, "SHIFT"],
      [64, "LOGO"],
   ] as const;
   const key = /^[A-Z]$/.test(binding.key) ? binding.key.toLowerCase() : binding.key;
   return [...names.filter(([mask]) => binding.modmask & mask).map(([, name]) => name), key].join("+");
}

/** A register or unregister rarely comes alone, and each request to the desktop can show its window. */
export const PORTAL_SETTLE_MS = 100;
/** A desktop that already knows the shortcuts answers at once. One that hasn't by now is asking the user. */
export const PORTAL_ASKING_MS = 1500;
const RESTART_MS = 2000;
const MAX_RESTARTS = 5;

export class PortalShortcuts {
   private readonly bindings = new Map<string, Binding>();
   /** What the helper last requested. Only a shortcut missing from it needs a new request. */
   private requested = new Set<string>();
   private missing = new Set<unknown>();
   private child: ShortcutChild | null = null;
   private settle: ReturnType<typeof setTimeout> | null = null;
   private asking: ReturnType<typeof setTimeout> | null = null;
   private restarts = 0;
   private closed = false;
   private failed = false;
   private readonly start: () => ShortcutChild;
   private readonly events: PortalShortcutEvents;

   constructor(start: () => ShortcutChild, events: PortalShortcutEvents) {
      this.start = start;
      this.events = events;
   }

   static spawn(executable: string): ShortcutChild {
      const directory = dirname(executable);
      return spawn(executable, ["--global-shortcuts"], { cwd: directory, env: linuxRecorderEnvironment(directory), stdio: "pipe" });
   }

   register(accelerator: string, callback: () => void, label = accelerator): boolean {
      const trigger = portalTrigger(accelerator);
      if (!trigger || this.closed || this.bindings.has(accelerator)) return false;
      // The desktop remembers its answer by ID, so a changed key is a new shortcut to ask about.
      this.bindings.set(accelerator, { id: `${label}:${accelerator}`, description: label, trigger, callback });
      this.request();
      return true;
   }

   /** The desktop keeps the key until the next request, since giving it back would ask the user again. */
   unregister(accelerator: string): void {
      this.bindings.delete(accelerator);
   }

   unregisterAll(): void {
      this.bindings.clear();
   }

   close(): void {
      this.closed = true;
      this.clearTimers();
      const child = this.child;
      this.child = null;
      child?.stdin.end();
   }

   private clearTimers(): void {
      if (this.settle) clearTimeout(this.settle);
      if (this.asking) clearTimeout(this.asking);
      this.settle = this.asking = null;
   }

   private request(delay = PORTAL_SETTLE_MS): void {
      if (this.closed || this.settle) return;
      this.settle = setTimeout(() => {
         this.settle = null;
         this.send();
      }, delay);
   }

   private send(): void {
      const wanted = [...this.bindings.values()];
      if (this.failed || wanted.every((binding) => this.requested.has(binding.id))) return;
      try {
         const child = (this.child ??= this.launch());
         this.requested = new Set(wanted.map((binding) => binding.id));
         this.missing.clear();
         child.stdin.write(`${JSON.stringify({ action: "bind", shortcuts: wanted.map(({ id, description, trigger }) => ({ id, description, trigger })) })}\n`);
      } catch (error) {
         this.fail(error instanceof Error ? error.message : String(error));
         return;
      }
   }

   private launch(): ShortcutChild {
      const child = this.start();
      const output = createInterface({ input: child.stdout });
      output.on("line", (line) => {
         if (this.child === child) this.handle(line);
      });
      child.stderr.on("data", (value: Buffer) => {
         const text = value.toString("utf8").slice(0, 2000).trimEnd();
         if (text) this.events.warning(`shortcuts: ${text}`);
      });
      child.stdin.on("error", () => undefined);
      child.on("error", (error: Error) => this.ended(child, error.message));
      child.on("exit", (code: number | null) => this.ended(child, `the helper ended with ${code ?? "a signal"}`));
      return child;
   }

   private ended(child: ShortcutChild, reason: string): void {
      if (this.child !== child) return;
      this.child = null;
      this.requested.clear();
      if (this.asking) clearTimeout(this.asking);
      this.asking = null;
      if (this.closed || this.failed) return;
      this.events.warning(`shortcuts: ${reason}`);
      if (++this.restarts > MAX_RESTARTS) this.fail(reason);
      else this.request(RESTART_MS);
   }

   private fail(reason: string): void {
      this.failed = true;
      this.events.unavailable(reason);
   }

   private handle(line: string): void {
      let event: unknown;
      try {
         event = JSON.parse(line);
      } catch {
         return;
      }
      if (!event || typeof event !== "object" || !("event" in event)) return;
      if (event.event === "activated" && "id" in event) {
         for (const binding of this.bindings.values()) if (binding.id === event.id) binding.callback();
         return;
      }
      if (event.event === "missing" && "ids" in event && Array.isArray(event.ids)) {
         this.missing = new Set<unknown>(event.ids);
         const labels = [...this.bindings.values()].filter((binding) => this.missing.has(binding.id)).map((binding) => binding.description);
         if (labels.length) this.events.missing(labels);
         return;
      }
      if (event.event === "requested") {
         if (this.asking) clearTimeout(this.asking);
         this.asking = setTimeout(() => {
            this.asking = null;
            this.events.asking();
         }, PORTAL_ASKING_MS);
         return;
      }
      if (event.event === "lost") {
         // The portal restarted or ended the session. It already knows these shortcuts, so it won't ask again.
         this.requested.clear();
         this.request(RESTART_MS);
         return;
      }
      if (this.asking) clearTimeout(this.asking);
      this.asking = null;
      if (event.event === "bound" && "ids" in event && Array.isArray(event.ids)) {
         this.restarts = 0;
         const bound = new Set<unknown>(event.ids);
         this.refuse([...this.bindings.values()].filter((binding) => this.requested.has(binding.id) && !bound.has(binding.id)));
      } else if (event.event === "denied") this.refuse([...this.bindings.values()].filter((binding) => this.requested.has(binding.id)));
      else if (event.event === "unavailable") this.fail("reason" in event && typeof event.reason === "string" ? event.reason : "");
   }

   private refuse(bindings: Binding[]): void {
      const refused = bindings.filter((binding) => !this.missing.has(binding.id));
      if (refused.length) this.events.refused(refused.map((binding) => binding.description));
   }
}
