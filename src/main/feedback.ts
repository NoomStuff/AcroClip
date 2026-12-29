import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import type { WindowsHotkey } from "./held-keys";
import { linuxRecorderEnvironment } from "./linux-runtime";
import { nativeImage, Notification } from "electron";
import type { BannerOpen } from "../shared/types";

export interface BannerTarget {
   window?: string;
   bounds?: { x: number; y: number; width: number; height: number };
   display?: string;
   output?: string;
}

export interface FeedbackDetails {
   completed?: boolean;
   replay?: boolean;
   pulse?: boolean;
   recordingStatus?: "starting" | "recording" | "paused" | "stopped" | "warning" | "update" | "error";
   /** Stays up as long as an error does, for text that takes longer to read. */
   lingers?: boolean;
   errorTitle?: string;
   detail?: string;
   artwork?: string;
   artworkIcon?: boolean;
   sound?: string;
   visual?: boolean;
   preserveBanner?: boolean;
   open?: BannerOpen;
}

interface SystemNotice {
   title: string;
   body: string;
   busy: boolean;
   open: BannerOpen | undefined;
}
function systemNotice(message: string, error: boolean, busy: boolean, details: FeedbackDetails, open?: BannerOpen): SystemNotice {
   if (error) return { title: details.errorTitle || "AcroClip error", body: details.errorTitle ? details.detail || "" : message, busy, open };
   return { title: message, body: details.detail ?? "", busy, open };
}

const HELPER_RESTARTS = 2;
const HELPER_FORGIVES_MS = 5 * 60_000;
const HELPER_UNAVAILABLE = 3;
const EXCLUSIVE_ANSWER_MS = 250;

export class Feedback {
   private child: ChildProcessWithoutNullStreams | null = null;
   private notification: Notification | null = null;
   private visible: { id: string; notice: SystemNotice } | null = null;
   private shown: SystemNotice | null = null;
   private displayTimeout: ReturnType<typeof setTimeout> | null = null;
   // Before the first banner, the deadline also covers the helper's start, which a fresh install slows while it is scanned.
   private helperShown = false;
   private awaitingShown: string | null = null;
   private readonly exclusiveQueries = new Set<(owned: boolean) => void>();
   private readonly releases = new Map<number, () => void>();
   private watched: readonly WindowsHotkey[] = [];
   /** A watched key was pressed. The shortcut itself may report the same press. */
   keyPressed: (hotkey: WindowsHotkey) => void = () => undefined;
   private sequence = 0;
   private helperFailures: number[] = [];
   private helperUnavailable = false;
   private readonly executable: string;
   private readonly onWarning: (message: string) => void;
   private readonly icon: string;
   private readonly artwork: string;
   locate: () => BannerTarget | undefined = () => undefined;
   clicked: (open: BannerOpen | undefined) => void = () => undefined;
   constructor(executable: string, onWarning: (message: string) => void, icon: string) {
      this.executable = executable;
      this.onWarning = onWarning;
      this.icon = icon;
      this.artwork = nativeImage.createFromPath(icon).resize({ width: 128, height: 128 }).toDataURL();
   }
   private get helperAvailable(): boolean {
      if (this.helperUnavailable) return false;
      const now = performance.now();
      this.helperFailures = this.helperFailures.filter((at) => now - at < HELPER_FORGIVES_MS);
      return this.helperFailures.length <= HELPER_RESTARTS && existsSync(this.executable);
   }
   get showing(): boolean {
      return this.visible !== null;
   }
   start(): void {
      if (this.child || !this.helperAvailable) return;
      try {
         this.helper();
      } catch (failure) {
         this.startFailed(failure);
      }
   }
   /** Desktops ship different players. Ubuntu's PipeWire has no paplay, and a PulseAudio system has no pw-play. */
   private readonly players = ["paplay", "pw-play", "aplay"];
   private playSound(file: string): void {
      const name = this.players[0];
      if (!name) return;
      const player = spawn(name, [file], { windowsHide: true, stdio: "ignore" });
      player.once("error", (failure) => {
         if ((failure as NodeJS.ErrnoException).code !== "ENOENT") return this.onWarning(`Feedback sound failed: ${failure.message}`);
         if (this.players[0] === name) this.players.shift();
         if (this.players.length) this.playSound(file);
         else this.onWarning("Feedback sound failed: no sound player is installed");
      });
   }
   show(message: string, error = false, saving = false, { open, ...details }: FeedbackDetails = {}): void {
      if (details.visual === false && !details.sound && !this.child) return;
      if (details.sound && process.platform === "linux") {
         this.playSound(details.sound);
      }
      if (this.helperAvailable) {
         try {
            const child = this.helper();
            const id = String(++this.sequence);
            // An empty window thumbnail arrives as a data URL with no image in it.
            const artwork = details.artwork && /^data:image\/[\w.+-]+;base64,./.test(details.artwork) ? details.artwork : "";
            if (details.visual !== false) {
               this.clearDisplayTimeout();
               this.visible = { id, notice: systemNotice(message, error, saving, details, open) };
               this.awaitingShown = id;
               // A busy main thread runs this timer before it reads an acknowledgement already waiting in the pipe. setImmediate reads the pipe first.
               this.displayTimeout = setTimeout(
                  () =>
                     setImmediate(() => {
                        if (this.awaitingShown === id) this.failHelper(child, "Banner display timed out");
                     }),
                  this.helperShown ? 2000 : 6000
               );
               this.displayTimeout.unref();
            } else if (!details.preserveBanner) {
               this.clearDisplayTimeout();
               this.visible = null;
            }
            child.stdin.write(
               `${JSON.stringify({ id, message: message.slice(0, 4000), error, saving, ...details, target: this.locate(), sound: process.platform === "linux" ? undefined : details.sound, artwork: details.recordingStatus ? "" : artwork || this.artwork, artworkIcon: details.artworkIcon === true || !artwork })}\n`
            );
            return;
         } catch (failure) {
            if (this.child) {
               this.failHelper(this.child, failure instanceof Error ? failure.message : "Native feedback could not start");
               return;
            }
            this.startFailed(failure);
         }
      }
      if (details.visual !== false) this.system(systemNotice(message, error, saving, details, open));
   }
   /** Whether a game in exclusive fullscreen has the screen in front, where no window can show. Only Windows has that. The helper remembers the window in front for `handBackFocus`. */
   async exclusiveFullscreen(): Promise<boolean> {
      if (process.platform !== "win32" || !this.child) return false;
      const { stdin } = this.child;
      return new Promise((resolve) => {
         const answer = (owned: boolean) => {
            clearTimeout(timeout);
            this.exclusiveQueries.delete(answer);
            resolve(owned);
         };
         const timeout = setTimeout(answer, EXCLUSIVE_ANSWER_MS, false);
         this.exclusiveQueries.add(answer);
         stdin.write(`${JSON.stringify({ action: "exclusive" })}\n`);
      });
   }
   /** Puts a window in front when Windows doesn't let AcroClip do it, as after a key that a game kept from being a shortcut. */
   takeFocus(window: Buffer): void {
      if (process.platform !== "win32") return;
      this.child?.stdin.write(`${JSON.stringify({ action: "take-focus", window: Number(window.readBigUInt64LE()) })}\n`);
   }
   /** Windows lets the helper choose the window in front, since the app that has the focus started it. */
   handBackFocus(): void {
      this.child?.stdin.write(`${JSON.stringify({ action: "focus-back" })}\n`);
   }
   /** Settles once a Windows virtual key is let go. Only the Windows helper can tell. */
   keyReleased(key: number): Promise<void> | undefined {
      if (process.platform !== "win32" || !this.child) return undefined;
      const { stdin } = this.child;
      return new Promise((resolve) => {
         this.releases.set(key, resolve);
         stdin.write(`${JSON.stringify({ action: "released", key })}\n`);
      });
   }
   /** Reports these keys through `keyPressed`, also in games that turn global shortcuts off. */
   watchKeys(keys: readonly WindowsHotkey[]): void {
      if (process.platform !== "win32") return;
      this.watched = keys;
      if (this.child) this.sendWatched(this.child);
   }
   private sendWatched(child: ChildProcessWithoutNullStreams): void {
      child.stdin.write(`${JSON.stringify({ action: "watch", keys: this.watched })}\n`);
   }
   private helper(): ChildProcessWithoutNullStreams {
      if (this.child) return this.child;
      // The helper outlives app start, so it must not hold the folder the app was started from, such as the updater's pending installer.
      // On Linux the helper shares the recorder's libraries, including copies used only when the host lacks them.
      const env = process.platform === "linux" ? linuxRecorderEnvironment(dirname(this.executable)) : process.env;
      const child = spawn(this.executable, [], { cwd: dirname(this.executable), env, windowsHide: true, stdio: "pipe" });
      this.child = child;
      const output = createInterface({ input: child.stdout });
      output.on("line", (line) => {
         if (this.child !== child) return;
         let event: unknown;
         try {
            event = JSON.parse(line);
         } catch {
            return;
         }
         if (event && typeof event === "object" && "event" in event && event.event === "exclusive") {
            for (const answer of [...this.exclusiveQueries]) answer("owned" in event && event.owned === true);
            return;
         }
         if (event && typeof event === "object" && "event" in event && event.event === "released" && "key" in event) {
            const key = Number(event.key);
            this.releases.get(key)?.();
            this.releases.delete(key);
            return;
         }
         if (event && typeof event === "object" && "event" in event && event.event === "pressed" && "key" in event && "modifiers" in event) {
            this.keyPressed({ key: Number(event.key), modifiers: Number(event.modifiers) });
            return;
         }
         if (!event || typeof event !== "object" || !("id" in event) || event.id !== this.visible?.id || !("event" in event)) return;
         if (event.event === "shown" && "visible" in event && event.visible === true) {
            this.helperShown = true;
            this.clearDisplayTimeout();
         } else if (event.event === "clicked") {
            this.clicked(this.visible?.notice.open);
         } else if (event.event === "hidden") {
            this.clearDisplayTimeout();
            this.visible = null;
         } else if (event.event === "failed" || event.event === "shown") this.failHelper(child, "Banner could not display");
      });
      child.once("close", () => output.close());
      child.stderr.on("data", (value: Buffer) => {
         const text = value.toString("utf8").slice(0, 4000).trimEnd();
         if (text) this.onWarning(text);
      });
      child.once("error", (failure) => {
         this.failHelper(child, failure.message);
      });
      child.once("exit", (code) => {
         if (code === HELPER_UNAVAILABLE) this.unavailable(child);
         else this.failHelper(child, "Notification helper exited unexpectedly");
      });
      child.stdin.on("error", (failure) => this.failHelper(child, failure.message));
      if (this.watched.length) this.sendWatched(child);
      return child;
   }
   private startFailed(failure: unknown): void {
      this.helperFailures.push(performance.now());
      this.onWarning(failure instanceof Error ? failure.message : "Native feedback could not start");
   }
   private clearDisplayTimeout(): void {
      if (this.displayTimeout) clearTimeout(this.displayTimeout);
      this.displayTimeout = null;
      this.awaitingShown = null;
   }
   /** The desktop can't show banners. Restarting would fail the same way, so the session stays on system notifications. */
   private unavailable(child: ChildProcessWithoutNullStreams): void {
      if (this.child !== child) return;
      this.helperUnavailable = true;
      this.dropHelper(child, "Native feedback uses system notifications on this desktop");
   }
   private failHelper(child: ChildProcessWithoutNullStreams, reason: string): void {
      if (this.child !== child) return;
      this.helperFailures.push(performance.now());
      this.dropHelper(child, `Native feedback failed: ${reason}`);
   }
   private dropHelper(child: ChildProcessWithoutNullStreams, message: string): void {
      this.child = null;
      this.helperShown = false;
      this.clearDisplayTimeout();
      const pending = this.visible;
      this.visible = null;
      this.onWarning(message);
      child.kill();
      if (pending) this.system(pending.notice);
   }
   private system(notice: SystemNotice): void {
      // Progress such as "Starting capture…" changes its detail often. A banner animates that; a system notification would post again each time.
      if (notice.busy && this.notification && this.shown?.title === notice.title) return;
      try {
         if (!Notification.isSupported()) {
            this.onWarning("System notifications are unavailable");
            return;
         }
         this.notification?.close();
         this.shown = notice;
         this.notification = new Notification({ title: notice.title, body: notice.body, icon: this.icon, silent: true });
         this.notification.on("failed", (_event, reason) => this.onWarning(`System feedback failed: ${reason}`));
         this.notification.on("click", () => this.clicked(notice.open));
         this.notification.on("close", () => {
            if (this.shown === notice) this.shown = null;
         });
         this.notification.show();
      } catch (failure) {
         this.onWarning(`System feedback failed: ${failure instanceof Error ? failure.message : "Notification could not display"}`);
      }
   }
   close(): void {
      this.clearDisplayTimeout();
      this.visible = null;
      this.notification?.close();
      const child = this.child;
      this.child = null;
      if (!child) return;
      child.stdin.end(`${JSON.stringify({ action: "exit" })}\n`);
      const timeout = setTimeout(() => child.kill(), 1000);
      timeout.unref();
      child.once("exit", () => clearTimeout(timeout));
   }
}
