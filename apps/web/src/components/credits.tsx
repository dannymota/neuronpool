import { type FormEvent, useEffect, useState } from "react";

import { Block } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PostForm } from "@/components/post-form";
import { send, useAction } from "@/lib/action";

export type InvoiceView = { id: string; amount: string; status: string; date: string; url: string | null };

export type CreditsView = {
  show: boolean;
  microusd: number;
  balance: string | null;
  month: { used: string; limit: string | null } | null;
  purchases: { id: string; amount: string; what: string; date: string }[];
  canBuy: boolean;
  packs: number[];
  testMode: boolean;
  usdc: boolean;
};

function InvoiceForm({ cap }: { cap: string | null }) {
  const { busy, run } = useAction();
  const [amount, setAmount] = useState("");
  return (
    <form
      className="flex flex-col gap-4 px-2 pb-2"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void run(
          () => send("POST", "/v1/billing/invoice", { amount_usd: Number(amount) }),
          () => {
            location.search = "flash=invoice_created";
          },
        );
      }}
    >
      <Field className="flex-1">
        <FieldLabel htmlFor="invoice-amount">Invoice amount, dollars</FieldLabel>
        <Input id="invoice-amount" type="number" min="1" step="0.01" required value={amount} onChange={(event) => setAmount(event.target.value)} />
        {cap ? <FieldDescription>Monthly limit: {cap}.</FieldDescription> : null}
      </Field>
      <Button type="submit" disabled={busy}>
        Request invoice
      </Button>
    </form>
  );
}

const CREDITS_LOOK_MS = 3_000;
const CREDITS_LOOKS = 20;

export function useCreditsArriving(shown: number) {
  useEffect(() => {
    if (new URLSearchParams(location.search).get("flash") !== "checkout_success") return;
    let looks = 0;
    const timer = setInterval(async () => {
      if (++looks >= CREDITS_LOOKS) clearInterval(timer);
      const reply = await fetch("/v1/balance").catch(() => null);
      if (!reply?.ok) return;
      const { credits_microusd: credits } = (await reply.json()) as { credits_microusd: number };
      if (credits > shown) location.replace("/dashboard/usage?flash=credits_added#credits");
    }, CREDITS_LOOK_MS);
    return () => clearInterval(timer);
  }, [shown]);
}

export function CreditsBlock({ credits, invoice }: { credits: CreditsView; invoice: { cap: string | null } | null }) {
  return (
    <Block id="credits" title={credits.month ? "Used This Month" : "Credits"} intro="Network compute only.">
      <p className="px-2 text-title font-bold [overflow-wrap:anywhere]">{credits.month?.used ?? credits.balance}</p>
      {credits.month?.limit ? <p className="px-2 text-muted-foreground">Limit {credits.month.limit}</p> : null}
      {credits.canBuy ? (
        <PostForm action="/checkout" className="mt-auto grid grid-cols-2 gap-2 px-2 pb-2">
          {credits.packs.map((amount) => (
            <Button key={amount} type="submit" name="pack_id" value={`pack_${amount}`} variant="secondary">
              Add ${amount}
            </Button>
          ))}
        </PostForm>
      ) : null}
      {credits.canBuy && credits.testMode ? <p className="px-2 pb-2 text-muted-foreground">Test mode. Cards aren’t charged.</p> : null}
      {credits.usdc ? (
        <a className="link w-fit px-2 pb-2" href="/usdc/onramp">
          Pay with USDC
        </a>
      ) : null}
      {invoice ? <InvoiceForm cap={invoice.cap} /> : null}
    </Block>
  );
}

export function Payments({ purchases, invoices, older }: { purchases: CreditsView["purchases"]; invoices: InvoiceView[]; older: string | null }) {
  if (purchases.length === 0 && invoices.length === 0) return null;
  return (
    <Block title="Payments">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
            <TableHead>Payment</TableHead>
            <TableHead className="text-right">Amount</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {invoices.map((item) => (
            <TableRow key={item.id}>
              <TableCell>{item.date}</TableCell>
              <TableCell label="Payment" className="whitespace-normal">
                {`Invoice, ${item.status.toLowerCase()}. `}
                {item.url ? (
                  <a className="link" href={item.url} target="_blank" rel="noopener">
                    Open invoice
                  </a>
                ) : null}
              </TableCell>
              <TableCell label="Amount" className="text-right">{item.amount}</TableCell>
            </TableRow>
          ))}
          {purchases.map((item) => (
            <TableRow key={item.id}>
              <TableCell>{item.date}</TableCell>
              <TableCell label="Payment" className="whitespace-normal">{item.what}</TableCell>
              <TableCell label="Amount" className="text-right">{item.amount}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {older ? (
        <Button variant="secondary" className="w-fit" render={<a href={older} />}>
          Older
        </Button>
      ) : null}
    </Block>
  );
}
