import { z } from "zod";
import type { AudioFilter } from "../../shared/audio-filters";
import { audioFilterChainSchema } from "../../shared/validation";
import type { CaptureSource, Preferences, RecordingCapabilities } from "../../shared/types";
import { monitoringPreferences } from "../../shared/audio-model";
import { captureSourceFor } from "../../shared/capture-policy";
import { normalizeApplicationLabel } from "../../shared/application-label";
import { applicationLabel } from "../application-identity";
import type { CaptureSession } from "../capture-session";
import type { CaptureSources } from "../capture-sources";
import type { LogLevel } from "../diagnostics";
import { errorMessage } from "../error-message";
import type { GlobalShortcuts } from "../global-shortcuts";
import type { LivePreview } from "../live-preview";
import type { MainWindow } from "../main-window";
import type { Recorder } from "../recorder";
import type { SaveFlow } from "../save-flow";
import type { IpcRouter } from "./router";

interface CaptureIpcOptions {
   session: CaptureSession;
   saves: Pick<SaveFlow, "save">;
   recorder: Recorder;
   sources: CaptureSources;
   preview: LivePreview;
   shortcuts: Pick<GlobalShortcuts, "suspend">;
   window: MainWindow;
   preferences: () => Preferences;
   rememberCaptureSource: (sources: CaptureSource[]) => void;
   capabilities: () => Promise<RecordingCapabilities>;
   /** Off while a test shares someone's desktop, so its windows aren't pictured. */
   thumbnails: boolean;
   log: (message: string, level?: LogLevel) => void;
}

const portalKind = z.enum(["screen", "app"]);

export function registerCaptureIpc(router: IpcRouter, options: CaptureIpcOptions): void {
   const { session, recorder, sources, preview, window, preferences, log } = options;
   router.handle("captureShortcut", (enabled) => options.shortcuts.suspend(z.boolean().parse(enabled) && window.shown));
   router.handle("recordingCapabilities", () => options.capabilities());
   router.handle("sources", async (value) => {
      const thumbnails = z.object({ thumbnails: z.boolean().optional() }).strict().optional().parse(value)?.thumbnails === true;
      const listed = await sources.list(thumbnails && options.thumbnails);
      if (!session.active) options.rememberCaptureSource(listed);
      return listed;
   });
   router.handle("games", async () => {
      const candidates = await recorder.games(preferences().customGames);
      return Promise.all(
         candidates.map(async (candidate) => {
            const appIcon = await sources.applicationIcon(candidate);
            return {
               ...candidate,
               ...(appIcon ? { appIcon } : {}),
               applicationName:
                  candidate.gameName ?? (candidate.executable ? await applicationLabel(candidate.executable) : normalizeApplicationLabel(candidate.name)),
            };
         })
      );
   });
   router.handle("gameCatalog", () => recorder.gameCatalog());
   router.handle("gameIcons", async (value) => {
      const executables = z.array(z.string().max(1000)).max(500).parse(value);
      const icons = await Promise.all(executables.map((executable) => sources.applicationIcon({ executable, pid: 0 }).catch(() => undefined)));
      return Object.fromEntries(executables.flatMap((executable, index) => (icons[index] ? [[executable, icons[index]]] : [])));
   });
   router.handle("previewSource", (id, token) => preview.select(z.string().max(200).nullable().parse(id), z.string().max(100).optional().parse(token)));
   router.handle("listenAudio", async (source) => {
      const id = z.string().max(200).nullable().parse(source);
      const current = preferences();
      if (id && (!window.shown || !current.setupComplete)) throw new Error("Open Capture to listen.");
      if (id && !session.capturing && recorder.status.state !== "starting") await recorder.monitorAudio(current);
      return recorder.listenAudio(id);
   });
   router.handle("monitorAudio", (enabled) => {
      const current = preferences();
      return recorder.monitorAudio(
         z.boolean().parse(enabled) && current.setupComplete && window.shown
            ? monitoringPreferences(current, current.sourceKind === "auto" || !!captureSourceFor(sources.cached, current))
            : null
      );
   });
   router.handle("audioDevices", (kind) => recorder.audioDevices(z.enum(["input", "output"]).default("input").parse(kind)));
   router.handle("startRecording", () => session.start());
   router.handle("stopRecording", () => session.stop());
   router.handle("saveClip", (seconds) => options.saves.save("app", z.number().int().min(5).max(1800).optional().parse(seconds)));
   router.handle("choosePortal", async (value, reuse) => {
      const kind = portalKind.parse(value);
      const chosen = await recorder.choosePortal(kind, preferences(), await sources.list(), z.boolean().default(false).parse(reuse));
      sources.invalidate();
      return chosen;
   });
   router.handle("restorePortal", () =>
      recorder.restorePortal().catch((error: unknown) => {
         log(`portal: couldn't share the last pick again: ${errorMessage(error)}`, "warn");
         return false;
      })
   );
   router.handle("forgetPortal", async (value) => {
      await recorder.forgetPortal(portalKind.parse(value));
      sources.invalidate();
   });
   router.on("showMeters", (_event, shown) => preview.showMeters(shown === true));
   router.on("watchFilterLevels", (_event, filters) => {
      const parsed = z.array(z.string().min(1).max(220)).max(80).safeParse(filters);
      recorder.setFilterMeters(parsed.success ? parsed.data : []);
   });
   // Drags send far more changes than the recorder needs, so only the newest one per source waits behind the one running.
   const previews = new Map<string, { volume?: number | undefined; muted?: boolean | undefined; filters?: AudioFilter[] | undefined } | null>();
   let previewing = false;
   const runPreviews = async () => {
      if (previewing) return;
      previewing = true;
      for (const [id, preview] of previews) {
         previews.delete(id);
         const source = preferences().audioSources.find((item) => item.id === id && item.enabled);
         if (source)
            await recorder
               .setAudio({
                  source: source.id,
                  volume: preview?.volume ?? source.volume,
                  muted: preview?.muted ?? source.muted,
                  filters: preview?.filters ?? source.filters,
               })
               .catch((error: unknown) => log(`audio: couldn't preview a change: ${errorMessage(error)}`, "warn"));
      }
      previewing = false;
   };
   const audioPreview = z
      .object({
         sourceId: z.string().min(1).max(200),
         preview: z
            .object({ volume: z.number().min(0).max(1).optional(), muted: z.boolean().optional(), filters: audioFilterChainSchema.optional() })
            .strict()
            .nullable(),
      })
      .strict();
   router.on("previewAudio", (_event, sourceId, preview) => {
      const parsed = audioPreview.safeParse({ sourceId, preview });
      if (!parsed.success) return;
      previews.set(parsed.data.sourceId, parsed.data.preview);
      void runPreviews();
   });
   router.onPreviewFrameDone(() => preview.frameDone());
}
