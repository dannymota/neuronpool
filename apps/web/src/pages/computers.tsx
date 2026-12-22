import { EllipsisVertical } from "lucide-react";
import { useState } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import type { Choice } from "@/components/key-list";
import { Block, Confirm, Nothing, Snippet, StateWord } from "@/components/kit";
import { SecretOnce, type SecretView } from "@/components/secret";
import { Logo } from "@/components/brand";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PostForm } from "@/components/post-form";
import { send, useAction } from "@/lib/action";

export type ComputerView = {
  id: string;
  name: string;
  about: string;
  os: string;
  models: string[];
  seen: string;
  state: { tone: "on" | "off" | "bad"; text: string };
  standing: string | null;
  pools: string[];
  selling: boolean;
  paused: boolean;
  removed: boolean;
};

export type ComputerList = { q: string; show: string; place: string; previous: string | null; next: string | null };

export type TokenView = { id: string; prefix: string; created: string; computers: string[] };
export type NeedView = { model: string; missed: number; ram: number | null };

export type ComputersProps = {
  user: AppUser;
  flash: Flash;
  secret: SecretView;
  sells: boolean;
  computers: ComputerView[];
  summary: string;
  list: ComputerList | null;
  tokens: TokenView[];
  orgs: Choice[];
  needs: NeedView[];
  install: { unix: string; windows: string; source: string };
};

function osLogo(os: string): string {
  return os === "macos" ? "apple" : os === "windows" ? "windows" : "linux";
}

function SellSwitch({ computer }: { computer: ComputerView }) {
  const { busy, run } = useAction();
  const [on, setOn] = useState(computer.selling);
  return (
    <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <Switch
        aria-label={`Sell idle compute on ${computer.name}`}
        checked={on}
        disabled={busy}
        onCheckedChange={(checked) => {
          const next = checked === true;
          setOn(next);
          void run(
            () =>
              send("POST", `/v1/hosts/${encodeURIComponent(computer.id)}/sell-idle`, { sell_idle: next }).catch((error: unknown) => {
                setOn(!next);
                throw error;
              }),
          );
        }}
      />
      {on ? <span>{computer.paused ? "Paused. Last answer unchecked. Retry within the hour." : "Selling"}</span> : null}
    </span>
  );
}

function RowMenu({ computer }: { computer: ComputerView }) {
  const { busy, run } = useAction();
  const [renaming, setRenaming] = useState(false);
  const [removing, setRemoving] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={`More for ${computer.name}`} />}>
          <EllipsisVertical />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onClick={() => setRenaming(true)}>Rename</DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onClick={() => setRemoving(true)}>
            Remove
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={renaming} onOpenChange={(open) => setRenaming(open)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle className="pr-10 text-lead font-bold">Rename Computer</DialogTitle>
          </DialogHeader>
          <form
            className="flex flex-col gap-6"
            onSubmit={(event) => {
              event.preventDefault();
              const name = String(new FormData(event.currentTarget).get("name") ?? "");
              void run(() => send("PATCH", `/v1/hosts/${encodeURIComponent(computer.id)}`, { name }));
            }}
          >
            <Field>
              <FieldLabel htmlFor={`name-${computer.id}`}>Name</FieldLabel>
              <Input id={`name-${computer.id}`} name="name" required maxLength={80} autoComplete="off" defaultValue={computer.name} />
            </Field>
            <Button type="submit" disabled={busy}>
              Save
            </Button>
          </form>
        </DialogContent>
      </Dialog>
      <Confirm shown={{ open: removing, onOpenChange: setRemoving }} title={`Remove ${computer.name}?`} confirm="Remove" act={() => send("POST", `/v1/hosts/${encodeURIComponent(computer.id)}/revoke`)}>
        Stops answering immediately, pools included. Can be added again.
      </Confirm>
    </>
  );
}

function ComputerTable({ computers, sells }: { computers: ComputerView[]; sells: boolean }) {
  const selling = sells || computers.some((computer) => computer.selling);
  return (
    <Table wide>
      <TableHeader>
        <TableRow>
          <TableHead>Computer</TableHead>
          <TableHead>State</TableHead>
          <TableHead>Models</TableHead>
          <TableHead>Pools</TableHead>
          {selling ? <TableHead>Sell Idle Compute</TableHead> : null}
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {computers.map((computer) => (
          <TableRow key={computer.id}>
            <TableCell className="whitespace-normal">
              <span className="flex items-start gap-3">
                <Logo name={osLogo(computer.os)} mono className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block font-bold [overflow-wrap:anywhere]">{computer.name}</span>
                  <span className="block font-normal text-muted-foreground">{computer.about}</span>
                </span>
              </span>
            </TableCell>
            <TableCell label="State" className="whitespace-normal">
              <StateWord tone={computer.state.tone}>{computer.state.text}</StateWord>
              {computer.state.tone === "on" ? null : <span className="block text-muted-foreground">{computer.seen}</span>}
              {computer.standing ? <span className="block">{computer.standing}</span> : null}
            </TableCell>
            <TableCell label="Models" className="whitespace-normal [overflow-wrap:anywhere]">
              {computer.models.length > 0 ? (
                computer.models.join(", ")
              ) : computer.removed ? (
                "None"
              ) : (
                <a className="link" href="/dashboard/models">
                  Add model
                </a>
              )}
            </TableCell>
            <TableCell label="Pools" className="whitespace-normal [overflow-wrap:anywhere]">{computer.pools.length > 0 ? computer.pools.join(", ") : "None"}</TableCell>
            {selling ? (
              <TableCell label="Sell idle compute" className="whitespace-normal">
                {computer.removed ? "Off" : <SellSwitch computer={computer} />}
              </TableCell>
            ) : null}
            <TableCell data-menu className="text-right">{computer.removed ? null : <RowMenu computer={computer} />}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

const namesOf = (names: string[]) => `${names.slice(0, 3).join(", ")}${names.length > 3 ? " and others" : ""}`;

function Finder({ list }: { list: ComputerList }) {
  return (
    <form method="get" action="/dashboard/machines" role="search" className="flex flex-col gap-2 @xl/page:flex-row">
      <Input name="q" type="search" defaultValue={list.q} aria-label="Search computers" placeholder="Computer or model" autoComplete="off" className="sm:max-w-sm" />
      <NativeSelect name="show" aria-label="Show" defaultValue={list.show} className="w-full @xl/page:w-44 [&>select]:w-full">
        <NativeSelectOption value="">All</NativeSelectOption>
        <NativeSelectOption value="online">Online</NativeSelectOption>
        <NativeSelectOption value="offline">Offline</NativeSelectOption>
        <NativeSelectOption value="paused">Paused</NativeSelectOption>
        <NativeSelectOption value="removed">Removed</NativeSelectOption>
      </NativeSelect>
      <Button type="submit" variant="secondary">
        Search
      </Button>
    </form>
  );
}

function Pages({ list }: { list: ComputerList }) {
  if (!list.place) return null;
  return (
    <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-3">
      <Button variant="secondary" disabled={!list.previous} render={list.previous ? <a href={list.previous} rel="prev" /> : undefined}>
        Previous
      </Button>
      <p className="text-muted-foreground">{list.place}</p>
      <Button variant="secondary" disabled={!list.next} render={list.next ? <a href={list.next} rel="next" /> : undefined}>
        Next
      </Button>
    </nav>
  );
}

export default function Computers({ user, flash, secret, sells, computers, summary, list, tokens, orgs, needs, install }: ComputersProps) {
  const shared = computers.length > 0 || list !== null;
  const selling = sells || computers.some((computer) => computer.selling);
  return (
    <AppLayout
      user={user}
      place="computers"
      intro={shared ? [summary, selling ? "Selling uses idle time only, pools first." : ""].filter(Boolean).join(" ") : "Share one to answer for your pools."}
      flash={flash}
      action={
        shared ? (
          <Button variant="secondary" render={<a href="#add" />}>
            Add computer
          </Button>
        ) : null
      }
    >
      <SecretOnce secret={secret} />
      {shared ? (
        <div className="flex flex-col gap-4">
          {list ? <Finder list={list} /> : null}
          {computers.length > 0 ? (
            <ComputerTable computers={computers} sells={sells} />
          ) : (
            <Nothing
              title="No Matches"
              action={
                <Button variant="secondary" render={<a href="/dashboard/machines" />}>
                  Clear search
                </Button>
              }
            />
          )}
          {list ? <Pages list={list} /> : null}
        </div>
      ) : null}

      <div className="grid gap-4 @4xl/page:grid-cols-2">
        <Block id="add" title="Add Computer" intro="Run on the computer to share, then enter its code here." className="content-start">
          <div className="flex flex-col gap-4 px-2 pb-2">
            <Tabs defaultValue="unix">
              <TabsList>
                <TabsTrigger value="unix">Mac or Linux</TabsTrigger>
                <TabsTrigger value="windows">Windows</TabsTrigger>
              </TabsList>
              <TabsContent value="unix">
                <Snippet on="mist" label="Paste into Terminal" text={install.unix} />
              </TabsContent>
              <TabsContent value="windows">
                <Snippet on="mist" label="Paste into PowerShell" text={install.windows} />
              </TabsContent>
            </Tabs>
            <Button size="lg" className="w-fit" render={<a href="/device" />}>
              Enter code
            </Button>
          </div>
        </Block>
        <Block title="More Setup Options">
          <Accordion className="flex flex-col gap-2">
            <AccordionItem value="hours">
              <AccordionTrigger>Sharing hours</AccordionTrigger>
              <AccordionContent className="flex flex-col gap-3">
                <p>Run on that computer. Example: weeknights, and only while nobody uses it.</p>
                <Snippet text={'neuronpool schedule add "mon-fri 22:00-08:00"\nneuronpool away on'} />
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="token">
              <AccordionTrigger>Computer without a screen</AccordionTrigger>
              <AccordionContent className="flex flex-col gap-4">
                <p>Create a sign-in key, then run “neuronpool login --token” with it on that computer.</p>
                <PostForm action="/host-tokens" className="flex flex-col gap-2 @xl/page:flex-row">
                  {orgs.length > 0 ? (
                    <NativeSelect name="org_id" aria-label="Belongs to" className="@xl/page:w-64 *:bg-muted!">
                      <NativeSelectOption value="">Just me</NativeSelectOption>
                      {orgs.map((org) => (
                        <NativeSelectOption key={org.id} value={org.id}>
                          {org.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  ) : null}
                  <Button type="submit">
                    Create sign-in key
                  </Button>
                </PostForm>
                {tokens.length > 0 ? (
                  <ul className="flex flex-col gap-2">
                    {tokens.map((token) => (
                      <li key={token.id} className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted px-4 py-2">
                        <span className="min-w-0 [overflow-wrap:anywhere]">
                          <span className="font-bold">{token.computers.length > 0 ? namesOf(token.computers) : token.prefix}</span>
                          <span className="text-muted-foreground"> made {token.created}</span>
                        </span>
                        <Confirm
                          trigger={<Button variant="ghost" aria-label={`Delete key ${token.computers.length > 0 ? namesOf(token.computers) : token.prefix}`}>Delete</Button>}
                          title="Delete this sign-in key?"
                          confirm="Delete key"
                          act={() => send("DELETE", `/v1/host-tokens/${encodeURIComponent(token.id)}`)}
                        >
                          Computers signed in with it stop immediately.
                        </Confirm>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </AccordionContent>
            </AccordionItem>
            <AccordionItem value="source">
              <AccordionTrigger>Run from source</AccordionTrigger>
              <AccordionContent className="flex flex-col gap-3">
                <p>Needs Node 22+ and git.</p>
                <Snippet text={install.source} />
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </Block>
      </div>

      {needs.length > 0 ? (
        <Block title="Models in Demand" intro="Runs on your computer. None online has them.">
          <ul className="grid gap-2 @xl/page:grid-cols-2">
            {needs.map((need) => (
              <li key={need.model} className="rounded-xl bg-background px-4 py-4">
                <p className="font-bold">{need.model}</p>
                <p className="text-muted-foreground">
                  {need.missed} {need.missed === 1 ? "request" : "requests"} unanswered{need.ram ? `. Needs ${need.ram} GB of memory` : ""}
                </p>
              </li>
            ))}
          </ul>
        </Block>
      ) : null}
    </AppLayout>
  );
}
