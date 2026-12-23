import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** A button that is only a picture always says what it does, to eyes and to screen readers. */
export function IconButton({ label, side, children, ...props }: { label: string; side?: "top" | "bottom"; children: ReactNode } & ComponentProps<typeof Button>) {
  return (
    <Tooltip>
      <TooltipTrigger render={<Button variant="ghost" size="icon" aria-label={label} {...props} />}>{children}</TooltipTrigger>
      <TooltipContent side={side ?? "bottom"}>{label}</TooltipContent>
    </Tooltip>
  );
}
