import { Users } from "lucide-react";

export type PoolRow = { id: string; name: string; role: string; about: string };

export function PoolItems({ pools }: { pools: PoolRow[] }) {
  return (
    <ul className="flex flex-col gap-2">
      {pools.map((pool) => (
        <li key={pool.id}>
          <a href={`/pools/${pool.id}`} className="flex items-start gap-4 rounded-xl bg-background px-4 py-3.5 transition-colors hover:bg-accent">
            <Users aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-signal" strokeWidth={1.75} />
            <span className="min-w-0">
              <span className="block font-bold [overflow-wrap:anywhere]">{pool.name}</span>
              <span className="block text-muted-foreground">
                {pool.role}
                {pool.about ? `, ${pool.about}` : ""}
              </span>
            </span>
          </a>
        </li>
      ))}
    </ul>
  );
}
