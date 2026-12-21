import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Preferences, RecorderState } from "../../shared/types";
import { savePreferencesConfirmed } from "./capture-restart";
import type { Run } from "./desktop";
import type { Ask } from "./Dialog";

type SourceChoice = Partial<Pick<Preferences, "sourceKind" | "sourceId" | "desktopFallback">>;
const sourceChoice = ({ sourceKind, sourceId, desktopFallback }: Preferences): SourceChoice => ({ sourceKind, sourceId, desktopFallback });

type PreferencePatch = Partial<Preferences> | ((current: Preferences) => Partial<Preferences>);

/**
 * Saves Capture's preference changes one write at a time. Changes made while a write is out are merged onto its result,
 * so quick clicks build on each other instead of overwriting. `shown` has the source just picked, which takes the recorder a moment to switch to.
 */
export function usePreferenceWriter(preferences: Preferences, recorder: RecorderState["state"], run: Run, ask: Ask) {
   const latest = useRef(preferences);
   const recorderState = useRef(recorder);
   useLayoutEffect(() => {
      latest.current = preferences;
   }, [preferences]);
   useLayoutEffect(() => {
      recorderState.current = recorder;
   }, [recorder]);
   const [choice, setChoice] = useState<SourceChoice | null>(null);
   const picked = useRef<SourceChoice | null>(null);
   const shown = useMemo(() => {
      if (!choice) return preferences;
      // These describe the saved source and would match it again instead of the one just picked.
      const unmatched = choice.sourceId === preferences.sourceId ? {} : { sourceApplicationId: "", sourceApplicationName: "", sourceScreen: "" };
      return { ...preferences, ...choice, ...unmatched };
   }, [preferences, choice]);
   const writes = useRef(Promise.resolve());
   const pending = useRef<PreferencePatch[]>([]);
   const writing = useRef(false);
   const saveValue = useCallback(
      async (value: Preferences) => {
         const next = await savePreferencesConfirmed(latest.current, value, recorderState.current, ask);
         if (next) latest.current = next.preferences;
         return next;
      },
      [ask]
   );
   const save = useCallback(
      (patch: PreferencePatch) => {
         pending.current.push(patch);
         const before = { ...latest.current, ...picked.current };
         const after = sourceChoice({ ...before, ...(typeof patch === "function" ? patch(before) : patch) });
         if (JSON.stringify(after) !== JSON.stringify(sourceChoice(before))) {
            picked.current = after;
            setChoice(after);
         }
         if (!writing.current) {
            writing.current = true;
            writes.current = (async () => {
               try {
                  while (pending.current.length) {
                     const patches = pending.current.splice(0);
                     await run(
                        async () => {
                           let value = latest.current;
                           for (const patch of patches) value = { ...value, ...(typeof patch === "function" ? patch(value) : patch) };
                           await saveValue(value);
                        },
                        { key: "capture-source" }
                     );
                  }
               } finally {
                  writing.current = false;
                  picked.current = null;
                  setChoice(null);
               }
            })();
         }
         return writes.current;
      },
      [run, saveValue]
   );
   return { shown, save, saveValue };
}
