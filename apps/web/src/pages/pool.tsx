import { EllipsisVertical, Link2 } from "lucide-react";
import { type FormEvent, useState } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { Block, Confirm, CopyButton, CopyRow, Nothing, StateWord, Topic } from "@/components/kit";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PostForm } from "@/components/post-form";
import { send, useAction } from "@/lib/action";

export type MemberView = { id: string; email: string; role: string; roleCode: string; joined: string; used: string; me: boolean; canRemove: boolean; canChangeRole: boolean };
export type PoolComputerView = { id: string; name: string; owner: string; about: string; models: string[]; used: string; canRemove: boolean; state: { tone: "on" | "off" | "bad"; text: string } };
export type InviteView = { id: string; url: string; role: string; used: string; ends: string; by: string };

export type PoolProps = {
  user: AppUser;
  flash: Flash;
  pool: { id: string; name: string; role: string; isOwner: boolean; canManage: boolean; ofOrganization: boolean; fallback: boolean; spendsCredits: boolean; memberLimit: number | null; shareEarnings: boolean };
  members: MemberView[];
  computers: PoolComputerView[];
  attachable: { id: string; name: string }[];
  invites: InviteView[];
  quota: { used: string; limit: string; percent: number; low: boolean; out: boolean } | null;
  baseUrl: string;
  models: { id: string; name: string }[];
  keyPrefix: string | null;
  limitsHref: string;
  selfHostHref: string;
};

function api(pool: PoolProps["pool"], rest = ""): string {
  return `/v1/pools/${encodeURIComponent(pool.id)}${rest}`;
}

const COMPUTERS_SHOWN = 10;

function Invite({ pool, invites }: Pick<PoolProps, "pool" | "invites">) {
  const { busy, run } = useAction();
  const open = invites.find((invite) => invite.role === "Member");
  return (
    <Block title="Invite People" intro={pool.ofOrganization ? "For people in your organization." : "Anyone with the link can join."}>
      <div className="flex flex-col gap-2 px-2 pb-2">
        {open ? (
          <>
            <p className="rounded-lg bg-background px-4 py-3 [overflow-wrap:anywhere]">{open.url}</p>
            <div className="flex flex-wrap gap-2">
              <CopyButton text={open.url} label="Copy link" className="flex-auto whitespace-nowrap" />
              <Button variant="secondary" className="flex-auto whitespace-nowrap" render={<a href="#links" />}>
                All links
              </Button>
            </div>
          </>
        ) : (
          <Button variant="secondary" disabled={busy} onClick={() => void run(() => send("POST", api(pool, "/invites"), { role: "member" }))}>
            <Link2 />
            Create link
          </Button>
        )}
      </div>
    </Block>
  );
}

function ComputerRow({ pool, computer }: { pool: PoolProps["pool"]; computer: PoolComputerView }) {
  const mine = computer.owner === "you";
  return (
    <TableRow>
      <TableCell className="whitespace-normal">
        <span className="block font-bold [overflow-wrap:anywhere]">{computer.name}</span>
        <span className="block font-normal text-muted-foreground [overflow-wrap:anywhere]">
          {computer.about}, shared by {computer.owner}
        </span>
      </TableCell>
      <TableCell label="Models" className="whitespace-normal [overflow-wrap:anywhere]">
        {computer.models.length > 0 ? computer.models.join(", ") : "None"}
        {computer.used ? <span className="block text-muted-foreground">{computer.used}</span> : null}
      </TableCell>
      <TableCell label="State">
        <StateWord tone={computer.state.tone}>{computer.state.text}</StateWord>
      </TableCell>
      <TableCell className="text-right">
        {computer.canRemove ? (
          <Confirm
            trigger={<Button variant="ghost" aria-label={mine ? `Stop sharing ${computer.name}` : `Remove ${computer.name}`}>{mine ? "Stop sharing" : "Remove"}</Button>}
            title={mine ? `Stop sharing ${computer.name} here?` : `Remove ${computer.name}?`}
            confirm={mine ? "Stop sharing" : "Remove"}
            act={() => send("DELETE", api(pool, `/hosts/${encodeURIComponent(computer.id)}`))}
          >
            Stops answering this pool immediately. {mine ? "Share again anytime." : "Its owner can share it again while a member."}
          </Confirm>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

function RoleMenu({ pool, member }: { pool: PoolProps["pool"]; member: MemberView }) {
  const { busy, run } = useAction();
  const [handingOver, setHandingOver] = useState(false);
  const next = member.roleCode === "admin" ? "member" : "admin";
  const become = (role: string) => send("PATCH", api(pool, `/members/${encodeURIComponent(member.id)}`), { role });
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={`More for ${member.email}`} />}>
          <EllipsisVertical />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem disabled={busy} onClick={() => void run(() => become(next))}>
            {next === "admin" ? "Make admin" : "Make member"}
          </DropdownMenuItem>
          {pool.isOwner ? <DropdownMenuItem onClick={() => setHandingOver(true)}>Transfer ownership</DropdownMenuItem> : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <Confirm shown={{ open: handingOver, onOpenChange: setHandingOver }} title={`Transfer ${pool.name} to ${member.email}?`} confirm="Transfer" act={() => become("owner")}>
        They control membership. You become an admin. Only they can transfer it back.
      </Confirm>
    </>
  );
}

function People({ pool, members }: Pick<PoolProps, "pool" | "members">) {
  return (
    <ItemGroup className="gap-2">
      {members.map((member) => (
        <Item key={member.id} role="listitem" className="bg-background px-4">
          <ItemMedia>
            <Avatar className="size-10 after:hidden">
              <AvatarFallback className="bg-accent font-bold text-signal">{member.email.slice(0, 1).toUpperCase()}</AvatarFallback>
            </Avatar>
          </ItemMedia>
          <ItemContent className="basis-44 gap-0">
            <ItemTitle>{member.me ? `${member.email} (you)` : member.email}</ItemTitle>
            <ItemDescription>
              {member.role}, joined {member.joined}
              {member.used ? `. ${member.used}` : ""}
            </ItemDescription>
          </ItemContent>
          {member.canRemove || member.canChangeRole ? (
            <ItemActions className="ml-auto gap-1">
              {member.canRemove ? (
                <Confirm
                  trigger={<Button variant="ghost">{member.me ? "Leave" : "Remove"}</Button>}
                  title={member.me ? `Leave ${pool.name}?` : `Remove ${member.email}?`}
                  confirm={member.me ? "Leave" : "Remove"}
                  act={() => send("DELETE", api(pool, `/members/${encodeURIComponent(member.id)}`))}
                  done={() => (member.me ? location.assign("/dashboard/pools") : location.reload())}
                >
                  {member.me ? "Access to its computers ends immediately. Yours stop answering it. Rejoining needs a new link." : "Access to pool computers ends immediately. Theirs stop answering it."}
                </Confirm>
              ) : null}
              {member.canChangeRole ? <RoleMenu pool={pool} member={member} /> : null}
            </ItemActions>
          ) : null}
        </Item>
      ))}
    </ItemGroup>
  );
}

function AttachForm({ pool, attachable }: Pick<PoolProps, "pool" | "attachable">) {
  const { busy, run } = useAction();
  const [host, setHost] = useState(attachable[0]?.id ?? "");
  return (
    <form
      className="flex flex-wrap items-end gap-2 px-2 pb-2"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void run(() => send("POST", api(pool, "/hosts"), { host_id: host }));
      }}
    >
      <Field className="flex-1 basis-40">
        <FieldLabel htmlFor="attach-host">Share a computer</FieldLabel>
        <NativeSelect id="attach-host" value={host} onChange={(event) => setHost(event.target.value)} className="w-full">
          {attachable.map((item) => (
            <NativeSelectOption key={item.id} value={item.id}>
              {item.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <Button type="submit" variant="secondary" disabled={busy}>
        Share
      </Button>
    </form>
  );
}

function PoolKey({ pool, keyPrefix, baseUrl, models }: Pick<PoolProps, "pool" | "keyPrefix" | "baseUrl" | "models">) {
  const { busy, run } = useAction();
  const [picked, setPicked] = useState(models[0]?.id ?? "");
  const [minted, setMinted] = useState("");
  return (
    <div className="flex flex-col gap-5 px-2 pb-2">
      <CopyRow label="Base URL" text={baseUrl} />
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-40">
          <p className="font-bold">Key</p>
          <p className="text-muted-foreground [overflow-wrap:anywhere]" aria-live="polite">
            {minted || (keyPrefix ? `Current key: ${keyPrefix}` : "This pool only. Free.")}
          </p>
        </div>
        {minted ? (
          <CopyButton text={minted} variant="default" />
        ) : (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              let made = "";
              void run(
                async () => {
                  made = String((await send("POST", "/v1/api-keys", { name: pool.name, pool_id: pool.id })).key ?? "");
                },
                () => setMinted(made),
              );
            }}
          >
            {keyPrefix ? "Create another" : "Create key"}
          </Button>
        )}
      </div>
      {minted ? <p>Copy now. Shown once.</p> : null}
      {models.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0 flex-1 basis-40">
            <p className="font-bold">Model</p>
            <p className="text-muted-foreground [overflow-wrap:anywhere]">{picked}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {models.length > 1 ? (
              <NativeSelect aria-label="Model" value={picked} onChange={(event) => setPicked(event.target.value)} className="[&>select]:bg-background">
                {models.map((model) => (
                  <NativeSelectOption key={model.id} value={model.id}>
                    {model.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ) : null}
            <CopyButton text={picked} />
          </div>
        </div>
      ) : null}
    </div>
  );
}

function NewLink({ pool }: { pool: PoolProps["pool"] }) {
  const { busy, run } = useAction();
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="secondary" />}>New link</DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="text-lead font-bold">New Invite Link</DialogTitle>
          <DialogDescription>Leave empty for no limits.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            const uses = Number(form.get("max_uses") || 0);
            const hours = Number(form.get("expires_in_hours") || 0);
            void run(() => send("POST", api(pool, "/invites"), { role: form.get("role"), ...(uses ? { max_uses: uses } : {}), ...(hours ? { expires_in_hours: hours } : {}) }));
          }}
        >
          <FieldGroup className="gap-5">
            <Field>
              <FieldLabel htmlFor="invite-role">Role</FieldLabel>
              <NativeSelect id="invite-role" name="role" className="w-full">
                <NativeSelectOption value="member">Member</NativeSelectOption>
                <NativeSelectOption value="admin">Admin, manages people</NativeSelectOption>
              </NativeSelect>
            </Field>
            <div className="grid gap-5 @xl/page:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="invite-max">Max people</FieldLabel>
                <Input id="invite-max" name="max_uses" type="number" min="1" placeholder="No limit" />
              </Field>
              <Field>
                <FieldLabel htmlFor="invite-hours">Expires after, hours</FieldLabel>
                <Input id="invite-hours" name="expires_in_hours" type="number" min="1" max="87600" placeholder="Never" />
              </Field>
            </div>
          </FieldGroup>
          <Button type="submit" size="lg" disabled={busy}>
            Create link
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function Links({ pool, invites }: Pick<PoolProps, "pool" | "invites">) {
  return (
    <Block id="links" title="Invite Links" action={<NewLink pool={pool} />}>
      <ItemGroup className="gap-2">
        {invites.map((invite) => (
          <Item key={invite.id} role="listitem" className="bg-background px-4">
            <ItemContent className="basis-72 gap-0">
              <ItemTitle>{invite.url}</ItemTitle>
              <ItemDescription>
                Joins as {invite.role.toLowerCase()}. {invite.used}. {invite.ends}. Created by {invite.by}.
              </ItemDescription>
            </ItemContent>
            <div className="-ml-4 flex flex-wrap gap-1 sm:ml-0">
              <CopyButton text={invite.url} variant="ghost" />
              <Confirm
                trigger={<Button variant="ghost">Turn off</Button>}
                title="Turn off link?"
                confirm="Turn off"
                act={() => send("DELETE", api(pool, `/invites/${encodeURIComponent(invite.id)}`))}
              >
                No new joins. Current members stay.
              </Confirm>
            </div>
          </Item>
        ))}
      </ItemGroup>
    </Block>
  );
}

function Rename({ pool }: { pool: PoolProps["pool"] }) {
  const { busy, run } = useAction();
  const [name, setName] = useState(pool.name);
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void run(() => send("PATCH", api(pool), { name }), () => {
          location.search = "flash=name_saved";
        });
      }}
    >
      <Field className="flex-1 basis-40">
        <FieldLabel htmlFor="pool-rename">Pool name</FieldLabel>
        <Input id="pool-rename" required maxLength={80} autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} className="bg-background" />
      </Field>
      <Button type="submit" variant="secondary" disabled={busy || name.trim() === pool.name}>
        Save
      </Button>
    </form>
  );
}

function MemberLimit({ pool }: { pool: PoolProps["pool"] }) {
  const { busy, run } = useAction();
  const first = pool.memberLimit === null ? "" : String(pool.memberLimit);
  const [most, setMost] = useState(first);
  return (
    <form
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event: FormEvent) => {
        event.preventDefault();
        void run(() => send("PATCH", api(pool), { member_daily_tokens: most ? Number(most) : null }), () => {
          location.search = "flash=member_limit_saved";
        });
      }}
    >
      <Field className="flex-1 basis-40">
        <FieldLabel htmlFor="pool-member-limit">Daily tokens per member</FieldLabel>
        <Input id="pool-member-limit" type="number" inputMode="numeric" min={1000} max={1_000_000_000} step={1} placeholder="No limit" autoComplete="off" value={most} onChange={(event) => setMost(event.target.value)} className="bg-background" />
      </Field>
      <Button type="submit" variant="secondary" disabled={busy || most === first}>
        Save
      </Button>
    </form>
  );
}

function FallbackSwitch({ pool }: { pool: PoolProps["pool"] }) {
  const { busy, run } = useAction();
  return (
    <Field orientation="horizontal" className="items-center">
      <FieldContent>
        <FieldLabel htmlFor="pool-fallback">Use network when busy</FieldLabel>
        <FieldDescription>Each member chooses whether to spend credits.</FieldDescription>
      </FieldContent>
      <Switch
        id="pool-fallback"
        checked={pool.fallback}
        disabled={busy || !pool.canManage}
        onCheckedChange={(checked) =>
          void run(() => send("PATCH", api(pool), { allow_public_spend: checked === true }), () => {
            location.search = checked === true ? "flash=public_spend_on" : "flash=public_spend_off";
          })
        }
      />
    </Field>
  );
}

function OwnCreditsSwitch({ pool }: { pool: PoolProps["pool"] }) {
  const { busy, run } = useAction();
  return (
    <Field orientation="horizontal" className="items-center">
      <FieldContent>
        <FieldLabel htmlFor="pool-own-credits">Spend my credits</FieldLabel>
        <FieldDescription>Pays for my requests on the network when the pool can’t answer.</FieldDescription>
      </FieldContent>
      <Switch
        id="pool-own-credits"
        checked={pool.spendsCredits}
        disabled={busy}
        onCheckedChange={(checked) =>
          void run(() => send("PUT", api(pool, "/my-credits"), { spend: checked === true }), () => {
            location.search = checked === true ? "flash=own_credits_on" : "flash=own_credits_off";
          })
        }
      />
    </Field>
  );
}

function SplitForm({ pool }: { pool: PoolProps["pool"] }) {
  return (
    <PostForm action={`/pools/${pool.id}/split-mode`} className="flex flex-wrap items-center justify-between gap-4">
      <FieldContent className="min-w-0 grow basis-48">
        <p className="font-bold">Network earnings</p>
        <FieldDescription>{pool.shareEarnings ? "Split among computer owners by answers in the last 7 days." : "Each owner keeps their computer’s earnings."}</FieldDescription>
      </FieldContent>
      <input type="hidden" name="split_mode" value={pool.shareEarnings ? "host_owner" : "pro_rata_tokens"} />
      <Button type="submit" variant="secondary">
        {pool.shareEarnings ? "Owners keep own" : "Split by work"}
      </Button>
    </PostForm>
  );
}

function ExportButton({ pool }: { pool: PoolProps["pool"] }) {
  const { busy, run } = useAction();
  const [done, setDone] = useState(false);
  return (
    <div className="flex flex-col items-start gap-4">
      <p>Download members, computers and settings, then import on the other server. Keys excluded.</p>
      <Button
        variant="secondary"
        disabled={busy && !done}
        onClick={() =>
          void run(
            async () => {
              const bundle = await send("GET", api(pool, "/export"));
              const link = document.createElement("a");
              link.href = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: "application/json" }));
              link.download = "neuronpool-pool.json";
              link.click();
              URL.revokeObjectURL(link.href);
            },
            () => setDone(true),
          )
        }
      >
        Download
      </Button>
    </div>
  );
}

export default function Pool({ user, flash, pool, members, computers, attachable, invites, quota, baseUrl, models, keyPrefix, limitsHref, selfHostHref }: PoolProps) {
  const [all, setAll] = useState(false);
  const listed = all ? computers : computers.slice(0, COMPUTERS_SHOWN);
  return (
    <AppLayout
      user={user}
      place="pools"
      name={pool.name}
      intro={pool.isOwner ? "Role: owner." : pool.canManage ? "Role: admin." : "Role: member."}
      flash={flash}
      action={
        <Button size="lg" render={<a href={`/playground?pool=${pool.id}`} />}>
          Ask pool
        </Button>
      }
    >
      <div className="grid gap-4 @4xl/page:grid-cols-3">
        <div className="grid min-w-0 content-start gap-4 @4xl/page:order-last">
          {pool.canManage ? <Invite pool={pool} invites={invites} /> : null}
          <Block title="Connect Apps" intro="For any app that takes an OpenAI key.">
            <PoolKey pool={pool} keyPrefix={keyPrefix} baseUrl={baseUrl} models={models} />
          </Block>
          {quota ? (
            <Block title={quota.out ? "Daily Limit Reached" : "Usage Today"}>
              <div className="flex flex-col gap-3 px-2 pb-2">
                <p>
                  <span className="font-bold">{quota.used}</span> of {quota.limit} tokens used.
                </p>
                <Progress value={quota.percent} aria-label="Pool usage today" />
                <p className="text-muted-foreground">
                  Resets at midnight UTC.{" "}
                  {quota.low || quota.out ? (
                    <>
                      Busy pools can{" "}
                      <a className="link" href={selfHostHref}>
                        run their own server
                      </a>
                      .
                    </>
                  ) : (
                    <a className="link" href={limitsHref}>
                      Limits
                    </a>
                  )}
                </p>
              </div>
            </Block>
          ) : null}
        </div>
        <div className="grid min-w-0 content-start gap-4 @4xl/page:col-span-2">
          <Block
            title="Computers"
            action={
              attachable.length === 0 ? (
                <Button variant="secondary" render={<a href="/dashboard/machines#add" />}>
                  Add computer
                </Button>
              ) : null
            }
          >
            {computers.length === 0 ? (
              <Nothing title="No Computers">Share one to start answering.</Nothing>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Computer</TableHead>
                    <TableHead>Models</TableHead>
                    <TableHead>State</TableHead>
                    <TableHead>
                      <span className="sr-only">Actions</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {listed.map((computer) => (
                    <ComputerRow key={computer.id} pool={pool} computer={computer} />
                  ))}
                </TableBody>
              </Table>
            )}
            {listed.length < computers.length ? (
              <Button variant="secondary" className="w-fit" onClick={() => setAll(true)}>
                Show all {computers.length.toLocaleString("en-US")}
              </Button>
            ) : null}
            {attachable.length > 0 ? <AttachForm pool={pool} attachable={attachable} /> : null}
          </Block>
          <Block title="People">
            <People pool={pool} members={members} />
          </Block>
          {pool.canManage && invites.length > 0 ? <Links pool={pool} invites={invites} /> : null}
        </div>
      </div>

      <Topic title="Pool Settings">
        {pool.canManage ? <Rename pool={pool} /> : null}
        {pool.canManage ? <MemberLimit pool={pool} /> : null}
        <FallbackSwitch pool={pool} />
        {pool.fallback ? <OwnCreditsSwitch pool={pool} /> : null}
        {pool.isOwner ? <SplitForm pool={pool} /> : null}
        {pool.canManage ? (
          <Accordion className="flex flex-col gap-2">
            <AccordionItem value="move">
              <AccordionTrigger>Move to another server</AccordionTrigger>
              <AccordionContent>
                <ExportButton pool={pool} />
              </AccordionContent>
            </AccordionItem>
            {pool.isOwner ? (
              <AccordionItem value="delete">
                <AccordionTrigger>Delete pool</AccordionTrigger>
                <AccordionContent className="flex flex-col items-start gap-4">
                  <p>Ends all access and links. Computers stay on their owners’ accounts.</p>
                  <Confirm
                    trigger={<Button variant="destructive">Delete pool</Button>}
                    title={`Delete ${pool.name}?`}
                    confirm="Delete pool"
                    act={() => send("DELETE", api(pool))}
                    done={() => location.assign("/dashboard/pools?flash=pool_deleted")}
                  >
                    Can’t be undone.
                  </Confirm>
                </AccordionContent>
              </AccordionItem>
            ) : null}
          </Accordion>
        ) : null}
      </Topic>
    </AppLayout>
  );
}
