import { z } from "zod";
import { saveTriggers, statsActions, statsVersion, watchedBuckets } from "./stats";

const id = z.string().min(1).max(200);
const seconds = z
   .number()
   .min(0)
   .max(7 * 86_400);
const time = z.number().int().min(0);
const label = z.string().max(256);

export const viewEventSchema = z.object({
   type: z.literal("view"),
   clipId: id,
   seconds,
   duration: seconds,
   watched: z.array(z.number().int().min(0).max(255)).length(watchedBuckets),
   completed: z.boolean(),
});

// Fields and choices a newer AcroClip added are left out instead of refusing the event, so going back a version keeps the history.
export const statsEventSchema = z.discriminatedUnion("type", [
   viewEventSchema,
   z.object({
      type: z.literal("save"),
      clipId: id,
      latencyMs: z.number().int().min(0).max(3_600_000).optional(),
      seconds,
      outcome: z.enum(["saved", "extended"]),
      into: id.optional(),
      // How much of an extension the clip before it didn't have yet. The rest of `seconds` overlaps.
      added: seconds.optional(),
      application: label.optional(),
      source: label.optional(),
      // The monitor the footage showed, such as "Screen 2": the captured screen, or the one the captured window was on.
      screen: label.optional(),
      // The capture choice behind the footage, where auto picks the game itself.
      mode: z.enum(["screen", "app", "auto"]).optional().catch(undefined),
      // This clip's place among the saves of its capture session, from 1.
      sessionClip: z.number().int().min(1).max(100_000).optional(),
      trigger: z.enum(saveTriggers).optional().catch(undefined),
      bufferSeconds: seconds.optional(),
   }),
   z.object({
      type: z.literal("capture"),
      startedAt: time,
      seconds,
      sourceKind: z.enum(["screen", "app"]).optional().catch(undefined),
      application: label.optional(),
      source: label.optional(),
      screen: label.optional(),
      mode: z.enum(["screen", "app", "auto"]).optional().catch(undefined),
      ended: z.enum(["stopped", "error", "exit", "collection"]).optional().catch(undefined),
      // How long each app was on screen, since a session can go through several. The fields above only describe the last one.
      played: z
         .array(z.object({ application: label.optional(), source: label.optional(), screen: label.optional(), seconds }))
         .max(200)
         .optional(),
   }),
   z.object({
      type: z.literal("shareable"),
      clipId: id,
      targetMB: z.number().positive(),
      bytes: z.number().int().min(0),
      sourceBytes: z.number().int().min(0),
      encodeSeconds: seconds,
      automatic: z.boolean(),
   }),
   z.object({
      type: z.literal("copy"),
      clipId: id,
      file: z.enum(["clip", "shareable"]),
      method: z.enum(["clipboard", "drag"]),
   }),
   z.object({
      type: z.literal("delete"),
      clipId: id,
      scope: z.enum(["clip", "shareable", "shareables"]),
      clipCreatedAt: time,
      duration: seconds,
      watched: z.boolean(),
      application: label.optional(),
   }),
   z.object({
      type: z.literal("launch"),
      version: z.string().max(100),
      previousVersion: z.string().max(100).optional(),
      unclean: z.boolean(),
      command: z.boolean(),
   }),
   z.object({
      type: z.literal("window"),
      seconds,
   }),
   z.object({
      type: z.literal("action"),
      action: z.enum(statsActions),
      clipId: id.optional(),
   }),
   z.object({
      type: z.literal("settings"),
      keys: z.array(z.string().max(64)).min(1).max(80),
   }),
]);

export type ViewEvent = z.infer<typeof viewEventSchema>;
export type StatsEventInput = z.infer<typeof statsEventSchema>;
export type CaptureShare = NonNullable<Extract<StatsEventInput, { type: "capture" }>["played"]>[number];
export type StatsEvent = StatsEventInput & { v: typeof statsVersion; at: number };

export function parseStatsLog(text: string): StatsEvent[] {
   const events: StatsEvent[] = [];
   for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
         const value: unknown = JSON.parse(line);
         if (!value || typeof value !== "object" || !("v" in value) || value.v !== statsVersion || !("at" in value) || typeof value.at !== "number") continue;
         const { at, ...rest } = value as Record<string, unknown> & { at: number };
         delete rest["v"];
         const parsed = statsEventSchema.safeParse(rest);
         if (parsed.success) events.push({ ...parsed.data, v: statsVersion, at });
      } catch {
         // A torn final line from an interrupted write.
      }
   }
   return events;
}
