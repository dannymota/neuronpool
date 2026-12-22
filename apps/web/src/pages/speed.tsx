import { DocsLayout } from "@/components/docs";
import { Nothing } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type SpeedProps = {
  models: {
    id: string;
    name: string;
    about: string;
    tiers: { level: string; computers: number; first: string; slow: string; words: string }[];
  }[];
};

export default function Speed({ models }: SpeedProps) {
  return (
    <DocsLayout path="/benchmarks" title="Speed" intro="Network speed on real requests. Pool speeds vary." toc={models.map((model) => ({ id: model.id, label: model.name }))}>
      {models.length === 0 ? (
        <Nothing title="No Speeds Measured" action={<Button render={<a href="/cli" />}>Add computer</Button>}>
          Appears after a network computer answers.
        </Nothing>
      ) : (
        models.map((model) => (
          <section key={model.id} id={model.id} aria-label={model.name} className="flex scroll-mt-24 flex-col gap-4">
            <div>
              <h2 className="text-lead font-bold">{model.name}</h2>
              <p className="mt-1 text-muted-foreground">{model.about}</p>
            </div>
            {model.tiers.length > 0 ? (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Level</TableHead>
                    <TableHead>Computers</TableHead>
                    <TableHead>First word</TableHead>
                    <TableHead>First word, slowest</TableHead>
                    <TableHead>Tokens per second</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {model.tiers.map((tier) => (
                    <TableRow key={tier.level}>
                      <TableCell className="font-bold">{tier.level}</TableCell>
                      <TableCell label="Computers">{tier.computers}</TableCell>
                      <TableCell label="First word">{tier.first}</TableCell>
                      <TableCell label="First word, slowest">{tier.slow}</TableCell>
                      <TableCell label="Tokens per second">{tier.words}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : null}
          </section>
        ))
      )}
      <p className="max-w-[62ch] text-muted-foreground">
        Level: how a computer was checked.{" "}
        <a className="link" href="/security/trust-levels">
          View levels
        </a>{" "}
        or{" "}
        <a className="link" href="/docs/benchmark-methodology">
          how we measure
        </a>
        .
      </p>
    </DocsLayout>
  );
}
