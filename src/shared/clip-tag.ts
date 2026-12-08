import { z } from "zod";

export const clipTagSchema = z.object({
   version: z.literal(1),
   savedAt: z.number().int().nonnegative().optional(),
   source: z.string().max(256).optional(),
   application: z.object({ id: z.string().min(1).max(512), name: z.string().max(256).optional() }).optional(),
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
