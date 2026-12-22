import { cn } from "cn";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { Block, Figure, Nothing, StateWord } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PostForm } from "@/components/post-form";

export type EarningsProps = {
  user: AppUser;
  flash: Flash;
  ready: string;
  held: string;
  sent: string;
  canCashOut: boolean;
  stripe: { available: boolean; connected: boolean; started: boolean; weekly: boolean; testMode: boolean };
  usdc: { available: boolean; weekly: boolean; wallet: string };
  holding: { id: string; earned: string; answers: string; releases: string; amount: string }[];
  canceled: { id: string; date: string; answers: string; amount: string }[];
  payouts: { id: string; date: string; method: string; state: string; amount: string }[];
  fee: string | null;
  min: string;
};

function CashOut({ canCashOut, stripe }: Pick<EarningsProps, "canCashOut" | "stripe">) {
  if (!stripe.available || !stripe.connected || !canCashOut) return null;
  return (
    <Button variant="secondary" className="text-foreground" render={<a href="/dashboard/earnings/cashout" />}>
      Cash out
    </Button>
  );
}

function BankAccount({ stripe }: Pick<EarningsProps, "stripe">) {
  return (
    <Block title="Bank Account" action={<StateWord tone={stripe.connected ? "on" : "off"}>{stripe.connected ? "Connected" : stripe.started ? "Setup not finished" : "Not set up"}</StateWord>}>
      <div className="flex flex-col gap-4 px-2 pb-2">
        <p className="text-muted-foreground">{stripe.connected ? "Paid through Stripe to your bank account." : stripe.started ? "Stripe needs more details to pay you." : "Paid through Stripe."}</p>
        {stripe.testMode ? <p className="text-muted-foreground">Test mode. No real money moves.</p> : null}
        {stripe.connected ? (
          <>
            <PostForm action="/auto-payout">
              <input type="hidden" name="enabled" value={stripe.weekly ? "0" : "1"} />
              <Button type="submit" variant="secondary" className="w-full">
                {stripe.weekly ? "Stop weekly payouts" : "Pay every Monday"}
              </Button>
            </PostForm>
            <PostForm action="/connect/onboard">
              <Button type="submit" variant="secondary" className="w-full">
                Change bank details
              </Button>
            </PostForm>
          </>
        ) : stripe.started ? (
          <PostForm action="/connect/onboard">
            <Button type="submit" className="w-full">
              Finish setup
            </Button>
          </PostForm>
        ) : (
          <Button render={<a href="/dashboard/earnings/connect" />}>Set up payouts</Button>
        )}
      </div>
    </Block>
  );
}

function Wallet({ usdc, min }: Pick<EarningsProps, "usdc" | "min">) {
  return (
    <Block title="USDC Wallet" action={<StateWord tone={usdc.weekly ? "on" : "off"}>{usdc.weekly ? "On" : "Off"}</StateWord>}>
      <PostForm action="/usdc-payout" className="flex flex-col gap-4 px-2 pb-2">
        <p className="text-muted-foreground">Sent Mondays on Base, from {min}.</p>
        <Field>
          <FieldLabel htmlFor="usdc-wallet">Wallet address</FieldLabel>
          <Input id="usdc-wallet" name="wallet" defaultValue={usdc.wallet} placeholder="0x" autoComplete="off" spellCheck={false} />
        </Field>
        <input type="hidden" name="enabled" value={usdc.weekly ? "0" : "1"} />
        <Button type="submit" variant="secondary">
          {usdc.weekly ? "Stop weekly payouts" : "Pay every Monday"}
        </Button>
      </PostForm>
    </Block>
  );
}

type Column = { name: string; right?: boolean };

function Rows({ columns, rows }: { columns: Column[]; rows: { id: string; cells: string[] }[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column.name} className={column.right ? "text-right" : undefined}>
              {column.name}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((row) => (
          <TableRow key={row.id}>
            {row.cells.map((cell, at) => (
              <TableCell key={columns[at]!.name} label={at === 0 ? undefined : columns[at]!.name} className={columns[at]!.right ? "text-right" : undefined}>
                {cell}
              </TableCell>
            ))}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export default function Earnings({ user, flash, ready, held, sent, canCashOut, stripe, usdc, holding, canceled, payouts, fee, min }: EarningsProps) {
  const pays = stripe.available || usdc.available;
  return (
    <AppLayout user={user} place="earnings" intro={fee ? `Network earnings. ${fee} fee per payout.` : "Network earnings."} flash={flash}>
      <div className="grid gap-4">
      <div className="grid gap-4 @4xl/page:grid-cols-3">
        <div className={cn("@container grid min-w-0", pays ? "@4xl/page:col-span-2" : "@4xl/page:col-span-3")}>
          <div className="grid gap-4 @xl:grid-cols-3 @xl:grid-rows-[auto_1fr]">
          <Figure strong label={pays ? "Ready to cash out" : "Released"} value={ready} note={pays ? `${min} minimum.` : undefined}>
            <CashOut canCashOut={canCashOut} stripe={stripe} />
          </Figure>
          <Figure label="On hold" value={held} note="Released 7 days after the work." />
          <Figure label="Paid out" value={sent} />
          <Block title="Releases" className="@xl:col-span-3">
            {holding.length === 0 ? (
              <Nothing title="Nothing on Hold" action={<Button variant="secondary" render={<a href="/dashboard/machines" />}>View computers</Button>}>
                Turn on selling for a computer to earn. Expect cents a day.
              </Nothing>
            ) : (
              <Rows columns={[{ name: "Earned" }, { name: "Answers" }, { name: "Release" }, { name: "Amount", right: true }]} rows={holding.map((row) => ({ id: row.id, cells: [row.earned, row.answers, row.releases, row.amount] }))} />
            )}
          </Block>
          </div>
        </div>
        {pays ? (
          <div id="payout-method" className="grid scroll-mt-20 content-start gap-4">
            {stripe.available ? <BankAccount stripe={stripe} /> : null}
            {usdc.available ? <Wallet usdc={usdc} min={min} /> : null}
          </div>
        ) : null}
      </div>
      {payouts.length > 0 ? (
        <Block title="Payouts">
          <Rows columns={[{ name: "Date" }, { name: "To" }, { name: "Status" }, { name: "Amount", right: true }]} rows={payouts.map((row) => ({ id: row.id, cells: [row.date, row.method, row.state, row.amount] }))} />
        </Block>
      ) : null}
      {canceled.length > 0 ? (
        <Block
          title="Canceled"
          intro={
            <>
              A computer failed two answer checks by different checkers. Earnings on hold returned to buyers.{" "}
              <a className="link" href="/docs/verifiable-inference">
                How answer checks work
              </a>
            </>
          }
        >
          <Rows columns={[{ name: "Canceled" }, { name: "Answers" }, { name: "Amount", right: true }]} rows={canceled.map((row) => ({ id: row.id, cells: [row.date, row.answers, row.amount] }))} />
        </Block>
      ) : null}
      </div>
    </AppLayout>
  );
}
