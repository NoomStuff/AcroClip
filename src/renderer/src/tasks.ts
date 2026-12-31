import { useSyncExternalStore } from "react";
import type { ChipResult, JobChipItem } from "./job-chips";

/** How long a finished task shows its outcome before it leaves. */
export const taskHoldMs = 1800;

let tasks: readonly JobChipItem[] = [];
const listeners = new Set<() => void>();
const leaving = new Map<string, ReturnType<typeof setTimeout>>();

const publish = (next: readonly JobChipItem[]) => {
   tasks = next;
   for (const listener of listeners) listener();
};
const put = (task: JobChipItem) => {
   clearTimeout(leaving.get(task.key));
   leaving.delete(task.key);
   publish(tasks.some((item) => item.key === task.key) ? tasks.map((item) => (item.key === task.key ? task : item)) : [...tasks, task]);
};

export function clearTask(key: string): void {
   clearTimeout(leaving.get(key));
   leaving.delete(key);
   if (tasks.some((task) => task.key === key)) publish(tasks.filter((task) => task.key !== key));
}

/** Shows a window-side task in the status bar, next to the main process's jobs. */
export function startTask(key: string, label: string, outcome: string): void {
   const task = { key, label, outcome };
   if (!tasks.some((item) => item.key === key && item.state === "active" && item.label === label)) put({ ...task, state: "active" });
}

export function finishTask(key: string, label: string, outcome: string): void {
   put({ key, label, outcome, state: "done" });
   leaving.set(
      key,
      setTimeout(() => clearTask(key), taskHoldMs)
   );
}

let stamp = 0;

/** Says in the status bar that something worked. A later result with the same key takes its place. */
export function showResult({ key, label, detail, holdMs, ...result }: Omit<ChipResult, "stamp"> & { key: string; label: string; detail?: string }): void {
   put({ key, label, state: "done", ...(detail ? { detail } : {}), result: { ...result, holdMs, stamp: ++stamp } });
   leaving.set(
      key,
      setTimeout(() => clearTask(key), holdMs)
   );
}

export async function runTask<T>(key: string, label: string, outcome: string, action: () => Promise<T>): Promise<T> {
   startTask(key, label, outcome);
   try {
      const result = await action();
      finishTask(key, label, outcome);
      return result;
   } catch (error) {
      clearTask(key);
      throw error;
   }
}

export function useTasks(): readonly JobChipItem[] {
   return useSyncExternalStore(
      (listener) => {
         listeners.add(listener);
         return () => listeners.delete(listener);
      },
      () => tasks,
      () => tasks
   );
}
