import { cn } from "cn";
import type { CSSProperties } from "react";
import { hueOf } from "@/store.ts";

const letters = new Intl.Segmenter();
/** The first letter as people see it: "कि" is one letter, though it is two characters. */
const initial = (name: string) => letters.segment(name)[Symbol.iterator]().next().value?.segment.toUpperCase();

/** An app's face: its first letter on its own colour. */
export const AppTile = ({ name, order, className }: { name: string; order: number; className?: string }) => (
  <span aria-hidden className={cn("tile grid size-7 shrink-0 place-items-center rounded-lg text-xs font-bold", className)} style={{ "--hue": hueOf(order) } as CSSProperties}>
    {initial(name)}
  </span>
);
