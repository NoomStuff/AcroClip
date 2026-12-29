import type { SavedFootage } from "./merge-policy";

interface ChainMerge {
   merged: boolean;
   sharesCancelled: boolean;
}

export interface ChainSettled<M extends ChainMerge> {
   outcome: M | Error;
   milliseconds: number;
   share: string[];
}

interface Link {
   footage: SavedFootage;
   base?: Link;
   joined?: boolean;
}

// Merges run one at a time, so a save landing during earlier merges extends them.
export class SaveChain<M extends ChainMerge> {
   private last: Link | undefined;
   private work: Promise<void> = Promise.resolve();
   private waiting = 0;
   private readonly extending = new Map<string, string>();
   private readonly sharesWaiting = new Set<string>();
   private readonly merge: (olderId: string, newerId: string) => Promise<M>;
   constructor(merge: (olderId: string, newerId: string) => Promise<M>) {
      this.merge = merge;
   }

   get previous(): SavedFootage | undefined {
      return this.last && { ...this.last.footage, start: start(this.last) };
   }
   get busy(): boolean {
      return this.waiting > 0;
   }
   /** The clips being merged away, each with the newer clip that takes its place. */
   get merges(): ReadonlyMap<string, string> {
      return this.extending;
   }
   async idle(): Promise<void> {
      while (this.waiting) await this.work;
   }
   saved(footage: SavedFootage): void {
      this.last = { footage };
   }
   extend(footage: SavedFootage, settled: (result: ChainSettled<M>) => void): void {
      const base = this.last;
      if (!base) throw new Error("There is no clip to extend.");
      const link: Link = { footage, base };
      this.last = link;
      const older = base.footage.clipId,
         newer = footage.clipId;
      this.extending.set(older, newer);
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
