import { cn } from "cn";
import type { ReactNode } from "react";

export type RackTone = "rack" | "amber";

export function Rack({ tone = "rack", className, children }: { tone?: RackTone; className?: string; children?: ReactNode }) {
  return <div className={cn("rack", tone === "amber" && "rack-amber", className)}>{children}</div>;
}
