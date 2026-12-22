import { cn } from "cn";

import { Figure, StateWord } from "@/components/kit";
import { SiteLayout } from "@/components/site";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type StatusProps = {
  state: "good" | "some" | "bad";
  title: string;
  text: string;
  figures: { label: string; value: string }[];
  models: { id: string; name: string; tone: "on" | "off" | "bad"; state: string; computers: number; week: string; month: string; wait: string }[];
  incidents: { title: string; state: string; open: boolean; when: string; body: string }[];
};

const COLUMNS = [
  { key: "week", label: "Answered, 7 days" },
  { key: "month", label: "Answered, 30 days" },
  { key: "wait", label: "Slowest answers" },
] as const;

export default function Status({ state, title, text, figures, models, incidents }: StatusProps) {
  const columns = COLUMNS.filter((column) => models.some((model) => model[column.key]));
  return (
    <SiteLayout user={null} next="/status">
      <div className="wrap flex flex-col gap-16 pt-10 pb-24 md:pt-14">
        <section>
          <div className={cn("rounded-3xl px-6 py-12 text-center md:py-16", state === "good" ? "bg-primary text-primary-foreground" : "bg-muted")}>
            <h1 className="text-title font-bold">{title}</h1>
            <p className={cn("mx-auto mt-3 max-w-2xl text-lead", state === "good" ? "opacity-90" : "text-muted-foreground")}>{text}</p>
          </div>
          {figures.length > 0 ? (
            <div className="mt-4 grid gap-4 sm:grid-cols-3">
              {figures.map((figure) => (
                <Figure key={figure.label} label={figure.label} value={figure.value} />
              ))}
            </div>
          ) : null}
        </section>
        {incidents.length > 0 ? (
          <section className="flex flex-col gap-5">
            <h2 className="text-title font-bold">Incidents</h2>
            <ul className="flex flex-col gap-3">
              {incidents.map((incident) => (
                <li key={`${incident.title}${incident.when}`} className="rounded-2xl bg-muted p-5 sm:p-6">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
                    <h3 className="text-lead font-bold">{incident.title}</h3>
                    <StateWord tone={incident.open ? "bad" : "on"}>{incident.state}</StateWord>
                  </div>
                  {incident.when ? <p className="mt-1 text-muted-foreground">{incident.when}</p> : null}
                  {incident.body ? <p className="mt-3 max-w-[70ch] whitespace-pre-wrap">{incident.body}</p> : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {models.length > 0 ? (
          <section className="flex flex-col gap-5">
            <h2 className="text-title font-bold">Models</h2>
            <Table wide>
              <TableHeader>
                <TableRow>
                  <TableHead>Model</TableHead>
                  <TableHead>Now</TableHead>
                  <TableHead>Computers</TableHead>
                  {columns.map((column) => (
                    <TableHead key={column.key}>{column.label}</TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {models.map((model) => (
                  <TableRow key={model.id}>
                    <TableCell className="font-bold" title={model.id}>
                      {model.name}
                    </TableCell>
                    <TableCell label="Now">
                      <StateWord tone={model.tone}>{model.state}</StateWord>
                    </TableCell>
                    <TableCell label="Computers">{model.computers}</TableCell>
                    {columns.map((column) => (
                      <TableCell key={column.key} label={column.label}>{model[column.key]}</TableCell>
                    ))}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <p className="max-w-[70ch] text-muted-foreground">
              {columns.length > 0 ? "Answered: share of requests completed. " : null}
              <a className="link" href="/benchmarks">
                Compare speeds
              </a>
            </p>
          </section>
        ) : null}
      </div>
    </SiteLayout>
  );
}
