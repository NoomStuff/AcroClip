import { useState } from "react";

/** Keeps returning the previous value while `key` says nothing that matters changed, so memoized children skip the update. */
export function useSettled<T>(value: T, key: (value: T) => string): T {
   const [kept, setKept] = useState(value);
   const same = value === kept || key(value) === key(kept);
   if (!same) setKept(value);
   return same ? kept : value;
}
