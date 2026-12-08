import { createContext, useContext } from "react";

export const FieldDescription = createContext<string | undefined>(undefined);

export function useFieldDescription(existing?: string): string | undefined {
   return [useContext(FieldDescription), existing].filter(Boolean).join(" ") || undefined;
}
