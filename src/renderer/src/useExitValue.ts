import { useEffect, useState } from "react";

export function useExitValue<T>(value: T | null, exitMs: number): { value: T | null; closing: boolean } {
   const [shown, setShown] = useState<{ value: T | null; closing: boolean }>({ value, closing: false });
   if (value !== null && (shown.value !== value || shown.closing)) setShown({ value, closing: false });
   else if (value === null && shown.value !== null && !shown.closing) setShown({ value: shown.value, closing: true });
   useEffect(() => {
      if (!shown.closing) return;
      const timer = setTimeout(() => setShown({ value: null, closing: false }), exitMs);
      return () => clearTimeout(timer);
   }, [shown.closing, exitMs]);
   return shown;
}
