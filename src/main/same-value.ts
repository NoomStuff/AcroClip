const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** Whether two plain JSON-like values hold the same data. A field that's undefined counts as missing, as it does in JSON. */
export function sameValue(a: unknown, b: unknown): boolean {
   if (a === b) return true;
   if (!isObject(a) || !isObject(b)) return false;
   if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, index) => sameValue(item, b[index]));
   return (
      !Array.isArray(b) &&
      Object.keys(a).every((key) => sameValue(a[key], b[key])) &&
      Object.keys(b).every((key) => b[key] === undefined || a[key] !== undefined)
   );
}
