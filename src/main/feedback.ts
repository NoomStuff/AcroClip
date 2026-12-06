import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { linuxRecorderEnvironment } from "./linux-runtime";
import { nativeImage, Notification } from "electron";
import type { BannerOpen } from "../shared/types";

/**
 * What is being captured, so the banner shows on that screen and stays there while focus moves.
 * A window's native handle, a screen's bounds in physical pixels, a macOS display ID, or a Wayland
 * output's connector.
 */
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
   recordingStatus?: "starting" | "recording" | "paused" | "stopped" | "error";
   errorTitle?: string;
   detail?: string;
   artwork?: string;
   /** The artwork is an application icon, drawn inside the tile instead of filling it like a clip thumbnail. */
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
/** The banner's two lines, for desktops that show a system notification instead. */
function systemNotice(message: string, error: boolean, busy: boolean, details: FeedbackDetails, open?: BannerOpen): SystemNotice {
   if (error) return { title: details.errorTitle || "AcroClip error", body: details.errorTitle ? details.detail || "" : message, busy, open };
   return { title: message, body: details.detail ?? "", busy, open };
}

const HELPER_RESTARTS = 2;
/** The Linux helper's exit code when the desktop can't show its banner, such as a Wayland compositor without layer-shell. */
const HELPER_UNAVAILABLE = 3;

/** Feedback is independent of the library renderer and never acquires focus. */
export class Feedback {
   private child: ChildProcessWithoutNullStreams | null = null;
   private notification: Notification | null = null;
   private visible: { id: string; notice: SystemNotice } | null = null;
   /** The system notification on screen, so busy updates with the same title do not post again. */
   private shown: SystemNotice | null = null;
   private displayTimeout: ReturnType<typeof setTimeout> | null = null;
   /** A helper that has shown a banner is warm. Until then the deadline also covers its start, which a fresh install slows while it is scanned. */
   private helperShown = false;
   private awaitingShown: string | null = null;
   private sequence = 0;
   /** Failures so far. The helper restarts after each one, up to a limit, then the session stays on system notifications. */
   private helperFailures = 0;
   private readonly executable: string;
   private readonly onWarning: (message: string) => void;
   private readonly icon: string;
   private readonly artwork: string;
   /** Asked for each banner. Without a target the helper uses the screen in use, as before. */
   locate: () => BannerTarget | undefined = () => undefined;
   /** Clicking a banner or system notification brings the app up, at what the banner was about. */
   clicked: (open: BannerOpen | undefined) => void = () => undefined;
   constructor(executable: string, onWarning: (message: string) => void, icon: string) {
      this.executable = executable;
      this.onWarning = onWarning;
      this.icon = icon;
      this.artwork = nativeImage.createFromPath(icon).resize({ width: 128, height: 128 }).toDataURL();
   }
   private get helperAvailable(): boolean {
      return this.helperFailures <= HELPER_RESTARTS && existsSync(this.executable);
   }
   /** Starts the helper ahead of the first banner, so that banner does not wait for the process to load. */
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
      return child;
   }
   private startFailed(failure: unknown): void {
      this.helperFailures++;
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
      this.helperFailures = HELPER_RESTARTS + 1;
      this.dropHelper(child, "Native feedback uses system notifications on this desktop");
   }
   private failHelper(child: ChildProcessWithoutNullStreams, reason: string): void {
      if (this.child !== child) return;
      this.helperFailures++;
      this.dropHelper(child, `Native feedback failed: ${reason}`);
   }
   /** Stops using the helper, and shows a banner it still owed as a system notification. */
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
