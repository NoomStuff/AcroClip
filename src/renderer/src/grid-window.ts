export type GridItemKind = "header" | "card" | "placeholder";

export interface GridRow {
   start: number;
   end: number;
   header: boolean;
   cards: boolean;
   placeholders: boolean;
}

export interface GridSizes {
   columns: number;
   gap: number;
   card: number;
   placeholder: number;
   header: number;
   firstHeader: number;
}

export function gridRows(kinds: readonly GridItemKind[], columns: number): GridRow[] {
   const rows: GridRow[] = [];
   const width = Math.max(1, Math.floor(columns));
   let open: GridRow | undefined;
   kinds.forEach((kind, index) => {
      if (kind === "header") {
         rows.push({ start: index, end: index + 1, header: true, cards: false, placeholders: false });
         open = undefined;
         return;
      }
      if (!open || open.end - open.start >= width) {
         open = { start: index, end: index, header: false, cards: false, placeholders: false };
         rows.push(open);
      }
      open.end = index + 1;
      if (kind === "card") open.cards = true;
      else open.placeholders = true;
   });
   return rows;
}

function rowHeight(row: GridRow, index: number, sizes: GridSizes): number {
   if (row.header) return index === 0 ? sizes.firstHeader : sizes.header;
   return Math.max(row.cards ? sizes.card : 0, row.placeholders ? sizes.placeholder : 0);
}

export interface GridMeasure {
   sizes: GridSizes;
   learned: ReadonlySet<keyof GridSizes>;
   heights: ReadonlyMap<string, number>;
}

export function rowKey(row: GridRow, index: number, keyAt: (index: number) => string): string {
   const keys: string[] = index === 0 ? ["^"] : [];
   for (let item = row.start; item < row.end; item++) keys.push(keyAt(item));
   return keys.join("\n");
}

function estimateFor(row: GridRow, index: number): keyof GridSizes | undefined {
   if (row.header) return index === 0 ? "firstHeader" : "header";
   if (row.cards !== row.placeholders) return row.cards ? "card" : "placeholder";
   return undefined;
}

export function measuredRows(measure: GridMeasure, rows: readonly GridRow[], keys: readonly string[], first: number, heights: readonly number[]): GridMeasure {
   let sizes: GridSizes | undefined, learned: Set<keyof GridSizes> | undefined, known: Map<string, number> | undefined;
   heights.forEach((height, offset) => {
      const index = first + offset,
         row = rows[index],
         key = keys[index];
      if (!row || key === undefined || !Number.isFinite(height)) return;
      const previous = (known ?? measure.heights).get(key);
      if (previous === undefined || Math.abs(previous - height) > 0.5) (known ??= new Map(measure.heights)).set(key, height);
      const estimate = estimateFor(row, index);
      if (estimate && !(learned ?? measure.learned).has(estimate)) {
         (learned ??= new Set(measure.learned)).add(estimate);
         if (Math.abs(measure.sizes[estimate] - height) > 0.5) (sizes ??= { ...measure.sizes })[estimate] = height;
      }
   });
   if (!sizes && !learned && !known) return measure;
   return { sizes: sizes ?? measure.sizes, learned: learned ?? measure.learned, heights: known ?? measure.heights };
}

// Scrolling never changes a row's height, so a change here means the layout moved and learned estimates are stale.
export function rowsResized(measure: GridMeasure, keys: readonly string[], first: number, heights: readonly number[]): boolean {
   return heights.some((height, offset) => {
      const key = keys[first + offset];
      const previous = key === undefined ? undefined : measure.heights.get(key);
      return previous !== undefined && Number.isFinite(height) && Math.abs(previous - height) > 0.5;
   });
}

export function rowOffsets(rows: readonly GridRow[], sizes: GridSizes, known?: (index: number) => number | undefined): number[] {
   const offsets = new Array<number>(rows.length + 1);
   let top = 0;
   rows.forEach((row, index) => {
      offsets[index] = top;
      top += (known?.(index) ?? rowHeight(row, index, sizes)) + sizes.gap;
   });
   offsets[rows.length] = top;
   return offsets;
}

export function rowsInView(offsets: readonly number[], top: number, bottom: number): { first: number; end: number } {
   const count = offsets.length - 1;
   if (count <= 0) return { first: 0, end: 0 };
   const rowAt = (position: number) => {
      let low = 0,
         high = count - 1;
      while (low < high) {
         const middle = (low + high + 1) >> 1;
         if (offsets[middle]! <= position) low = middle;
         else high = middle - 1;
      }
      return low;
   };
   const first = rowAt(Math.max(0, top));
   return { first, end: Math.max(first + 1, rowAt(Math.max(0, bottom)) + 1) };
}

export interface GridPlace {
   left: number;
   top: number;
}

export function gridPlaces(keyAt: (index: number) => string, rows: readonly GridRow[], offsets: readonly number[], columns: readonly number[]) {
   let places: Map<string, GridPlace> | undefined;
   return (key: string): GridPlace | undefined => {
      if (!places) {
         places = new Map();
         rows.forEach((row, index) => {
            for (let item = row.start; item < row.end; item++) {
               const left = columns[item - row.start];
               if (left !== undefined) places!.set(keyAt(item), { left, top: offsets[index]! });
            }
         });
      }
      return places.get(key);
   };
}
