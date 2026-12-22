import type { AppEvent, AppState, Clip, ClipChanges, RecorderState } from "../shared/types";
import { sameValue } from "./same-value";

// Compare jobs, categories and recorder status by value; their owners do not replace them whole.
const immutableFields = new Set<keyof AppState>(["folders", "applicationIcons", "preferences"]);

// Unchanged clips are left out, so they keep their renderer objects for memoized cards.
export class StateChanges {
   private previous = new Map<keyof AppState, { value: unknown; json: string | undefined }>();
   private sent: readonly Clip[] = [];
   private sentById = new Map<string, Clip>();

   reset(): void {
      this.previous.clear();
      this.sent = [];
      this.sentById.clear();
   }

   event(state: AppState): Extract<AppEvent, { type: "state" | "state-patch" }> | undefined {
      const first = this.previous.size === 0;
      const patch: Partial<AppState> = {};
      const keys = new Set([...this.previous.keys(), ...(Object.keys(state) as Array<keyof AppState>)]);
      keys.delete("clips");
      for (const key of keys) {
         const value = state[key];
         const prior = this.previous.get(key);
         if (prior && immutableFields.has(key) && prior.value === value) continue;
         const json = JSON.stringify(value);
         if (!prior || json !== prior.json) Object.assign(patch, { [key]: value });
         this.previous.set(key, { value, json });
      }
      const clips = this.clipChanges(state.clips);
      if (first) return { type: "state", state };
      if (Object.keys(patch).length || clips) return { type: "state-patch", patch, ...(clips ? { clips } : {}) };
      return undefined;
   }

   // The recorder reports every second, so it has its own event and the full state goes out only when it changed.
   recorder(recorder: RecorderState): Extract<AppEvent, { type: "recorder" }> | undefined {
      const prior = this.previous.get("recorder");
      // Before the first snapshot there is nothing to compare with. The renderer replays these onto it.
      if (!prior) return { type: "recorder", recorder };
      const json = JSON.stringify(recorder);
      if (json === prior.json) return undefined;
      this.previous.set("recorder", { value: recorder, json });
      return { type: "recorder", recorder };
   }

   private clipChanges(clips: Clip[]): ClipChanges | undefined {
      const { sent } = this;
      if (sent === clips) return undefined;
      const upsert: Clip[] = [];
      let reordered = clips.length !== sent.length;
      clips.forEach((clip, index) => {
         if (sent[index] === clip) return;
         if (sent[index]?.id !== clip.id) reordered = true;
         const prior = this.sentById.get(clip.id);
         if (!sameValue(prior, clip)) upsert.push(clip);
         if (prior !== clip) this.sentById.set(clip.id, clip);
      });
      this.sent = clips;
      if (!reordered) return upsert.length ? { upsert } : undefined;
      if (this.sentById.size !== clips.length) this.sentById = new Map(clips.map((clip) => [clip.id, clip]));
      return { upsert, order: clips.map((clip) => clip.id) };
   }
}
