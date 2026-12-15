import { useCallback, useLayoutEffect, useRef } from "react";
import type { Preferences, RecorderState } from "../../shared/types";
import { savePreferencesConfirmed } from "./capture-restart";
import type { Run } from "./desktop";
import type { Ask } from "./Dialog";

type PreferencePatch = Partial<Preferences> | ((current: Preferences) => Partial<Preferences>);

/**
 * Saves Capture's preference changes one write at a time. Changes made while a write is out are merged onto its result,
 * so quick clicks build on each other instead of overwriting.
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
               }
            })();
         }
         return writes.current;
      },
      [run, saveValue]
   );
   return { save, saveValue };
}
