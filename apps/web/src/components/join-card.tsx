import type { ReactNode } from "react";

import { Mark } from "@/components/brand";

export function JoinCard({ pool, by, heading: Heading = "h1", children }: { pool: string; by?: string; heading?: "h1" | "h3"; children: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-6 text-center">
      <Mark className="size-16" />
      <div className="flex flex-col gap-2">
        <Heading className="text-title font-bold">Join {pool}</Heading>
        <p className="text-muted-foreground">
          {by ? `${by} invited you. ` : ""}Share compute. Run open models.
        </p>
      </div>
      {children}
    </div>
  );
}
