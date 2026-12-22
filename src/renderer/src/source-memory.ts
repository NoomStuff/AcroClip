import { useCallback, useEffect, useRef } from "react";
import { captureSourceFor } from "../../shared/capture-policy";
import type { CaptureSource, Preferences, SourceKind } from "../../shared/types";
import { readStored, writeStored } from "./stored-state";

type SourceChoice = Pick<Preferences, "sourceId" | "sourceApplicationId" | "sourceScreen">;
export type SourceMemory = Partial<Record<SourceKind, SourceChoice>>;

const memoryKey = "acroclip.capture.last-sources";

export function parseSourceMemory(raw: string | null): SourceMemory {
   const stored: unknown = raw === null ? null : JSON.parse(raw);
   const memory: SourceMemory = {};
   if (!stored || typeof stored !== "object") return memory;
   for (const kind of ["screen", "app", "auto"] as const) {
      const choice = (stored as Record<string, Partial<SourceChoice> | null | undefined>)[kind];
      if (typeof choice?.sourceId !== "string") continue;
      const text = (value: unknown) => (typeof value === "string" ? value : "");
      memory[kind] = { sourceId: choice.sourceId, sourceApplicationId: text(choice.sourceApplicationId), sourceScreen: text(choice.sourceScreen) };
   }
   return memory;
}

/** The source last used with this type while it's still there, otherwise the first one. */
export function lastSource(memory: SourceMemory, kind: SourceKind, sources: CaptureSource[]): CaptureSource | undefined {
   const sourceKind = kind === "auto" ? "screen" : kind;
   const saved = memory[kind] ?? memory[sourceKind];
   return (saved && captureSourceFor(sources, { ...saved, sourceKind })) ?? sources.find((source) => source.kind === sourceKind);
}

export function useLastSources({ sourceKind, sourceId, sourceApplicationId, sourceScreen }: SourceChoice & { sourceKind: SourceKind }) {
   const memory = useRef<SourceMemory | null>(null);
   useEffect(() => {
      memory.current ??= readStored(memoryKey, parseSourceMemory);
      if (!sourceId) return;
      memory.current[sourceKind] = { sourceId, sourceApplicationId, sourceScreen };
      writeStored(memoryKey, JSON.stringify(memory.current));
   }, [sourceKind, sourceId, sourceApplicationId, sourceScreen]);
   return useCallback((kind: SourceKind, sources: CaptureSource[]) => lastSource(memory.current ?? {}, kind, sources), []);
}
