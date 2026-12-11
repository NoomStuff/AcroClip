export const statsVersion = 1;
export const watchedBuckets = 32;

export const saveTriggers = ["shortcut", "tray", "app", "command"] as const;
export type SaveTrigger = (typeof saveTriggers)[number];
export const statsActions = [
   "rename",
   "tag",
   "untag",
   "move",
   "reveal",
   // Opening in AttaCut, before files opened in the system's default app instead. Older months still hold it.
   "attacut",
   "open",
   "trim",
   "folder-create",
   "folder-rename",
   "folder-move",
   "folder-delete",
   "tag-create",
   "tag-delete",
] as const;
export type StatsAction = (typeof statsActions)[number];

export function statsFileName(at: number): string {
   const date = new Date(at);
   return `events-${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}.jsonl`;
}
