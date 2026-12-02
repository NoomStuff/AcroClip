import type { SavedFootage } from "./merge-policy";

/** What a merge returned, and whether it cancelled the older clip's automatic shareables to run. */
export interface ChainMerge {
   merged: boolean;
   sharesCancelled: boolean;
}

export interface ChainSettled<M extends ChainMerge> {
   /** An error is a merge that failed unexpectedly. Both clips are still there. */
   outcome: M | Error;
   milliseconds: number;
   /** Clips whose automatic shareable can start now. */
   share: string[];
}

interface Link {
   footage: SavedFootage;
   base?: Link;
   // Unknown while the merge into it waits or runs.
   joined?: boolean;
}

/**
 * Saves that extend the one before them, in order. Merges run one at a time, so a save that lands
 * while earlier merges are still running extends what they are making. Its length counts from the
 * start of the chain until a merge in it keeps both clips.
 */
export class SaveChain<M extends ChainMerge> {
   private last: Link | undefined;
   private work: Promise<void> = Promise.resolve();
   private waiting = 0;
   // Clips a queued merge will extend, and those of them whose automatic shareable waits for it.
   private readonly extending = new Set<string>();
   private readonly sharesWaiting = new Set<string>();
   private readonly merge: (olderId: string, newerId: string) => Promise<M>;
   constructor(merge: (olderId: string, newerId: string) => Promise<M>) {
      this.merge = merge;
   }

   /** The last saved clip, with the start of everything it holds or will hold once its merges finish. */
   get previous(): SavedFootage | undefined {
      return this.last && { ...this.last.footage, start: start(this.last) };
   }
   get busy(): boolean {
      return this.waiting > 0;
   }
   /** Settles once every merge has, including merges queued meanwhile. */
   async idle(): Promise<void> {
      while (this.waiting) await this.work;
   }
   /** A save that stands alone. */
   saved(footage: SavedFootage): void {
      this.last = { footage };
   }
   /** A save that extends the previous one. `settled` runs once its merge has finished, whatever happened. */
   extend(footage: SavedFootage, settled: (result: ChainSettled<M>) => void): void {
      const base = this.last;
      if (!base) throw new Error("There is no clip to extend.");
      const link: Link = { footage, base };
      this.last = link;
      const older = base.footage.clipId,
         newer = footage.clipId;
      this.extending.add(older);
      this.waiting++;
      this.work = this.work.then(async () => {
         const began = Date.now();
         let outcome: M | Error;
         try {
            outcome = await this.merge(older, newer);
         } catch (error) {
            outcome = error instanceof Error ? error : new Error(String(error));
         }
         const merged = !(outcome instanceof Error) && outcome.merged;
         link.joined = merged;
         this.extending.delete(older);
         const share: string[] = [];
         if (!merged && ((!(outcome instanceof Error) && outcome.sharesCancelled) || this.sharesWaiting.has(older))) share.push(older);
         this.sharesWaiting.delete(older);
         if (this.extending.has(newer)) this.sharesWaiting.add(newer);
         else share.push(newer);
         this.waiting--;
         try {
            settled({ outcome, milliseconds: Date.now() - began, share });
         } catch {
            /* Reporting must not stop the merges queued after this one. */
         }
      });
   }
}

function start(link: Link): number {
   return link.base && link.joined !== false ? start(link.base) : link.footage.start;
}
