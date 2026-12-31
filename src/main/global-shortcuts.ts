import { globalShortcut } from "electron";
import type { Preferences } from "../shared/types";
import { bindingFor, clipLengthLabel, formatBinding, globalShortcutProblem, shortcutRegistry, type ShortcutAction } from "../shared/shortcuts";
import { helperPath } from "./app-paths";
import type { AppNotices } from "./app-notices";
import type { LogLevel } from "./diagnostics";
import { HeldKeys, windowsHotkey, windowsKey, type WindowsHotkey } from "./held-keys";
import { HyprlandShortcuts } from "./hyprland-shortcuts";
import type { NoticeSurface } from "./notice-routing";
import { PortalShortcuts } from "./portal-shortcuts";
import { functionKeyNames, x11KeyReleased, x11Reachable } from "./x11-shortcuts";

// Extra clip lengths share one desktop label, so changing a length doesn't ask the desktop about the key again.
type GlobalBinding = ShortcutAction | `clipLength:${number}`;

interface GlobalKeys {
   register: (accelerator: string, callback: () => void, label?: string) => boolean;
   unregister: (accelerator: string) => void;
   unregisterAll: () => void;
}

interface GlobalShortcutsOptions {
   /** Off on a copy of someone's data, so its shortcuts don't take the real app's keys. */
   enabled: boolean;
   /** Desktop portal shortcuts, the only global keys on Wayland desktops other than Hyprland. */
   portal: boolean;
   environment: NodeJS.ProcessEnv;
   preferences: () => Preferences;
   action: (id: ShortcutAction) => void;
   saveLength: (seconds: number) => void;
   /** Settles once a Windows key is let go. */
   keyReleased: (key: number) => Promise<void> | undefined;
   /** Watches Windows keys that reach AcroClip through `pressed` even when a game turns global shortcuts off. */
   watchKeys: (keys: WindowsHotkey[]) => void;
   notices: Pick<AppNotices, "notice" | "send">;
   log: (message: string, level?: LogLevel) => void;
}

const shortcutLabel = (id: GlobalBinding): string =>
   id.startsWith("clipLength:") ? "Save clip (other length)" : (shortcutRegistry.find((item) => item.id === id)?.label ?? id);

function globalBindings(value: Preferences): Map<GlobalBinding, string> {
   return new Map<GlobalBinding, string>(
      [
         ...shortcutRegistry.filter((item) => item.scope === "global").map((item) => [item.id, bindingFor(value, item.id)] as const),
         ...value.extraClips.map((length, index) => [`clipLength:${index}`, length.shortcut] as const),
      ].filter(([, key]) => key)
   );
}

const shortcutTaken = (id: GlobalBinding) => `Couldn't set a shortcut. Another app may use the keys for ${shortcutLabel(id)}. Choose others in Settings.`;

const blocksKey = (label: string, key: string) =>
   `Couldn't set a shortcut. ${formatBinding(key, false)} alone for ${label} would block that key in every app. Add Ctrl or Alt in Settings.`;

/** Global shortcuts through whatever the desktop offers: Hyprland binds, the desktop portal, or Electron's key grabs. */
export class GlobalShortcuts {
   private suspended = false;
   private readonly reported = new Set<GlobalBinding>();
   private readonly installed = new Map<GlobalBinding, string>();
   private readonly hyprland: HyprlandShortcuts | null;
   private readonly portal: PortalShortcuts | null;
   private readonly keys: GlobalKeys;
   private readonly held: HeldKeys;
   private readonly options: GlobalShortcutsOptions;

   constructor(options: GlobalShortcutsOptions) {
      this.options = options;
      this.held = new HeldKeys((accelerator) => this.released(accelerator));
      const { notices, log } = options;
      this.hyprland = HyprlandShortcuts.detect(options.environment, (message) => log(message, "warn"));
      this.portal = options.portal
         ? new PortalShortcuts(() => PortalShortcuts.spawn(helperPath("acroclip-notifier")), {
              asking: () =>
                 notices.notice("Your desktop is asking about AcroClip's shortcuts. Allow them to save clips from any window.", false, "info", "action", {
                    tone: "warning",
                 }),
              refused: (labels) => {
                 log(`shortcuts: the desktop set no key for ${labels.join(", ")}`, "warn");
                 if (labels.includes(shortcutLabel("saveClip"))) notices.notice("Save clip has no key. Set one in your desktop's shortcut settings.", true);
              },
              missing: (labels) => {
                 for (const label of labels)
                    notices.notice(`${label}: your keyboard layout doesn't offer that key to apps. Choose another in Settings.`, true, "info", "action");
              },
              unavailable: (reason) => {
                 log(`shortcuts: unavailable: ${reason}`, "error");
                 notices.notice(
                    `No shortcuts on this desktop. To save clips, set a key in its settings that runs ${options.environment["APPIMAGE"] ?? "acroclip"} --clip`,
                    true
                 );
              },
              warning: (message) => log(message, "warn"),
           })
         : null;
      this.keys = !options.enabled
         ? { register: () => true, unregister: () => undefined, unregisterAll: () => undefined }
         : (this.hyprland ??
           this.portal ?? {
              register: (accelerator, callback) =>
                 (process.platform !== "linux" || x11Reachable(accelerator, () => functionKeyNames(helperPath("acroclip-notifier")))) &&
                 globalShortcut.register(accelerator, callback),
              unregister: (accelerator) => globalShortcut.unregister(accelerator),
              unregisterAll: () => globalShortcut.unregisterAll(),
           });
   }

   /** Lets the window record a key combination without triggering the shortcut it replaces. */
   suspend(enabled: boolean): void {
      if (this.suspended === enabled) return;
      this.suspended = enabled;
      const lost = new Set<GlobalBinding>();
      for (const [id, key] of this.installed) {
         if (enabled) this.keys.unregister(key);
         else if (!this.register(id, key)) {
            lost.add(id);
            this.report(id, shortcutTaken(id), "action");
         }
      }
      this.watch(lost);
   }

   /** Runs the shortcut of a watched key. The system may report the same press, which then counts as a repeat. */
   pressed({ key, modifiers }: WindowsHotkey): void {
      if (this.suspended) return;
      for (const [id, accelerator] of this.installed) {
         const hotkey = windowsHotkey(accelerator);
         if (hotkey?.key === key && hotkey.modifiers === modifiers) this.run(id, accelerator);
      }
   }

   /** Installs the shortcuts of next and returns how to put the previous ones back. Throws when a changed key isn't available. */
   install(next: Preferences, current: Preferences | null): () => void {
      // Desktop shortcut prompts would open behind AcroClip's window before setup.
      if (this.portal && !next.setupComplete) return () => {};
      const desired = globalBindings(next);
      if (JSON.stringify([...desired]) === JSON.stringify([...this.installed])) return () => {};
      const previous = new Map(this.installed);
      const clear = () => {
         for (const key of this.installed.values()) this.keys.unregister(key);
         this.installed.clear();
      };
      const restore = () => {
         clear();
         for (const [id, key] of previous) if (this.register(id, key)) this.installed.set(id, key);
         this.watch();
      };
      clear();
      for (const [id, key] of desired) {
         if (this.register(id, key)) this.installed.set(id, key);
         else if (!current) this.report(id, shortcutTaken(id));
         else if (globalBindings(current).get(id) !== key) {
            restore();
            throw new Error(shortcutTaken(id));
         }
      }
      this.watch();
      for (const id of this.reported)
         if (this.installed.has(id) || !desired.has(id)) {
            this.reported.delete(id);
            this.options.notices.send({ type: "notice-clear", key: `shortcut:${id}` });
         }
      return restore;
   }

   private report(id: GlobalBinding, message: string, surface: NoticeSurface = "background"): void {
      this.reported.add(id);
      this.options.notices.notice(message, true, "info", surface, { key: `shortcut:${id}` });
   }

   /** Installs the saved shortcuts at launch and names the ones the system can't offer. */
   installSaved(preferences: Preferences): void {
      this.install(preferences, null);
      for (const item of shortcutRegistry.filter((entry) => entry.scope === "global")) {
         const key = bindingFor(preferences, item.id);
         if (globalShortcutProblem(key)) this.report(item.id, blocksKey(item.label, key));
      }
      for (const [index, length] of preferences.extraClips.entries()) {
         if (globalShortcutProblem(length.shortcut)) this.report(`clipLength:${index}`, blocksKey(clipLengthLabel(length.seconds), length.shortcut));
      }
   }

   release(): void {
      this.keys.unregisterAll();
      this.hyprland?.close();
   }

   // Hyprland keeps runtime binds after AcroClip ends, for example on a signal from the session.
   close(): void {
      this.hyprland?.close();
      this.portal?.close();
   }

   private register(id: GlobalBinding, key: string): boolean {
      return this.keys.register(key, () => this.run(id, key), shortcutLabel(id));
   }

   private run(id: GlobalBinding, key: string): void {
      if (this.held.pressed(key)) this.trigger(id);
   }

   /** Only keys AcroClip really holds. One that another app took isn't AcroClip's to act on. */
   private watch(lost: ReadonlySet<GlobalBinding> = new Set()): void {
      if (!this.options.enabled) return;
      const held = this.suspended ? [] : [...this.installed].filter(([id]) => !lost.has(id));
      this.options.watchKeys(held.flatMap(([, key]) => windowsHotkey(key) ?? []));
   }

   private released(accelerator: string): Promise<void> | undefined {
      if (process.platform === "win32") {
         const key = windowsKey(accelerator);
         return key === undefined ? undefined : this.options.keyReleased(key);
      }
      // Only X11 repeats a shortcut whose key is held. Hyprland, the desktop portal and macOS run it once.
      const x11 = process.platform === "linux" && !this.hyprland && !this.portal;
      return x11 ? x11KeyReleased(helperPath("acroclip-notifier"), accelerator) : undefined;
   }

   private trigger(id: GlobalBinding): void {
      if (id.startsWith("clipLength:")) {
         const length = this.options.preferences().extraClips[Number(id.slice("clipLength:".length))];
         if (length) this.options.saveLength(length.seconds);
         return;
      }
      const action = shortcutRegistry.find((item) => item.id === id);
      if (action) this.options.action(action.id);
   }
}
