import { cn } from "cn";
import { BatteryFull, Signal, Wifi } from "lucide-react";
import type { ReactNode } from "react";

export function Phone({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div className={cn("w-76 rounded-[3.25rem] bg-[#15181c] p-2.5 shadow-window ring-1 ring-white/15", className)}>
      <div className="relative flex h-150 flex-col overflow-hidden rounded-[2.65rem] bg-background">
        <div className="flex h-12 shrink-0 items-center justify-between pr-5 pl-7 pt-2 font-bold" aria-hidden="true">
          <span>7:42</span>
          <span className="absolute top-2.5 left-1/2 h-7 w-22 -translate-x-1/2 rounded-full bg-[#15181c]" />
          <span className="flex items-center gap-1">
            <Signal className="size-4" />
            <Wifi className="size-4" />
            <BatteryFull className="size-5" />
          </span>
        </div>
        {children}
      </div>
    </div>
  );
}
