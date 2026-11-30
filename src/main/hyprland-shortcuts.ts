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
   fired: number;
}
/** A layout that gives F16 its own name fires both of its binds for one press. */
const SAME_PRESS_MS = 30;

const modifiers: Record<string, number> = {
   commandorcontrol: 4,
   cmdorctrl: 4,
   control: 4,
   ctrl: 4,
   alt: 8,
   option: 8,
   altgr: 128,
   shift: 1,
   super: 64,
   meta: 64,
   command: 64,
   cmd: 64,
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

// Most layouts give F13 to F24 other names, or none. Their key codes are the kernel's plus 8.
const functionKeySymbols: Record<string, string> = {
   F13: "XF86Tools",
   F14: "XF86Launch5",
   F15: "XF86Launch6",
   F16: "XF86Launch7",
   F17: "XF86Launch8",
   F18: "XF86Launch9",
   F20: "XF86AudioMicMute",
   F21: "XF86TouchpadToggle",
   F22: "XF86TouchpadOn",
   F23: "XF86TouchpadOff",
};
function functionKeyCode(key: string): number | null {
   const number = Number(/^F(1[3-9]|2[0-4])$/.exec(key)?.[1]);
   return number ? number + 178 : null;
}
/** The keys to bind for one shortcut. A layout may put F16 itself on another key, which its code wouldn't catch. */
function boundKeys(key: string): string[] {
   const code = functionKeyCode(key);
   return code === null ? [key] : [key, `code:${code}`];
}

/** The Hyprland bind for an Electron accelerator, or null when Hyprland can't name the key. */
export function hyprlandBinding(accelerator: string): { key: string; modmask: number } | null {
   const parts = accelerator.split("+");
   // "Plus" is the key name for +, so a binding never ends in an empty part.
   const key = parts.pop();
   if (!key) return null;
   let modmask = 0;
   for (const part of parts) {
      const modifier = modifiers[part.toLowerCase()];
      if (!modifier) return null;
      modmask |= modifier;
   }
   const lower = key.toLowerCase();
   let name = keysyms[lower] ?? keysyms[key];
   if (!name && /^[a-z0-9]$/i.test(key)) name = key.toUpperCase();
   if (!name && /^f([1-9]|1\d|2[0-4])$/i.test(key)) name = key.toUpperCase();
   if (!name && /^num\d$/.test(lower)) name = `KP_${lower.slice(3)}`;
   if (!name) return null;
   return { key: name, modmask };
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
   keycode?: number;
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
      for (const bind of this.binds()) {
         const key = bind.key || (bind.keycode ? `code:${bind.keycode}` : "");
         if (bind.description === description && key) this.unbind(bindText(bind.modmask ?? 0, key));
      }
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
      if (!this.bindKeys(binding, event)) return false;
      this.bindings.set(accelerator, { key: binding.key, modmask: binding.modmask, event, callback, fired: 0 });
      return true;
   }

   unregister(accelerator: string): void {
      const binding = this.bindings.get(accelerator);
      if (!binding) return;
      this.bindings.delete(accelerator);
      for (const key of boundKeys(binding.key)) this.unbind(bindText(binding.modmask, key));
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
      const code = functionKeyCode(binding.key);
      const names = [binding.key, functionKeySymbols[binding.key]].map((name) => name?.toLowerCase());
      return this.binds().some(
         (bind) =>
            !bind.submap &&
            bind.description !== description &&
            bind.modmask === binding.modmask &&
            (bind.key ? names.includes(bind.key.toLowerCase()) : code !== null && bind.keycode === code)
      );
   }

   private unbind(text: string): void {
      try {
         this.run(["eval", `hl.unbind(${lua(text)})`]);
      } catch (error) {
         this.onWarning(`shortcuts: Hyprland kept ${text}: ${error instanceof Error ? error.message : String(error)}`);
      }
   }

   private bindKeys(binding: { key: string; modmask: number }, event: string): boolean {
      const texts = boundKeys(binding.key).map((key) => bindText(binding.modmask, key));
      const bound = texts.filter((text) => this.bind(text, event));
      if (bound.length === texts.length) return true;
      for (const text of bound) this.unbind(text);
      return false;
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
         for (const binding of this.bindings.values())
            if (binding.event === data && Date.now() - binding.fired >= SAME_PRESS_MS) {
               binding.fired = Date.now();
               binding.callback();
            }
      } else if (name === "configreloaded") {
         // A reload rebuilds Hyprland's binds from the user's config, which drops ours.
         for (const [accelerator, binding] of this.bindings) if (!this.bindKeys(binding, binding.event)) this.bindings.delete(accelerator);
      }
   }
}
