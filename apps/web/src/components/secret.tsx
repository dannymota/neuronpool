import { CopyButton } from "@/components/kit";

export type SecretView = { kind: "key" | "token"; value: string } | null;

export function SecretOnce({ secret }: { secret: SecretView }) {
  if (!secret) return null;
  return (
    <section aria-label="New key" className="flex flex-col gap-4 rounded-2xl bg-accent p-5 sm:p-6">
      <div>
        <h2 className="text-lead font-bold">{secret.kind === "key" ? "Copy New Key" : "Copy Sign-In Key"}</h2>
        <p className="mt-1 text-muted-foreground">Shown once.</p>
      </div>
      <div className="flex flex-wrap items-center gap-3 rounded-lg bg-background p-2 pl-4">
        <code className="min-w-0 grow basis-60 [overflow-wrap:anywhere]" data-secret={secret.kind}>
          {secret.value}
        </code>
        <CopyButton text={secret.value} variant="default" />
      </div>
    </section>
  );
}
