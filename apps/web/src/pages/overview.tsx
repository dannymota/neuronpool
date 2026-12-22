import { cn } from "cn";
import { ArrowUp, Check } from "lucide-react";
import type { ReactNode } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { type Choice, KeyList, type KeyView } from "@/components/key-list";
import { Block, CopyRow, Nothing, StateWord } from "@/components/kit";
import { PoolItems, type PoolRow } from "@/components/people-lists";
import { SecretOnce, type SecretView } from "@/components/secret";
import { Rack } from "@/components/rack";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PostForm } from "@/components/post-form";
import { ASK_NOW } from "@/lib/ask";

export type SetupStep = { kind: "pool" | "computer" | "model" | "ask"; title: string; done: boolean };

export type ComputerRow = { id: string; name: string; about: string; models: string[]; state: { tone: "on" | "off" | "bad"; text: string } };

export type OverviewProps = {
  user: AppUser;
  flash: Flash;
  secret: SecretView;
  setup: SetupStep[] | null;
  pools: PoolRow[];
  computers: ComputerRow[];
  moreComputers: boolean;
  keys: KeyView[];
  scopePools: Choice[];
  orgs: Choice[];
  baseUrl: string;
  money: { credits: { amount: string; month: boolean } | null; earned: string | null };
};

function Step({ done, current, title, children }: { done: boolean; current: boolean; title: string; children?: ReactNode }) {
  return (
    <li className={cn("flex gap-4 rounded-xl p-4 tight:flex-col tight:gap-2 tight:p-3", current && "bg-muted")}>
      <span
        aria-hidden="true"
        className={cn("mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full", done ? "bg-primary text-primary-foreground" : "bg-input")}
      >
        {done ? <Check className="size-4" strokeWidth={3} /> : null}
      </span>
      <div className="min-w-0 flex-1 tight:w-full">
        <p className={cn("font-bold", done && "text-muted-foreground")}>
          {title}
          {done ? <span className="sr-only"> (done)</span> : null}
        </p>
        {current ? <div className="mt-3">{children}</div> : null}
      </div>
    </li>
  );
}

export function CreatePoolForm({ orgs = [] }: { orgs?: Choice[] }) {
  return (
    <PostForm action="/pools" className="flex flex-col gap-2">
      <Input name="name" required maxLength={80} autoComplete="off" aria-label="Pool name" placeholder="Studio Pool" />
      {orgs.length > 0 ? (
        <NativeSelect name="org_id" aria-label="Whose pool" className="w-full">
          <NativeSelectOption value="">Personal</NativeSelectOption>
          {orgs.map((org) => (
            <NativeSelectOption key={org.id} value={org.id}>
              {org.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      ) : null}
      <Button type="submit">
        Create
      </Button>
    </PostForm>
  );
}

function SetupAction({ kind }: { kind: SetupStep["kind"] }) {
  if (kind === "pool") return <CreatePoolForm />;
  if (kind === "computer") return <Button render={<a href="/dashboard/machines#add" />}>Add computer</Button>;
  if (kind === "model") return <Button render={<a href="/dashboard/models" />}>Add model</Button>;
  return <Button render={<a href="/playground" />}>Ask</Button>;
}

function Setup({ steps, className }: { steps: SetupStep[]; className?: string }) {
  const current = steps.findIndex((step) => !step.done);
  return (
    <Rack tone="rack" className={cn("rounded-2xl p-4 sm:p-10 tight:p-2", className)}>
      <div className="max-w-lg rounded-2xl bg-background p-4 shadow-window sm:p-6 tight:p-2">
        <h2 className="px-4 pt-2 tight:px-3 text-lead font-bold">Get Started</h2>
        <ol className="mt-3 flex flex-col gap-1">
          {steps.map((step, index) => (
            <Step key={step.kind} done={step.done} current={index === current} title={step.title}>
              <SetupAction kind={step.kind} />
            </Step>
          ))}
        </ol>
      </div>
    </Rack>
  );
}

function AskBox({ place, className }: { place: "pool" | "computers"; className?: string }) {
  return (
    <Rack tone="rack" className={cn("flex min-h-56 items-center rounded-2xl p-4 sm:p-10", className)}>
      <form
        method="get"
        action="/playground"
        className="mx-auto w-full max-w-2xl"
        onSubmit={(event) => {
          const question = String(new FormData(event.currentTarget).get("q") ?? "").trim();
          if (!question) return;
          try {
            sessionStorage.setItem(ASK_NOW, question);
          } catch {
            return;
          }
          event.preventDefault();
          location.href = "/playground";
        }}
      >
        <InputGroup className="h-16 rounded-2xl bg-background shadow-window">
          <InputGroupInput name="q" aria-label="Your question" placeholder={`Ask your ${place}`} autoComplete="off" className="px-6 text-lead" />
          <InputGroupAddon align="inline-end" className="pr-3">
            <InputGroupButton type="submit" variant="default" size="icon-sm" aria-label="Ask" className="size-11">
              <ArrowUp />
            </InputGroupButton>
          </InputGroupAddon>
        </InputGroup>
      </form>
    </Rack>
  );
}

const fewOf = (names: string[]) => (names.length === 0 ? "None" : `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}`);

function Money({ money }: Pick<OverviewProps, "money">) {
  const rows = [
    money.credits ? { label: money.credits.month ? "Used this month" : "Credits", amount: money.credits.amount, href: "/dashboard/usage#credits", action: money.credits.month ? "View usage" : "Add credits" } : null,
    money.earned ? { label: "Earned", amount: money.earned, href: "/dashboard/earnings", action: "View earnings" } : null,
  ].filter((row) => row !== null);
  return (
    <section id="credits" aria-label="Balance" className="flex scroll-mt-20 flex-col justify-center gap-6 rounded-2xl bg-muted p-5 sm:p-6">
      {rows.map((row) => (
        <div key={row.label} className="flex flex-wrap items-end justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            <p className="font-bold">{row.label}</p>
            <p className="text-title font-bold [overflow-wrap:anywhere]">{row.amount}</p>
          </div>
          <Button variant="secondary" render={<a href={row.href} />}>
            {row.action}
          </Button>
        </div>
      ))}
    </section>
  );
}

function ComputerTable({ computers }: { computers: ComputerRow[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Computer</TableHead>
          <TableHead>Models</TableHead>
          <TableHead>State</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {computers.map((computer) => (
          <TableRow key={computer.id}>
            <TableCell className="whitespace-normal">
              <span className="block font-bold [overflow-wrap:anywhere]">{computer.name}</span>
              <span className="block font-normal text-muted-foreground">{computer.about}</span>
            </TableCell>
            <TableCell label="Models" className="whitespace-normal [overflow-wrap:anywhere]">{fewOf(computer.models)}</TableCell>
            <TableCell label="State" className="whitespace-normal">
              <StateWord tone={computer.state.tone}>{computer.state.text}</StateWord>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function NewKey({ pools, orgs }: { pools: PoolRow[]; orgs: Choice[] }) {
  return (
    <PostForm action="/api-keys" id="keys-create" className="flex flex-1 flex-col gap-5 px-2 pb-2">
      <Field>
        <FieldLabel htmlFor="key-name">Key name</FieldLabel>
        <Input id="key-name" name="name" placeholder="Claude Code, laptop" autoComplete="off" />
      </Field>
      <Field>
        <FieldLabel htmlFor="key-works-with">Access</FieldLabel>
        <NativeSelect id="key-works-with" name="works_with" className="w-full">
          {pools.map((pool) => (
            <NativeSelectOption key={pool.id} value={`pool:${pool.id}`}>
              {pool.name}, free
            </NativeSelectOption>
          ))}
          {orgs.map((org) => (
            <NativeSelectOption key={org.id} value={`org:${org.id}`}>
              {org.name}
            </NativeSelectOption>
          ))}
          <NativeSelectOption value="any">My computers free, network uses credits</NativeSelectOption>
          <NativeSelectOption value="manage">Scripts: manage keys and computers</NativeSelectOption>
        </NativeSelect>
      </Field>
      <Button type="submit" variant="secondary" className="mt-auto">
        Create key
      </Button>
    </PostForm>
  );
}

export default function Overview({ user, flash, secret, setup, pools, computers, moreComputers, keys, scopePools, orgs, baseUrl, money }: OverviewProps) {
  const paid = money.credits !== null || money.earned !== null;
  const top = paid ? "@4xl/page:col-span-2" : "@4xl/page:col-span-3";
  return (
    <AppLayout user={user} place="home" flash={flash}>
      <SecretOnce secret={secret} />
      <div className="grid gap-4 @4xl/page:grid-cols-3">
        {setup ? <Setup steps={setup} className={top} /> : <AskBox place={pools.length > 0 ? "pool" : "computers"} className={top} />}
        {paid ? <Money money={money} /> : null}

        {pools.length > 0 || computers.length > 0 ? (
          <>
            <Block
              title="Computers"
              className="@4xl/page:col-span-2"
              action={
                <Button variant="secondary" render={<a href="/dashboard/machines#add" />}>
                  Add computer
                </Button>
              }
            >
              {computers.length > 0 ? <ComputerTable computers={computers} /> : <Nothing title="No Computers">Optional. Members’ computers answer too.</Nothing>}
              {moreComputers ? (
                <Button variant="secondary" className="w-fit" render={<a href="/dashboard/machines" />}>
                  All computers
                </Button>
              ) : null}
            </Block>
            <Block
              title="Pools"
              action={
                <Button variant="secondary" render={<a href="/dashboard/pools#create-pool" />}>
                  New pool
                </Button>
              }
            >
              {pools.length > 0 ? <PoolItems pools={pools} /> : <Nothing title="No Pools">Create one or open an invite link.</Nothing>}
            </Block>
          </>
        ) : null}

        <Block
          id="keys"
          title="API Keys"
          intro="For Claude Code, Cursor, Open WebUI, any app that takes an OpenAI key."
          className="@4xl/page:col-span-2"
          action={
            <Button variant="secondary" render={<a href="/docs/coding-agents" />}>
              Set up app
            </Button>
          }
        >
          <div className="rounded-xl bg-background px-4 py-3">
            <CopyRow label="Base URL" text={baseUrl} />
          </div>
          {keys.length > 0 ? <KeyList keys={keys} pools={scopePools} /> : null}
        </Block>
        <Block title="New Key">
          <NewKey pools={pools} orgs={orgs} />
        </Block>
      </div>
    </AppLayout>
  );
}
