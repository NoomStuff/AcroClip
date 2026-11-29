import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";

/**
 * Global shortcuts on Hyprland. Wayland gives apps no global key grabs, and Hyprland's shortcut
 * portal only works after the user writes a bind for each shortcut by hand. Hyprland can add binds at
 * runtime instead: each one raises a custom event on the compositor's event socket, which works no
 * matter which window has focus.
 */

type Run = (args: string[]) => string;
interface Binding {
   key: string;
   modmask: number;
   event: string;
   callback: () => void;
}

const modifiers: Record<string, { name: string; mask: number }> = {
   commandorcontrol: { name: "CTRL", mask: 4 },
   cmdorctrl: { name: "CTRL", mask: 4 },
   control: { name: "CTRL", mask: 4 },
   ctrl: { name: "CTRL", mask: 4 },
   alt: { name: "ALT", mask: 8 },
   option: { name: "ALT", mask: 8 },
   altgr: { name: "MOD5", mask: 128 },
   shift: { name: "SHIFT", mask: 1 },
   super: { name: "SUPER", mask: 64 },
   meta: { name: "SUPER", mask: 64 },
   command: { name: "SUPER", mask: 64 },
   cmd: { name: "SUPER", mask: 64 },
};
// Electron accelerator keys by their XKB keysym names, which Hyprland binds by.
const keysyms: Record<string, string> = {
   space: "space",
   plus: "plus",
   tab: "Tab",
   backspace: "BackSpace",
   delete: "Delete",
   insert: "Insert",
   return: "Return",
   enter: "Return",
   up: "Up",
   down: "Down",
   left: "Left",
   right: "Right",
   home: "Home",
   end: "End",
   pageup: "Prior",
   pagedown: "Next",
   escape: "Escape",
   esc: "Escape",
   printscreen: "Print",
   scrolllock: "Scroll_Lock",
   numlock: "Num_Lock",
   capslock: "Caps_Lock",
   volumeup: "XF86AudioRaiseVolume",
   volumedown: "XF86AudioLowerVolume",
   volumemute: "XF86AudioMute",
   medianexttrack: "XF86AudioNext",
   mediaprevioustrack: "XF86AudioPrev",
   mediastop: "XF86AudioStop",
   mediaplaypause: "XF86AudioPlay",
   numdec: "KP_Decimal",
   numadd: "KP_Add",
   numsub: "KP_Subtract",
   nummult: "KP_Multiply",
   numdiv: "KP_Divide",
   ",": "comma",
   ".": "period",
   "/": "slash",
   "\\": "backslash",
   ";": "semicolon",
   "'": "apostrophe",
   "[": "bracketleft",
   "]": "bracketright",
   "-": "minus",
   "=": "equal",
   "`": "grave",
};

/** The Hyprland bind for an Electron accelerator, or null when Hyprland can't name the key. */
export function hyprlandBinding(accelerator: string): { key: string; modmask: number; text: string } | null {
   const parts = accelerator.split("+");
   // "Plus" is the key name for +, so a binding never ends in an empty part.
   const key = parts.pop();
   if (!key) return null;
   const names: string[] = [];
   let modmask = 0;
   for (const part of parts) {
      const modifier = modifiers[part.toLowerCase()];
      if (!modifier) return null;
      if (modmask & modifier.mask) continue;
      modmask |= modifier.mask;
      names.push(modifier.name);
   }
   const lower = key.toLowerCase();
   let name = keysyms[lower] ?? keysyms[key];
   if (!name && /^[a-z0-9]$/i.test(key)) name = key.toUpperCase();
   if (!name && /^f([1-9]|1\d|2[0-4])$/i.test(key)) name = key.toUpperCase();
   if (!name && /^num\d$/.test(lower)) name = `KP_${lower.slice(3)}`;
   if (!name) return null;
   return { key: name, modmask, text: [...names, name].join(" + ") };
}

const lua = (value: string) => JSON.stringify(value);
/** Marks AcroClip's binds, so a later run can tell them from the user's own. */
const description = "AcroClip shortcut";
function bindText(modmask: number, key: string): string {
   const names = [
      [4, "CTRL"],
      [8, "ALT"],
      [128, "MOD5"],
      [1, "SHIFT"],
      [64, "SUPER"],
   ] as const;
   return [...names.filter(([mask]) => modmask & mask).map(([, name]) => name), key].join(" + ");
}
interface HyprlandBind {
   modmask?: number;
   key?: string;
   submap?: string;
   description?: string;
}

export class HyprlandShortcuts {
   private readonly bindings = new Map<string, Binding>();
   private socket: Socket | null = null;
   private buffer = "";
   private closed = false;
   private reconnect: ReturnType<typeof setTimeout> | null = null;
   private nextEvent = 0;
   private readonly events: string;
   private readonly run: Run;
   private readonly onWarning: (message: string) => void;

   private constructor(events: string, run: Run, onWarning: (message: string) => void) {
      this.events = events;
      this.run = run;
      this.onWarning = onWarning;
      // A run that ended without cleaning up, like a crash, leaves its binds behind.
      for (const bind of this.binds()) if (bind.description === description && bind.key) this.unbind(bindText(bind.modmask ?? 0, bind.key));
      this.listen();
   }

   /** A Hyprland session whose config is Lua, so binds can be added at runtime, or null. */
   static detect(
      environment: NodeJS.ProcessEnv = process.env,
      onWarning: (message: string) => void = () => undefined,
      run: Run = (args) => execFileSync("hyprctl", args, { encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "pipe"] })
   ): HyprlandShortcuts | null {
      const signature = environment["HYPRLAND_INSTANCE_SIGNATURE"];
      const runtime = environment["XDG_RUNTIME_DIR"];
      if (process.platform !== "linux" || !signature || !runtime || !environment["WAYLAND_DISPLAY"]) return null;
      const events = join(runtime, "hypr", signature, ".socket2.sock");
      if (!existsSync(events)) return null;
      try {
         if (run(["eval", "local _ = hl.bind and hl.unbind and hl.dsp.event"]).trim() !== "ok") return null;
      } catch {
         return null;
      }
      return new HyprlandShortcuts(events, run, onWarning);
   }

   register(accelerator: string, callback: () => void): boolean {
      const binding = hyprlandBinding(accelerator);
      if (!binding || this.bindings.has(accelerator) || this.taken(binding)) return false;
      const event = `acroclip:shortcut:${++this.nextEvent}`;
      if (!this.bind(binding.text, event)) return false;
      this.bindings.set(accelerator, { key: binding.key, modmask: binding.modmask, event, callback });
      return true;
   }

   unregister(accelerator: string): void {
      const binding = this.bindings.get(accelerator);
      if (!binding) return;
      this.bindings.delete(accelerator);
      this.unbind(hyprlandBinding(accelerator)!.text);
   }

   unregisterAll(): void {
      for (const accelerator of [...this.bindings.keys()]) this.unregister(accelerator);
   }

   close(): void {
      this.unregisterAll();
      this.closed = true;
      if (this.reconnect) clearTimeout(this.reconnect);
      this.socket?.destroy();
      this.socket = null;
   }

   private binds(): HyprlandBind[] {
      try {
         const binds: unknown = JSON.parse(this.run(["binds", "-j"]));
         return Array.isArray(binds) ? (binds as HyprlandBind[]) : [];
      } catch {
         return [];
      }
   }

   /** Someone else's bind on the same keys. Ours would fire alongside it, so the keys count as taken. */
   private taken(binding: { key: string; modmask: number }): boolean {
      return this.binds().some(
         (bind) => !bind.submap && bind.description !== description && bind.modmask === binding.modmask && bind.key?.toLowerCase() === binding.key.toLowerCase()
      );
   }

   private unbind(text: string): void {
      try {
         this.run(["eval", `hl.unbind(${lua(text)})`]);
      } catch (error) {
         this.onWarning(`shortcuts: Hyprland kept ${text}: ${error instanceof Error ? error.message : String(error)}`);
      }
   }

   private bind(text: string, event: string): boolean {
      try {
         return this.run(["eval", `hl.bind(${lua(text)}, hl.dsp.event(${lua(event)}), { description = ${lua(description)} })`]).trim() === "ok";
      } catch (error) {
         this.onWarning(`shortcuts: Hyprland refused ${text}: ${error instanceof Error ? error.message : String(error)}`);
         return false;
      }
   }

   private listen(): void {
      if (this.closed) return;
      const socket = connect(this.events);
      this.socket = socket;
      socket.setEncoding("utf8");
      socket.on("data", (chunk: string) => {
         this.buffer += chunk;
         const lines = this.buffer.split("\n");
         this.buffer = lines.pop() ?? "";
         for (const line of lines) this.handle(line);
      });
      socket.on("error", () => undefined);
      socket.on("close", () => {
         if (this.socket === socket) this.socket = null;
         // Hyprland restarting gives a new instance, so only a dropped connection to this one retries.
         if (!this.closed && existsSync(this.events)) this.reconnect = setTimeout(() => this.listen(), 2000);
      });
   }

   private handle(line: string): void {
      const separator = line.indexOf(">>");
      if (separator < 0) return;
      const name = line.slice(0, separator);
      const data = line.slice(separator + 2);
      if (name === "custom") {
         for (const binding of this.bindings.values()) if (binding.event === data) binding.callback();
      } else if (name === "configreloaded") {
         // A reload rebuilds Hyprland's binds from the user's config, which drops ours.
         for (const [accelerator, binding] of this.bindings)
            if (!this.bind(hyprlandBinding(accelerator)!.text, binding.event)) this.bindings.delete(accelerator);
      }
   }
}
