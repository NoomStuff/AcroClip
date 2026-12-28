import { z } from "zod";
import type { nativeAudioPreferences } from "../shared/audio-model";
import type { AudioFilter } from "../shared/audio-filters";
import type { AdditionalAudioSource, GameCandidate } from "../shared/types";

const finite = z.number().refine(Number.isFinite);
const level = finite.transform((value) => Math.max(0, Math.min(1, value)));
const text = z.string().max(4096);
type Present<T> = { [K in keyof T]: Exclude<T[K], undefined> };
// Zod leaves absent optional keys out, which exact optional types need spelled out.
const present = <T extends object>(value: T): Present<T> => value as Present<T>;
// One unreadable item must not hide the rest of a listing.
const listOf = <T extends z.ZodType>(item: T) =>
   z.array(z.unknown()).transform((items) =>
      items.flatMap((value) => {
         const parsed = item.safeParse(value);
         return parsed.success ? [parsed.data] : [];
      })
   );

const pixelSize = z.object({ width: finite, height: finite });
const candidateSchema = z
   .object({
      id: z.string().min(1),
      name: z.string(),
      executable: z.string(),
      pid: z.number().int().refine(Number.isSafeInteger),
      foreground: z.boolean(),
      fullscreen: z.boolean(),
      pixelSize: pixelSize.optional(),
      monitor: z.object({ left: finite, top: finite, right: finite, bottom: finite }).nullable().optional(),
      arguments: z.string().optional(),
      runtime: z.literal("wine").optional(),
      runtimeExecutable: z.string().optional(),
      desktopId: z.string().optional(),
   })
   .transform((candidate): GameCandidate => present(candidate));
const screenSchema = z.object({
   id: z.string().min(1),
   name: z.string().catch(""),
   x: finite.catch(0),
   y: finite.catch(0),
   width: finite.catch(0),
   height: finite.catch(0),
});
const deviceSchema = z.object({ id: z.string(), name: z.string() });
const windowSchema = z.object({ name: z.string(), value: z.string() });
const issues = z.record(z.string(), z.string());

const recorderEventSchema = z.discriminatedUnion("event", [
   z.object({ event: z.literal("response"), id: z.string() }),
   z.object({
      event: z.literal("error"),
      id: z.string().optional(),
      action: z.string().optional(),
      requestId: z.string().optional(),
      earlier: z.boolean().optional(),
      message: text,
   }),
   z.object({
      event: z.literal("ready"),
      audioMonitor: z.boolean(),
      audioListen: z.boolean(),
      version: z.string(),
      encoders: listOf(z.string().max(200)),
      captureBackend: z.enum(["wayland-direct", "wayland-portal"]).optional(),
      applicationBackend: z.enum(["wayland", "xwayland"]).optional(),
      sourceKinds: listOf(z.enum(["screen", "app", "auto"])).optional(),
      portalPicker: z.boolean().optional(),
      portalWindows: z.boolean().optional(),
      preview: z.boolean().optional(),
      nvidiaAudio: z.boolean().optional(),
   }),
   z.object({ event: z.literal("screens"), screens: listOf(screenSchema) }),
   z.object({ event: z.literal("candidates"), windows: listOf(candidateSchema) }),
   z.object({ event: z.literal("windows"), windows: listOf(windowSchema) }),
   z.object({ event: z.literal("audio-devices"), devices: listOf(deviceSchema) }),
   z.object({
      event: z.literal("portal-choice"),
      window: z.boolean(),
      chosen: z.boolean(),
      width: finite.optional(),
      height: finite.optional(),
      portalRestoreToken: z.string().optional(),
   }),
   z.object({
      event: z.literal("audio-levels"),
      capture: level.optional(),
      microphone: level.optional(),
      additional: z.record(z.string().max(200), level).optional(),
   }),
   z.object({
      event: z.literal("filter-levels"),
      filter: z.string().max(220),
      peak: z.number().min(-60).max(0),
      rms: z.number().min(-60).max(0),
      window: z.number().nonnegative(),
   }),
   z.object({ event: z.literal("recording"), encoder: z.string() }),
   z.object({ event: z.literal("stopped") }),
   z.object({ event: z.literal("fatal"), message: text }),
   z.object({ event: z.literal("saving"), requestId: z.string() }),
   z.object({
      event: z.literal("saved"),
      requestId: z.string(),
      path: z.string().min(1),
      previousFootage: z.boolean(),
      secondsSinceCapture: finite,
      source: z.string(),
      sourceId: z.string(),
      /** The part from before the window changed size. The clip that was asked for follows as its own file. */
      earlier: z.boolean(),
      overlapSeconds: finite,
      gapSeconds: finite,
   }),
   z.object({ event: z.literal("audio-monitor"), monitorMessage: text, listeningMessage: text, audioIssues: issues }),
   z.object({
      event: z.literal("status"),
      fullscreen: z.boolean(),
      active: z.boolean(),
      waiting: z.boolean(),
      source: z.string(),
      message: text,
      audioWarning: text,
      historyWarning: text,
      bufferedSource: z.string(),
      bufferedSourceId: z.string(),
      bufferedSourceKind: z.enum(["screen", "app"]),
      monitorMessage: text,
      listeningMessage: text,
      audioIssues: issues,
      sourceId: z.string(),
      sourceKind: z.enum(["screen", "app", "waiting"]),
      captureMethod: z.enum(["compatibility", "game", "window"]),
      availableSeconds: finite,
      pendingSaves: finite,
      desktopCovered: z.boolean().optional(),
      portalRestoreToken: z.string().optional(),
      portalWindow: z.boolean().optional(),
      portalPicking: z.boolean().optional(),
   }),
]);
export type RecorderEvent = z.output<typeof recorderEventSchema>;
export type RecorderEventName = RecorderEvent["event"];
export type RecorderEventOf<Name extends RecorderEventName> = Extract<RecorderEvent, { event: Name }>;

// Diagnostic and test-only events the app reads from logs, never from code.
const loggedEvents = new Set(["capture-method", "encoder-failure", "lifecycle", "desktop-audio", "audio-timing", "audio-health"]);
const knownEvents = new Set<string>(recorderEventSchema.options.map((option) => option.shape.event.value));

type ParsedLine = { kind: "event"; event: RecorderEvent } | { kind: "ignored" } | { kind: "invalid"; problem: string } | { kind: "output" };

export function parseRecorderLine(line: string): ParsedLine {
   let value: unknown;
   try {
      value = JSON.parse(line);
   } catch {
      return { kind: "output" };
   }
   if (!value || typeof value !== "object" || !("event" in value) || typeof value.event !== "string") return { kind: "output" };
   if (loggedEvents.has(value.event)) return { kind: "ignored" };
   if (!knownEvents.has(value.event)) return { kind: "invalid", problem: `unknown recorder event "${value.event}"` };
   const parsed = recorderEventSchema.safeParse(value);
   if (!parsed.success)
      return { kind: "invalid", problem: `recorder event "${value.event}" doesn't match the app: ${z.prettifyError(parsed.error).replaceAll("\n", " ")}` };
   return { kind: "event", event: parsed.data };
}

interface AudioSettings {
   source: string;
   volume: number;
   muted: boolean;
   filters: AudioFilter[];
}
export type NativeAudioSource = AdditionalAudioSource & { pid?: number };
type NativePreferences = ReturnType<typeof nativeAudioPreferences>;
export type MonitorSource =
   | NativeAudioSource
   | {
        id: `monitor-${"capture" | "microphone"}`;
        name: string;
        kind: "input" | "output" | "application";
        deviceId?: string;
        sourceId?: string;
        pid?: number;
        volume: number;
        muted: boolean;
        filters?: AudioFilter[];
     };
interface ScreenBounds {
   x: number;
   y: number;
   width: number;
   height: number;
}
export type SourceConfiguration = Omit<NativePreferences, "audioSources"> & {
   audioSources: NativeAudioSource[];
   resolvedKind?: "app" | "screen" | "waiting";
   sourceId: string;
   sourceName: string;
   pid?: number;
   pixelSize?: { width: number; height: number } | undefined;
   preferGameCapture?: boolean;
   bounds?: ScreenBounds | undefined;
   displayId?: string | undefined;
   screenIndex?: number;
   window?: string;
   portalChoose?: boolean;
};
export type RecorderCommand =
   | ({ action: "start"; replayMemoryMB: number; applicationPid: number } & SourceConfiguration)
   | ({ action: "source" } & SourceConfiguration)
   | { action: "stop" }
   | { action: "exit" }
   | { action: "status" }
   | { action: "windows" }
   | { action: "candidates" }
   | { action: "screens" }
   | { action: "audio-devices"; kind: "input" | "output" }
   | { action: "meters"; shown: boolean }
   | { action: "filter-meters"; filters: string[] }
   | { action: "preview"; shown: boolean; target?: { sourceKind: "screen" | "app"; sourceId: string; pid?: number } }
   | { action: "portal-choose"; window: boolean; restoreToken?: string; silent?: boolean }
   | { action: "portal-release" }
   | ({ action: "audio" } & AudioSettings)
   | { action: "attach-audio"; settings: NativeAudioSource }
   | { action: "listen-audio"; source: string; deviceId?: string }
   | { action: "monitor-audio"; enabled: false }
   | { action: "monitor-audio"; enabled: true; audioSources: MonitorSource[]; applicationPid: number }
   | { action: "save"; path: string; requestId: string; requestedAt: number; requestAgeMs: number; tag: string; seconds?: number };
