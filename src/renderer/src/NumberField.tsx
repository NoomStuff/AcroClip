import type { ReactNode, Ref } from "react";

/** A number that reads as text until it's edited. It sizes to its digits and keeps its unit beside them. */
export function NumberField({
   children,
   unit,
   content,
   className = "",
}: {
   children: ReactNode;
   unit?: string | undefined;
   content?: Ref<HTMLSpanElement>;
   className?: string;
}) {
   return (
      <label className={`number-field ${className}`}>
         <span ref={content}>
            {children}
            {unit && <span aria-hidden="true">{unit}</span>}
         </span>
      </label>
   );
}
