import type { Clip } from "../shared/types";
import { undoSeconds } from "../shared/undo";

/**
 * Clips the person deleted a moment ago. They're out of the library, but their files only go to the trash once nothing
 * was deleted or brought back for a while. Undo works back from the last deletion.
 */
export class HeldDeletions {
   private groups: (readonly string[])[] = [];
   private readonly removing = new Map<Promise<void>, readonly string[]>();
   private timer: ReturnType<typeof setTimeout> | undefined;
   private hidden: { from: Clip[]; shown: Clip[] } | undefined;
   private readonly remove: (ids: readonly string[]) => Promise<void>;
   private readonly changed: () => void;

   /** `remove` moves files to the trash and reports its own failures. Clips it leaves in the collection show again. */
   constructor(remove: (ids: readonly string[]) => Promise<void>, changed: () => void) {
      this.remove = remove;
      this.changed = changed;
   }

   get last(): readonly string[] | undefined {
      return this.groups.at(-1);
   }
   get count(): number {
      return this.groups.reduce((total, ids) => total + ids.length, 0);
   }

   hold(ids: readonly string[]): void {
      this.groups = [...this.groups, ids];
      this.wait();
   }
   /** Brings back what was deleted last and returns it, or nothing when the files are already on their way. */
   undo(): readonly string[] | undefined {
      const last = this.last;
      if (!last) return undefined;
      this.groups = this.groups.slice(0, -1);
      this.wait();
      return last;
   }
   /** Moves everything held to the trash now, as before AcroClip exits or opens another collection. */
   async flush(): Promise<void> {
      clearTimeout(this.timer);
      const ids = this.groups.flat();
      this.groups = [];
      void this.finish(ids);
      await Promise.all(this.removing.keys());
   }
   /** Moves these clips to the trash without a chance to undo. They stay hidden while their files move. */
   async finish(ids: readonly string[]): Promise<void> {
      if (!ids.length) return;
      const work = this.remove(ids).catch(() => undefined);
      this.removing.set(work, ids);
      this.update();
      await work;
      this.removing.delete(work);
      this.update();
   }
   /** `clips` without the held ones. The same list comes back until something changes. */
   visible(clips: Clip[]): Clip[] {
      if (!this.groups.length && !this.removing.size) return clips;
      if (this.hidden?.from !== clips) {
         const gone = new Set([...this.groups, ...this.removing.values()].flat());
         this.hidden = { from: clips, shown: clips.filter((clip) => !gone.has(clip.id)) };
      }
      return this.hidden.shown;
   }

   private wait(): void {
      clearTimeout(this.timer);
      if (this.groups.length) this.timer = setTimeout(() => void this.flush(), undoSeconds * 1000);
      this.update();
   }
   private update(): void {
      this.hidden = undefined;
      this.changed();
   }
}
