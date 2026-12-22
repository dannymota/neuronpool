import { cn } from "cn";

import { DocsLayout } from "@/components/docs";
import { Facts, Panel, Section, StateWord } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type VerifyProps = {
  query: string;
  result: { ok: boolean; title: string; text: string; facts: { label: string; value: string }[]; log: { href: string; label: string } | null } | null;
  builds: { sha256: string; short: string; version: string; platform: string; ok: boolean; log: string | null }[];
};

export default function Verify({ query, result, builds }: VerifyProps) {
  return (
    <DocsLayout path="/verify" title="Verify Build" intro="Confirm an official NeuronPool app. Paste its SHA-256, the file’s fingerprint.">
      <form method="get" action="/verify" className="flex flex-col gap-4 sm:flex-row sm:items-end">
        <Field className="flex-1">
          <FieldLabel htmlFor="sha256">SHA-256</FieldLabel>
          <Input id="sha256" name="sha256" defaultValue={query} required autoComplete="off" spellCheck={false} />
        </Field>
        <Button type="submit">
          Check
        </Button>
      </form>
      {result ? (
        <Panel className="flex flex-col gap-5">
          <div>
            <h2 className={cn("text-lead font-bold", result.ok ? "text-signal" : "text-destructive")}>{result.title}</h2>
            <p className="mt-1 max-w-[62ch]">{result.text}</p>
          </div>
          {result.facts.length > 0 ? <Facts rows={result.facts} /> : null}
          {result.log ? (
            <Button variant="default" className="w-fit" render={<a href={result.log.href} rel="noopener noreferrer" target="_blank" title="Opens Sigstore in a new tab" />}>
              {result.log.label}
            </Button>
          ) : null}
        </Panel>
      ) : null}
      {builds.length > 0 ? (
        <Section title="Official Builds">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Version</TableHead>
                <TableHead>For</TableHead>
                <TableHead>SHA-256</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Public log</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {builds.map((build) => (
                <TableRow key={build.sha256}>
                  <TableCell className="font-bold">{build.version}</TableCell>
                  <TableCell label="For">{build.platform}</TableCell>
                  <TableCell label="SHA-256">
                    <a className="link" href={`/verify?sha256=${encodeURIComponent(build.sha256)}`}>
                      {build.short}
                    </a>
                  </TableCell>
                  <TableCell label="Status">
                    <StateWord tone={build.ok ? "on" : "bad"}>{build.ok ? "Official" : "Withdrawn"}</StateWord>
                  </TableCell>
                  <TableCell label="Public log">
                    {build.log ? (
                      <a className="link" href={build.log} rel="noopener noreferrer" target="_blank">
                        Sigstore entry
                      </a>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      ) : null}
    </DocsLayout>
  );
}
