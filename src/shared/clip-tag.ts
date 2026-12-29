import { z } from "zod";
import { saveTriggers } from "./stats";

const clipTagSchema = z.object({
   version: z.literal(1),
   savedAt: z.number().int().nonnegative().optional(),
   source: z.string().max(256).optional(),
   application: z.object({ id: z.string().min(1).max(512), name: z.string().max(256).optional() }).optional(),
   /** The capture choice: a screen, an app, or auto picking the game. */
   mode: z.enum(["screen", "app", "auto"]).optional(),
   /** The monitor the footage showed, such as "Screen 2". */
   screen: z.string().max(256).optional(),
   /** What asked for the save, such as the shortcut or the tray. */
   trigger: z.enum(saveTriggers).optional(),
   /** The recording session it was saved in, named by when that started. */
   session: z.number().int().nonnegative().optional(),
});
export type ClipTag = z.infer<typeof clipTagSchema>;

export function parseClipTag(value: string | undefined): ClipTag | undefined {
   if (!value || value.length > 4096) return undefined;
   try {
      const parsed = clipTagSchema.safeParse(JSON.parse(value));
      return parsed.success ? parsed.data : undefined;
   } catch {
      return undefined;
   }
}
