/** Remembers what `read` gave for each key. For pure functions over few distinct values, such as application names. */
export function memoize<K, V>(read: (key: K) => V, limit = 2000): (key: K) => V {
   const known = new Map<K, V>();
   return (key) => {
      let value = known.get(key);
      if (value === undefined && !known.has(key)) {
         if (known.size >= limit) known.clear();
         known.set(key, (value = read(key)));
      }
      return value as V;
   };
}
