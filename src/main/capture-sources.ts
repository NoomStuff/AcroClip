import { isWaylandSession } from "./linux-session";
import { app, desktopCapturer, nativeImage, screen } from "electron";
import type { DesktopCapturerSource } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CaptureSource, GameCandidate, RecordingCapabilities } from "../shared/types";
import { waylandSources, windowsScreenNames } from "../shared/capture-policy";
import { DesktopEntries, type RasterizeIcon } from "./desktop-entries";
import type { Recorder } from "./recorder";
import { applicationId as stableApplicationId, applicationLabel, executableLabel, previousApplicationIds } from "./application-identity";
type SourceRecorder = Pick<Recorder, "capabilities" | "applicationCandidates" | "capturableApplications"> &
   Partial<Pick<Recorder, "identifyGames" | "screens" | "portalPicks">>;

export class CaptureSources {
   private sources: CaptureSource[] = [];
   private readonly processes = new Map<string, number>();
   get cached(): CaptureSource[] {
      return this.sources;
   }
   set cached(value: CaptureSource[]) {
      this.sources = value;
      for (const source of value)
         if (source.kind === "app" && source.processId) {
            this.processes.delete(source.id);
            this.processes.set(source.id, source.processId);
         }
      for (const id of this.processes.keys()) {
         if (this.processes.size <= 256) break;
         this.processes.delete(id);
      }
   }
   /** The last listing while it is fresh enough to act on. The Capture page lists every 2 seconds. */
   get recent(): CaptureSource[] {
      return Date.now() - this.loadedAt < 5000 ? this.sources : [];
   }
   processOf(id: string): number | undefined {
      return this.processes.get(id);
   }
   private previewSources = new Map<string, DesktopCapturerSource>();
   private previewPids = new Map<string, number>();
   private query: Promise<CaptureSource[]> | null = null;
   private thumbnailQuery: Promise<CaptureSource[]> | null = null;
   private loadedAt = 0;
   // Chromium enumerates sources on the main thread, so refreshing the Capture page stalls drags.
   private screenEnumeration: { signature: string; list: DesktopCapturerSource[] } | null = null;
   private windowEnumeration: { signature: string; list: DesktopCapturerSource[]; complete: boolean; at: number } | null = null;
   private thumbnailAt = new Map<string, number>();
   private readonly stableWindowIcons = new Map<string, string>();
   private readonly icons = new Map<string, Promise<string | undefined>>();
   private genericIcon: Promise<string | undefined> | undefined;
   private readonly entries: DesktopEntries;
   private readonly recorder: SourceRecorder;
   private readonly ownWindow: () => string;
   private readonly onChange: (sources: CaptureSource[]) => void;
   constructor(
      recorder: SourceRecorder,
      ownWindow: () => string,
      onChange: (sources: CaptureSource[]) => void = () => undefined,
      rasterizeIcon: RasterizeIcon = async () => undefined
   ) {
      this.entries = new DesktopEntries(rasterizeIcon);
      this.recorder = recorder;
      this.ownWindow = ownWindow;
      this.onChange = onChange;
   }
   async list(thumbnails = false): Promise<CaptureSource[]> {
      if (thumbnails) {
         await this.list();
         if (!this.thumbnailQuery)
            this.thumbnailQuery = this.loadThumbnails().finally(() => {
               this.thumbnailQuery = null;
            });
         return this.thumbnailQuery;
      }
      if (this.query) return this.query;
      if (Date.now() - this.loadedAt < 750) return this.cached;
      this.query = this.load()
         .then((result) => {
            this.loadedAt = Date.now();
            return result;
         })
         .finally(() => {
            this.query = null;
         });
      return this.query;
   }
   private async load(): Promise<CaptureSource[]> {
      if (process.platform === "linux") {
         const capabilities = await this.recorder.capabilities();
         if (capabilities.captureBackend) return (this.cached = await this.loadWayland(capabilities));
         // Electron's independent portal session would ask twice and cannot name the native selection.
         if (isWaylandSession()) return (this.cached = []);
      }
      const discovered = ["win32", "linux"].includes(process.platform)
         ? this.recorder.capturableApplications()
         : this.recorder.applicationCandidates().catch(() => []);
      const identified = discovered.then((items) => this.recorder.identifyGames?.(items).catch(() => items) ?? items);
      const monitors = process.platform === "win32" && this.recorder.screens ? this.recorder.screens().catch(() => []) : Promise.resolve([]);
      const [nativeWindows, listed] = await this.enumerate(identified);
      const previous = new Map(this.cached.map((source) => [source.id, source]));
      const windowsByHandle = new Map(nativeWindows.map((item) => [item.id.split(":")[1], item]));
      const displays = new Map(screen.getAllDisplays().map((display) => [String(display.id), display]));
      this.previewSources = new Map(listed.map((source) => [source.id, { ...source, thumbnail: nativeImage.createEmpty() }]));
      // Chromium leaves out minimized windows, and an exclusive fullscreen game minimizes whenever AcroClip is in front.
      // The recorder still captures them once they return, so offer them without a thumbnail or preview.
      const listedHandles = new Set(listed.map((source) => source.id.split(":")[1]));
      const list: DesktopCapturerSource[] =
         process.platform === "win32"
            ? [
                 ...listed,
                 ...nativeWindows
                    .filter((item) => item.id.startsWith("window:") && !listedHandles.has(item.id.split(":")[1]))
                    .map((item) => ({
                       id: item.id,
                       name: item.name,
                       display_id: "",
                       thumbnail: nativeImage.createEmpty(),
                       appIcon: nativeImage.createEmpty(),
                    })),
              ]
            : listed;
      this.previewPids = new Map(nativeWindows.map((source) => [source.id.split(":")[1]!, source.pid]));
      const sources: CaptureSource[] = list
         .filter(
            (s) =>
               s.id.split(":")[1] !== this.ownWindow() &&
               (!["win32", "linux"].includes(process.platform) || s.id.startsWith("screen:") || windowsByHandle.has(s.id.split(":")[1]))
         )
         .map((s) => {
            const display = displays.get(s.display_id);
            let bounds = display?.bounds;
            if (display && process.platform === "win32") bounds = screen.dipToScreenRect(null, display.bounds);
            else if (display && process.platform === "linux")
               bounds = {
                  ...display.nativeOrigin,
                  width: Math.round(display.size.width * display.scaleFactor),
                  height: Math.round(display.size.height * display.scaleFactor),
               };
            const candidate = windowsByHandle.get(s.id.split(":")[1]);
            const prior = previous.get(s.id);
            let applicationId: string | undefined;
            if (s.id.startsWith("window:")) {
               if (candidate?.executable) applicationId = stableApplicationId(candidate.executable, candidate.gameId);
               else if (candidate && prior?.processId === candidate.pid) applicationId = prior.applicationId;
               applicationId ??= createHash("sha256").update(`window:${s.id}:${randomUUID()}`).digest("hex");
            }
            let appIcon: string | undefined = applicationId ? this.stableWindowIcons.get(applicationId) : undefined;
            if (!appIcon && candidate && prior?.processId === candidate.pid && prior?.applicationId === applicationId) appIcon = prior.appIcon;
            try {
               if (applicationId && !appIcon && s.appIcon && !s.appIcon.isEmpty()) {
                  const value = s.appIcon.resize({ width: 32, height: 32 }).toDataURL();
                  if (value.length <= 45000) {
                     appIcon = value;
                     if (applicationId) this.stableWindowIcons.set(applicationId, value);
                     while (this.stableWindowIcons.size > 128) this.stableWindowIcons.delete(this.stableWindowIcons.keys().next().value!);
                  }
               }
            } catch {}
            const thumbnail =
               prior &&
               prior.processId === candidate?.pid &&
               prior.applicationId === applicationId &&
               prior.displayId === (s.display_id || undefined) &&
               Date.now() - (this.thumbnailAt.get(s.id) ?? 0) < 60_000
                  ? prior.thumbnail
                  : s.thumbnail.toDataURL();
            return {
               ...(applicationId ? { applicationId } : {}),
               ...(applicationId && candidate?.executable ? { previousApplicationIds: previousApplicationIds(candidate.executable, candidate.gameId) } : {}),
               ...(candidate?.executable ? { applicationName: candidate.gameName ?? executableLabel(candidate.executable) } : {}),
               ...(candidate?.gameName ? { gameName: candidate.gameName } : {}),
               ...(appIcon ? { appIcon } : {}),
               id: s.id,
               name: s.id.startsWith("screen:") && /^entire screen$/i.test(s.name.trim()) ? "Desktop" : s.name,
               kind: s.id.startsWith("screen:") ? "screen" : "app",
               thumbnail,
               ...(candidate ? { processId: candidate.pid } : {}),
               ...(bounds ? { bounds } : {}),
               ...(display
                  ? {
                       pixelSize: {
                          width: Math.round(display.size.width * display.scaleFactor),
                          height: Math.round(display.size.height * display.scaleFactor),
                       },
                    }
                  : candidate?.pixelSize
                    ? { pixelSize: candidate.pixelSize }
                    : {}),
               ...(s.display_id ? { displayId: s.display_id } : {}),
            };
         });
      this.cached = windowsScreenNames(sources, await monitors);
      for (const id of this.thumbnailAt.keys())
         if (!this.cached.some((source) => source.id === id) || Date.now() - this.thumbnailAt.get(id)! >= 60_000) this.thumbnailAt.delete(id);
      if (this.cached.some((source) => source.appIcon && source.appIcon !== previous.get(source.id)?.appIcon)) this.onChange(this.cached);
      if (process.platform === "win32" || process.platform === "darwin") this.hydrateIcons(nativeWindows);
      this.hydrateNames(nativeWindows);
      return this.cached;
   }
   private async loadWayland(capabilities: RecordingCapabilities): Promise<CaptureSource[]> {
      const [screens, listed] = await Promise.all([
         capabilities.captureBackend === "wayland-direct" ? (this.recorder.screens?.() ?? []) : [],
         capabilities.applicationBackend ? this.recorder.applicationCandidates() : [],
      ]);
      const candidates = (await this.recorder.identifyGames?.(listed).catch(() => listed)) ?? listed;
      const byId = new Map(candidates.map((candidate) => [candidate.id, candidate]));
      const sources = waylandSources(capabilities, candidates, screens, this.recorder.portalPicks?.()) ?? [];
      return Promise.all(
         sources.map(async (source) => {
            const candidate = byId.get(source.id);
            if (!candidate?.executable) return source;
            const applicationId = stableApplicationId(candidate.executable, candidate.gameId);
            const desktopId = candidate.desktopId ?? "";
            const [entry, icon] = await Promise.all([this.entries.find(desktopId), this.entries.icon(desktopId)]);
            if (icon) {
               this.stableWindowIcons.delete(applicationId);
               this.stableWindowIcons.set(applicationId, icon);
               while (this.stableWindowIcons.size > 128) this.stableWindowIcons.delete(this.stableWindowIcons.keys().next().value!);
            }
            return {
               ...source,
               applicationId,
               previousApplicationIds: previousApplicationIds(candidate.executable, candidate.gameId),
               applicationName: candidate.gameName ?? entry?.name ?? executableLabel(candidate.executable),
               ...(icon ? { appIcon: icon } : {}),
            };
         })
      );
   }
   // A pick or a lost source must not wait out the reuse window.
   invalidate(): void {
      this.loadedAt = 0;
   }
   private async enumerate(native: Promise<GameCandidate[]>): Promise<[GameCandidate[], DesktopCapturerSource[]]> {
      const options = { thumbnailSize: { width: 0, height: 0 }, fetchWindowIcons: true };
      // Only Windows and Linux list every capturable window natively, so elsewhere a change could go unseen.
      if (!["win32", "linux"].includes(process.platform)) return Promise.all([native, desktopCapturer.getSources({ ...options, types: ["screen", "window"] })]);
      const displays = JSON.stringify(screen.getAllDisplays().map((display) => [display.id, display.bounds, display.scaleFactor, display.rotation]));
      const screens =
         this.screenEnumeration?.signature === displays
            ? Promise.resolve(this.screenEnumeration.list)
            : desktopCapturer.getSources({ ...options, types: ["screen"] }).then((list) => {
                 this.screenEnumeration = { signature: displays, list };
                 return list;
              });
      screens.catch(() => undefined);
      const nativeWindows = await native;
      const windows = JSON.stringify(nativeWindows.map((item) => [item.id, item.pid, item.name]).sort());
      const cachedWindows = this.windowEnumeration;
      // A window the native list has but Chromium missed may still be appearing, so an incomplete list is retried after a while.
      const windowSources =
         cachedWindows?.signature === windows && (cachedWindows.complete || Date.now() - cachedWindows.at < 10_000)
            ? cachedWindows.list
            : await desktopCapturer.getSources({ ...options, types: ["window"] }).then((list) => {
                 const handles = new Set(list.map((source) => source.id.split(":")[1]));
                 const complete = nativeWindows.every((item) => handles.has(item.id.split(":")[1]));
                 this.windowEnumeration = { signature: windows, list, complete, at: Date.now() };
                 return list;
              });
      return [nativeWindows, [...(await screens), ...windowSources]];
   }
   private hydrateNames(candidates: GameCandidate[]): void {
      void Promise.all(
         candidates
            .filter((candidate) => candidate.executable)
            .map(
               async (candidate) =>
                  [stableApplicationId(candidate.executable, candidate.gameId), candidate.gameName ?? (await applicationLabel(candidate.executable))] as const
            )
      ).then((entries) => {
         const names = new Map(entries);
         let changed = false;
         this.cached = this.cached.map((source) => {
            const name = source.applicationId ? names.get(source.applicationId) : undefined;
            if (!name || name === source.applicationName) return source;
            changed = true;
            return { ...source, applicationName: name };
         });
         if (changed) this.onChange(this.cached);
      });
   }
   private async loadThumbnails(): Promise<CaptureSource[]> {
      if (isWaylandSession()) return this.cached;
      const snapshot = new Map(this.cached.map((source) => [source.id, source]));
      const frames = await desktopCapturer.getSources({ types: ["screen", "window"], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: false });
      const images = new Map(frames.map((source) => [source.id, source]));
      this.cached = this.cached.map((source) => {
         const before = snapshot.get(source.id);
         const image = images.get(source.id);
         if (
            !image ||
            !before ||
            before.processId !== source.processId ||
            before.applicationId !== source.applicationId ||
            (source.kind === "screen" && image.display_id !== source.displayId)
         )
            return source;
         this.thumbnailAt.set(source.id, Date.now());
         return { ...source, thumbnail: image.thumbnail.toDataURL() };
      });
      this.onChange(this.cached);
      return this.cached;
   }
   // Listing first means window icons exist even before Capture is opened.
   async applicationIcon(app: Pick<GameCandidate, "executable" | "gameId" | "pid">): Promise<string | undefined> {
      if (!app.executable) return undefined;
      await this.list().catch(() => undefined);
      const id = stableApplicationId(app.executable, app.gameId);
      const listed = this.stableWindowIcons.get(id) ?? this.cached.find((source) => source.applicationId === id && source.appIcon)?.appIcon;
      if (listed) return listed;
      return process.platform === "linux" ? undefined : this.executableIcon(app.executable);
   }
   executableIcon(path: string): Promise<string | undefined> {
      const executable = process.platform === "win32" ? path.toLowerCase() : path;
      let icon = this.icons.get(executable);
      if (icon) return icon;
      icon = app
         .getFileIcon(process.platform === "darwin" ? path.replace(/(\.app)\/Contents\/.*/, "$1") : path, {
            size: "normal",
         })
         .then(async (image) => {
            if (image.isEmpty()) return undefined;
            const value = image.resize({ width: 32, height: 32 }).toDataURL();
            if (process.platform === "win32") {
               this.genericIcon ??= app
                  .getFileIcon(join(tmpdir(), `.acroclip-generic-${randomUUID()}.exe`), { size: "normal" })
                  .then((generic) => (generic.isEmpty() ? undefined : generic.resize({ width: 32, height: 32 }).toDataURL()))
                  .catch(() => undefined);
               if (value === (await this.genericIcon)) return undefined;
            }
            return value.length <= 45000 ? value : undefined;
         })
         .catch(() => undefined);
      this.icons.set(executable, icon);
      void icon.then((value) => {
         if (!value) {
            const timer = setTimeout(() => this.icons.delete(executable), 30_000);
            timer.unref();
         }
      });
      while (this.icons.size > 128) this.icons.delete(this.icons.keys().next().value!);
      return icon;
   }
   private hydrateIcons(candidates: GameCandidate[]): void {
      const missingIcons = new Map(this.cached.filter((source) => source.kind === "app").map((source) => [source.id.split(":")[1], source.processId]));
      const pending = candidates.filter((candidate) => candidate.executable && missingIcons.get(candidate.id.split(":")[1]) === candidate.pid);
      void Promise.all(
         pending.map(async (candidate) => {
            return [stableApplicationId(candidate.executable, candidate.gameId), await this.executableIcon(candidate.executable)] as const;
         })
      ).then(async (entries) => {
         const icons = new Map(entries);
         let changed = false;
         this.cached = this.cached.map((source) => {
            const appIcon = source.applicationId ? icons.get(source.applicationId) : undefined;
            if (!appIcon || source.appIcon === appIcon) return source;
            this.stableWindowIcons.set(source.applicationId!, appIcon);
            while (this.stableWindowIcons.size > 128) this.stableWindowIcons.delete(this.stableWindowIcons.keys().next().value!);
            changed = true;
            return { ...source, appIcon };
         });
         if (changed) this.onChange(this.cached);
      });
   }
   async preview(id: string): Promise<DesktopCapturerSource[]> {
      const cached = this.previewSources.get(id);
      if (process.platform === "win32" && cached) {
         if (id.startsWith("window:")) {
            const handle = id.split(":")[1]!;
            const candidate = (await this.recorder.capturableApplications()).find((item) => item.id.split(":")[1] === handle);
            if (!candidate || candidate.pid !== this.previewPids.get(handle)) return [];
         } else if (!screen.getAllDisplays().some((display) => String(display.id) === cached.display_id)) return [];
         return [cached];
      }
      return desktopCapturer.getSources({ types: [id.startsWith("screen:") ? "screen" : "window"], thumbnailSize: { width: 0, height: 0 } });
   }
}
