import { cn } from "cn";
import { useEffect, useRef, useState } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { CreditsBlock, type CreditsView, type InvoiceView, Payments, useCreditsArriving } from "@/components/credits";
import { DayChart, type DayUse } from "@/components/day-chart";
import { Block, Figure, Nothing } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type { DayUse };
export type JobView = { id: string; model: string; state: string; amount: string; cost: string; when: string };
export type ModelUse = { model: string; jobs: string; cost: string; share: number };

export type UsageProps = {
  user: AppUser;
  flash: Flash;
  totals: { jobs: string; tokens: string; spend: string };
  days: DayUse[];
  models: ModelUse[];
  jobs: JobView[];
  older: string | null;
  paged: boolean;
  credits: CreditsView;
  invoices: InvoiceView[];
  olderInvoices: string | null;
  invoice: { cap: string | null } | null;
};

const FIRST = 12;

function ByModel({ models }: { models: ModelUse[] }) {
  return (
    <Block title="By Model">
      <ul className="flex flex-col gap-4 rounded-xl bg-background p-4">
        {models.map((row) => (
          <li key={row.model}>
            <p className="font-bold [overflow-wrap:anywhere]">{row.model}</p>
            <p className="flex flex-wrap justify-between gap-x-4">
              <span className="text-muted-foreground">{row.jobs}</span>
              <span>{row.cost}</span>
            </p>
            <span aria-hidden="true" className="mt-1.5 block h-2 rounded-full bg-secondary">
              <span className="block h-full rounded-full bg-signal" style={{ width: row.share === 0 ? 0 : `max(0.5rem, ${row.share}%)` }} />
            </span>
          </li>
        ))}
      </ul>
    </Block>
  );
}

export default function Usage({ user, flash, totals, days, models, jobs, older, paged, credits, invoices, olderInvoices, invoice }: UsageProps) {
  useCreditsArriving(credits.microusd);
  const [all, setAll] = useState(paged);
  const opened = useRef<HTMLTableRowElement>(null);
  useEffect(() => {
    if (all && !paged) opened.current?.focus();
  }, [all, paged]);
  const shown = all ? jobs : jobs.slice(0, FIRST);
  const used = models.length > 0;
  return (
    <AppLayout user={user} place="usage" intro="Last 30 days. Content erased after 7 days, never shown here." flash={flash}>
      <div className="grid gap-4">
      <div className="grid gap-4 @4xl/page:grid-cols-3">
        <div className={cn("@container grid min-w-0", credits.show || used ? "@4xl/page:col-span-2" : "@4xl/page:col-span-3")}>
          <div className="grid gap-4 @xl:grid-cols-3 @xl:grid-rows-[auto_1fr]">
          <Figure label="Answered" value={totals.jobs} />
          <Figure label="Tokens" value={totals.tokens} />
          <Figure label="Spent" value={totals.spend} />
          {used ? (
            <Block title="Requests by Day" className="@xl:col-span-3">
              <DayChart days={days} unit="Requests" />
            </Block>
          ) : (
            <div className="@xl:col-span-3">
              <Nothing title="No Requests" action={<Button render={<a href="/playground" />}>Ask</Button>}>
                Shows each request and its model.
              </Nothing>
            </div>
          )}
          </div>
        </div>
        {credits.show || used ? (
          <div className="grid content-start gap-4">
            {credits.show ? <CreditsBlock credits={credits} invoice={invoice} /> : null}
            {used ? <ByModel models={models} /> : null}
          </div>
        ) : null}
      </div>
      {jobs.length > 0 || paged ? (
        <Block title="Recent Requests">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>Model</TableHead>
              <TableHead>Result</TableHead>
              <TableHead className="text-right">Amount</TableHead>
              <TableHead className="text-right">Cost</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((job, at) => (
              <TableRow key={job.id} {...(at === FIRST ? { ref: opened, tabIndex: -1 } : {})}>
                <TableCell>{job.when}</TableCell>
                <TableCell label="Model" className="whitespace-normal [overflow-wrap:anywhere]">{job.model}</TableCell>
                <TableCell label="Result">{job.state}</TableCell>
                <TableCell label="Amount" className="text-right">{job.amount}</TableCell>
                <TableCell label="Cost" className="text-right">{job.cost}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <div className="flex flex-wrap gap-2 empty:hidden">
          {jobs.length > shown.length ? (
            <Button variant="secondary" onClick={() => setAll(true)}>
              Show more
            </Button>
          ) : older ? (
            <Button variant="secondary" render={<a href={older} />}>
              Older
            </Button>
          ) : null}
          {paged ? (
            <Button variant="secondary" render={<a href="/dashboard/usage" />}>
              Latest
            </Button>
          ) : null}
        </div>
        </Block>
      ) : null}
      <Payments purchases={credits.purchases} invoices={invoices} older={olderInvoices} />
      </div>
    </AppLayout>
  );
}
