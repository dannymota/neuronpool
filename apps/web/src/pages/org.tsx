import { cn } from "cn";
import { ChevronDown, EllipsisVertical } from "lucide-react";
import { type ReactNode, useState } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { CopyButton, Facts, Figure, Nothing, Panel, Section, StateWord } from "@/components/kit";
import { PolicyForm, type PolicyDoc } from "@/components/policy-form";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldContent, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemTitle } from "@/components/ui/item";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { PostForm } from "@/components/post-form";

type Option = { value: string; label: string };

export type OrgMemberView = { id: string; email: string; role: string; joined: string; me: boolean; roles: Option[]; canRemove: boolean };
export type OrgModelView = { id: string; context: string; visibility: string; weights: string };
export type OrgEventView = { id: string; when: string; what: string; code: string; who: string; whoId: string; target: string; targetId: string };

export type OrgView =
  | { kind: "create"; regions: Option[] }
  | { kind: "none" }
  | { kind: "settings"; name: string; slug: string; created: string; region: string; regions: Option[]; countries: string; poolOnly: boolean; orgs: { href: string; name: string; current: boolean }[] }
  | { kind: "members"; members: OrgMemberView[]; inviteRoles: Option[] }
  | {
      kind: "sso";
      saved: boolean;
      type: "oidc" | "saml";
      domain: string;
      verified: boolean;
      pending: { domain: string; name: string; value: string } | null;
      enforced: boolean;
      issuer: string;
      clientId: string;
      hasSecret: boolean;
      hasCert: boolean;
      testHref: string;
      metadataHref: string;
    }
  | { kind: "scim"; configured: boolean; prefix: string | null; created: string | null; token: string | null }
  | { kind: "edr"; providers: Option[]; provider: string; minScore: number; configured: boolean; result: { ok: boolean; text: string } | null }
  | {
      kind: "policy";
      doc: PolicyDoc;
      prior: string;
      draft: string | null;
      updated: string | null;
      models: string[];
      managed: boolean;
      history: { id: string; when: string; who: string }[];
      historyHidden: boolean;
      change: { before: string; after: string } | null;
    }
  | { kind: "models"; models: OrgModelView[] }
  | { kind: "audit"; hidden: true }
  | {
      kind: "audit";
      hidden: false;
      events: OrgEventView[];
      older: string | null;
      newest: string | null;
      actions: { value: string; label: string }[];
      intact: { ok: boolean; text: string } | null;
      filters: { action: string; actor: string; limit: string };
      exports: { csv: string; jsonl: string };
    }
  | { kind: "pilot"; computers: string; computersNote: string; tokens: string; tokensNote: string; inside: string; insideNote: string; saved: string; savedNote: string; prices: { field: string; label: string; note: string; value: string }[] };

export type OrgProps = {
  user: AppUser;
  flash: Flash;
  org: { id: string; name: string } | null;
  role: string | null;
  canManage: boolean;
  tabs: { href: string; label: string; current: boolean }[];
  view: OrgView;
};

function Menu({ tabs }: Pick<OrgProps, "tabs">) {
  const here = tabs.find((tab) => tab.current);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="secondary" className="w-full justify-between @4xl/page:hidden" />}>
          {here?.label}
          <ChevronDown aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="*:min-h-11 *:px-3">
          {tabs.map((tab) => (
            <DropdownMenuItem key={tab.href} className={tab.current ? "font-bold" : undefined} render={<a href={tab.href} aria-current={tab.current ? "page" : undefined} />}>
              {tab.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <nav aria-label="Organization" className="hidden flex-col gap-1 @4xl/page:flex">
        {tabs.map((tab) => (
          <Button key={tab.href} variant={tab.current ? "secondary" : "ghost"} className={cn("justify-start", !tab.current && "font-normal")} render={<a href={tab.href} aria-current={tab.current ? "page" : undefined} />}>
            {tab.label}
          </Button>
        ))}
      </nav>
    </>
  );
}

function Pick({ id, name, options, value, disabled, onChange }: { id: string; name?: string; options: Option[]; value?: string; disabled?: boolean; onChange?: (value: string) => void }) {
  return (
    <NativeSelect
      id={id}
      name={name}
      disabled={disabled}
      className="w-full"
      {...(onChange ? { value, onChange: (event: { target: { value: string } }) => onChange(event.target.value) } : { defaultValue: value })}
    >
      {options.map((option) => (
        <NativeSelectOption key={option.value} value={option.value}>
          {option.label}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

function SwitchField({ name, label, text, on, disabled }: { name: string; label: string; text: string; on: boolean; disabled?: boolean }) {
  return (
    <Field orientation="horizontal" className="items-center sm:col-span-2">
      <FieldContent>
        <FieldLabel htmlFor={name}>{label}</FieldLabel>
        <FieldDescription>{text}</FieldDescription>
      </FieldContent>
      <Switch id={name} name={name} value="1" defaultChecked={on} disabled={disabled} />
    </Field>
  );
}

function Create({ regions }: { regions: Option[] }) {
  return (
    <Section title="Create Organization" intro="Company sign-in, rules and records.">
      <Panel>
        <PostForm action="/org/settings">
          <FieldGroup className="grid gap-6 @xl/page:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="name">Name</FieldLabel>
              <Input id="name" name="name" required autoComplete="organization" placeholder="Acme" className="bg-background" />
            </Field>
            <Field>
              <FieldLabel htmlFor="region">Request region</FieldLabel>
              <Pick id="region" name="region" options={regions} value="" />
            </Field>
            <SwitchField name="strict_pool" label="Own computers only" text="Requests stay in organization pools." on={false} />
            <Button type="submit" size="lg" className="w-fit sm:col-span-2">
              Create organization
            </Button>
          </FieldGroup>
        </PostForm>
      </Panel>
    </Section>
  );
}

function SettingsView({ org, canManage, view }: { org: { id: string }; canManage: boolean; view: Extract<OrgView, { kind: "settings" }> }) {
  return (
    <>
      {view.orgs.length > 1 ? (
        <Field className="max-w-sm">
          <FieldLabel htmlFor="org-switch">Organization</FieldLabel>
          <Pick
            id="org-switch"
            options={view.orgs.map((item) => ({ value: item.href, label: item.name }))}
            value={view.orgs.find((item) => item.current)?.href}
            onChange={(href) => location.assign(href)}
          />
        </Field>
      ) : null}
      <Panel>
        <PostForm action="/org/settings">
          <input type="hidden" name="org" value={org.id} />
          <input type="hidden" name="slug" value={view.slug} />
          <FieldGroup className="grid gap-6 @xl/page:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="name">Name</FieldLabel>
              <Input id="name" name="name" required defaultValue={view.name} disabled={!canManage} className="bg-background" />
            </Field>
            <Field>
              <FieldLabel htmlFor="region">Request region</FieldLabel>
              <Pick id="region" name="region" options={view.regions} value={view.region} disabled={!canManage} />
            </Field>
            <Field>
              <FieldLabel htmlFor="allowed_countries">Allowed countries</FieldLabel>
              <Input
                id="allowed_countries"
                name="allowed_countries"
                defaultValue={view.countries}
                placeholder="DE, FR, NL"
                autoComplete="off"
                spellCheck={false}
                disabled={!canManage}
                className="bg-background"
              />
              <FieldDescription>Two-letter codes. Overrides the choice above.</FieldDescription>
            </Field>
            <SwitchField name="strict_pool" label="Own computers only" text="Requests stay in organization pools." on={view.poolOnly} disabled={!canManage} />
            {canManage ? (
              <Button type="submit" className="w-fit sm:col-span-2">
                Save
              </Button>
            ) : null}
          </FieldGroup>
        </PostForm>
      </Panel>
      <Facts
        rows={[
          { label: "Sign-in link name", value: view.slug },
          { label: "Created", value: view.created },
        ]}
      />
    </>
  );
}

function MemberRow({ org, member }: { org: { id: string; name: string }; member: OrgMemberView }) {
  const [removing, setRemoving] = useState(false);
  return (
    <Item role="listitem" className="flex-nowrap bg-muted">
      <ItemContent className="min-w-0 gap-0">
        <ItemTitle className="[overflow-wrap:anywhere]">{member.me ? `${member.email} (you)` : member.email}</ItemTitle>
        <ItemDescription>
          {member.role}, joined {member.joined}
        </ItemDescription>
      </ItemContent>
      {member.canRemove || member.roles.length > 0 ? (
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={`Change ${member.email}`} />}>
            <EllipsisVertical />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            {member.roles.map((role) => (
              <DropdownMenuItem
                key={role.value}
                onClick={() => (document.getElementById(`role-${member.id}-${role.value}`) as HTMLFormElement | null)?.submit()}
              >
                Make {role.label.toLowerCase()}
              </DropdownMenuItem>
            ))}
            {member.canRemove ? (
              <DropdownMenuItem variant="destructive" onClick={() => setRemoving(true)}>
                {member.me ? "Leave" : "Remove"}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {member.roles.map((role) => (
        <PostForm key={role.value} id={`role-${member.id}-${role.value}`} action="/org/members" hidden>
          <input type="hidden" name="org" value={org.id} />
          <input type="hidden" name="intent" value="role" />
          <input type="hidden" name="account_id" value={member.id} />
          <input type="hidden" name="role" value={role.value} />
        </PostForm>
      ))}
      <AlertDialog open={removing} onOpenChange={(open) => setRemoving(open)}>
        <AlertDialogContent className="data-[size=default]:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-lead font-bold">{member.me ? `Leave ${org.name}?` : `Remove ${member.email}?`}</AlertDialogTitle>
            <AlertDialogDescription>{member.me ? "Access ends until an admin adds you back." : "Access ends until someone adds them back."}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="grid gap-2 min-[22rem]:grid-cols-2">
            <AlertDialogCancel variant="secondary">Cancel</AlertDialogCancel>
            <PostForm action="/org/members" className="contents">
              <input type="hidden" name="org" value={org.id} />
              <input type="hidden" name="intent" value="remove" />
              <input type="hidden" name="account_id" value={member.id} />
              <Button type="submit" variant="destructive">
                {member.me ? "Leave" : "Remove"}
              </Button>
            </PostForm>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Item>
  );
}

function MembersView({ org, canManage, view }: { org: { id: string; name: string }; canManage: boolean; view: Extract<OrgView, { kind: "members" }> }) {
  return (
    <>
      {canManage ? (
        <Panel>
          <PostForm action="/org/members" className="flex flex-col gap-4 @xl/page:flex-row @xl/page:items-end">
            <input type="hidden" name="org" value={org.id} />
            <input type="hidden" name="intent" value="invite" />
            <Field className="flex-1">
              <FieldLabel htmlFor="email">Add by email</FieldLabel>
              <Input id="email" name="email" type="email" required autoComplete="off" placeholder="Existing account" className="bg-background" />
            </Field>
            <Field className="@xl/page:w-44">
              <FieldLabel htmlFor="role">Role</FieldLabel>
              <Pick id="role" name="role" options={view.inviteRoles} value="member" />
            </Field>
            <Button type="submit">
              Add
            </Button>
          </PostForm>
        </Panel>
      ) : null}
      <ItemGroup className="gap-2">
        {view.members.map((member) => (
          <MemberRow key={member.id} org={org} member={member} />
        ))}
      </ItemGroup>
    </>
  );
}

function SsoView({ org, canManage, view }: { org: { id: string }; canManage: boolean; view: Extract<OrgView, { kind: "sso" }> }) {
  const [type, setType] = useState<string>(view.type);
  const off = !canManage;
  return (
    <>
      {view.pending ? (
        <Section title={`Prove You Own ${view.pending.domain}`} intro="Add this TXT record to your domain’s DNS, then check it. Allow a few minutes.">
          <Panel className="flex flex-col gap-5">
            {[
              { label: "Name", value: view.pending.name },
              { label: "Value", value: view.pending.value },
            ].map((row) => (
              <div key={row.label} className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1 basis-40">
                  <p className="font-bold">{row.label}</p>
                  <p className="text-muted-foreground [overflow-wrap:anywhere]">{row.value}</p>
                </div>
                <CopyButton text={row.value} />
              </div>
            ))}
            {canManage ? (
              <PostForm action="/org/sso/verify-domain">
                <input type="hidden" name="org" value={org.id} />
                <Button type="submit">Check record</Button>
              </PostForm>
            ) : null}
          </Panel>
        </Section>
      ) : null}
      <Section
        title="Company Sign-In"
        intro="Sign in with work accounts: Okta, Microsoft Entra, Google, any OIDC or SAML provider."
        action={
          view.saved ? (
            <Button variant="secondary" render={<a href={view.testHref} />}>
              Test
            </Button>
          ) : undefined
        }
      >
        <Panel>
          <PostForm action="/org/sso">
            <input type="hidden" name="org" value={org.id} />
            <FieldGroup className="grid gap-6 @xl/page:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="domain">Email domain</FieldLabel>
                <Input id="domain" name="domain" defaultValue={view.domain} placeholder="acme.com" disabled={off} className="bg-background" />
                <FieldDescription>{view.verified ? `Verified. Limited to @${view.domain} addresses.` : "Verify ownership after saving."}</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="sso-type">Type</FieldLabel>
                <Pick
                  id="sso-type"
                  name="type"
                  disabled={off}
                  value={type}
                  onChange={setType}
                  options={[
                    { value: "oidc", label: "OIDC" },
                    { value: "saml", label: "SAML" },
                  ]}
                />
              </Field>
              {type === "oidc" ? (
                <>
                  <Field>
                    <FieldLabel htmlFor="issuer">Issuer</FieldLabel>
                    <Input id="issuer" name="issuer" defaultValue={view.issuer} placeholder="https://acme.okta.com" disabled={off} className="bg-background" />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="client_id">Client ID</FieldLabel>
                    <Input id="client_id" name="client_id" defaultValue={view.clientId} disabled={off} className="bg-background" />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="client_secret">Client secret</FieldLabel>
                    <Input id="client_secret" name="client_secret" type="password" autoComplete="new-password" disabled={off} placeholder={view.hasSecret ? "Saved. Type to replace" : ""} className="bg-background" />
                  </Field>
                </>
              ) : (
                <>
                  <Field className="sm:col-span-2">
                    <FieldLabel htmlFor="idp_cert">Provider certificate</FieldLabel>
                    <Textarea id="idp_cert" name="idp_cert" rows={5} disabled={off} placeholder={view.hasCert ? "Saved. Paste to replace" : "-----BEGIN CERTIFICATE-----"} className="bg-background" />
                  </Field>
                  <Field className="sm:col-span-2">
                    <FieldLabel htmlFor="idp_metadata_xml">Provider metadata, optional</FieldLabel>
                    <Textarea id="idp_metadata_xml" name="idp_metadata_xml" rows={4} disabled={off} className="bg-background" />
                  </Field>
                  <a className="link w-fit" href={view.metadataHref}>
                    Download metadata
                  </a>
                </>
              )}
              <SwitchField name="enforced" label="Turn off passwords" text="Company sign-in required for the domain, owners exempt." on={view.enforced} disabled={off} />
              {canManage ? (
                <Button type="submit" className="w-fit sm:col-span-2">
                  Save
                </Button>
              ) : null}
            </FieldGroup>
          </PostForm>
        </Panel>
      </Section>
    </>
  );
}

function ScimView({ org, canManage, view }: { org: { id: string }; canManage: boolean; view: Extract<OrgView, { kind: "scim" }> }) {
  return (
    <>
      {view.token ? (
        <div className="flex flex-col gap-4 rounded-2xl bg-accent p-5 sm:p-6">
          <div>
            <h2 className="text-lead font-bold">Copy New Token</h2>
            <p className="mt-1 text-muted-foreground">Shown once.</p>
          </div>
          <div className="flex flex-wrap items-center gap-3 rounded-lg bg-background p-2 pl-4">
            <code className="min-w-0 flex-1 [overflow-wrap:anywhere]" data-secret="scim">
              {view.token}
            </code>
            <CopyButton text={view.token} variant="default" />
          </div>
        </div>
      ) : null}
      <Section title="Automatic Accounts" intro="SCIM: your sign-in provider adds and turns off accounts, verified domain only.">
        <Panel className="flex flex-col gap-6">
          <Facts
            rows={[
              { label: "Status", value: view.configured ? "Ready" : "Token needed" },
              ...(view.prefix ? [{ label: "Token starts with", value: view.prefix }] : []),
              ...(view.created ? [{ label: "Created", value: view.created }] : []),
            ]}
          />
          {canManage ? (
            <PostForm action="/org/scim" className="flex flex-wrap items-center gap-4">
              <input type="hidden" name="org" value={org.id} />
              {view.configured ? <input type="hidden" name="replace" value="1" /> : null}
              <Button type="submit">{view.configured ? "Replace token" : "Create token"}</Button>
              {view.configured ? (
                <>
                  <Button type="submit" name="intent" value="off" variant="secondary">
                    Turn off
                  </Button>
                  <p className="text-muted-foreground">Both end the current token.</p>
                </>
              ) : null}
            </PostForm>
          ) : null}
        </Panel>
      </Section>
    </>
  );
}

function EdrView({ org, canManage, view }: { org: { id: string }; canManage: boolean; view: Extract<OrgView, { kind: "edr" }> }) {
  const [provider, setProvider] = useState(view.provider);
  const off = !canManage;
  return (
    <>
      <Section title="Device Security" intro="Your security software verifies each computer before it serves the organization.">
        <Panel>
          <PostForm action="/org/edr">
            <input type="hidden" name="org" value={org.id} />
            <FieldGroup className="grid gap-6 @xl/page:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="provider">Security software</FieldLabel>
                <Pick id="provider" name="provider" options={view.providers} value={provider} onChange={setProvider} disabled={off} />
              </Field>
              <Field>
                <FieldLabel htmlFor="base_url">API address</FieldLabel>
                <Input id="base_url" name="base_url" placeholder={view.configured ? "Saved. Type to replace" : "https://api.crowdstrike.com"} disabled={off} className="bg-background" />
              </Field>
              <Field>
                <FieldLabel htmlFor="edr_client_id">Client ID</FieldLabel>
                <Input id="edr_client_id" name="client_id" placeholder={view.configured ? "Saved. Type to replace" : ""} disabled={off} className="bg-background" />
              </Field>
              <Field>
                <FieldLabel htmlFor="edr_client_secret">Client secret</FieldLabel>
                <Input id="edr_client_secret" name="client_secret" type="password" autoComplete="new-password" placeholder={view.configured ? "Saved. Type to replace" : ""} disabled={off} className="bg-background" />
              </Field>
              {provider === "defender" ? (
                <Field>
                  <FieldLabel htmlFor="edr_tenant_id">Microsoft tenant ID</FieldLabel>
                  <Input id="edr_tenant_id" name="tenant_id" disabled={off} className="bg-background" />
                </Field>
              ) : null}
              <Field>
                <FieldLabel htmlFor="min_score">Minimum score, 0 to 100</FieldLabel>
                <Input id="min_score" name="min_score" type="number" min="0" max="100" defaultValue={String(view.minScore)} disabled={off} className="bg-background" />
              </Field>
              {canManage ? (
                <Button type="submit" className="w-fit sm:col-span-2">
                  Save
                </Button>
              ) : null}
            </FieldGroup>
          </PostForm>
        </Panel>
      </Section>
      {canManage && view.configured ? (
        <Section title="Check Computer">
          <Panel className="flex flex-col gap-5">
            {view.result ? (
              <p role="status" className={cn("font-bold", view.result.ok ? "text-signal" : "text-destructive")}>
                {view.result.text}
              </p>
            ) : null}
            <PostForm action="/org/edr/verify" className="grid gap-4 @xl/page:grid-cols-[2fr_1fr_1fr_auto] @xl/page:items-end">
              <input type="hidden" name="org" value={org.id} />
              <Field>
                <FieldLabel htmlFor="device_id">Device ID</FieldLabel>
                <Input id="device_id" name="device_id" required className="bg-background" />
              </Field>
              <Field>
                <FieldLabel htmlFor="hostname">Name</FieldLabel>
                <Input id="hostname" name="hostname" className="bg-background" />
              </Field>
              <Field>
                <FieldLabel htmlFor="os">System</FieldLabel>
                <Input id="os" name="os" placeholder="linux" className="bg-background" />
              </Field>
              <Button type="submit" variant="secondary">
                Check
              </Button>
            </PostForm>
          </Panel>
        </Section>
      ) : null}
    </>
  );
}

function PolicyView({ org, canManage, view }: { org: { id: string }; canManage: boolean; view: Extract<OrgView, { kind: "policy" }> }) {
  return (
    <>
      <Section title="Rules" intro={`Apply to every organization key.${view.updated ? ` Last changed ${view.updated}.` : ""}`}>
        <PolicyForm orgId={org.id} doc={view.doc} prior={view.prior} draft={view.draft} models={view.models} managed={view.managed} canManage={canManage} />
      </Section>
      {view.change ? (
        <Section title="Changes">
          <div className="grid gap-4 @4xl/page:grid-cols-2">
            {[
              { title: "Before", text: view.change.before },
              { title: "Now", text: view.change.after },
            ].map((side) => (
              <Panel key={side.title}>
                <h2 className="font-bold">{side.title}</h2>
                <pre className="mt-2 whitespace-pre-wrap [overflow-wrap:anywhere]">{side.text}</pre>
              </Panel>
            ))}
          </div>
        </Section>
      ) : null}
      {view.historyHidden || view.history.length === 0 ? null : (
        <Section title="Past Changes">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Who</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {view.history.map((row) => (
                <TableRow key={row.id}>
                  <TableCell>{row.when}</TableCell>
                  <TableCell label="Who" className="whitespace-normal [overflow-wrap:anywhere]">{row.who}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}
    </>
  );
}

function ModelsView({ org, canManage, view }: { org: { id: string }; canManage: boolean; view: Extract<OrgView, { kind: "models" }> }) {
  const [removing, setRemoving] = useState<string | null>(null);
  return (
    <>
      <Section title="Private Models" intro="Visible to organization keys only. Computers download them automatically.">
        {view.models.length === 0 ? (
          <Nothing title="No Private Models">Keys use the public models.</Nothing>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Model</TableHead>
                <TableHead>Context</TableHead>
                <TableHead>Visible to</TableHead>
                <TableHead>Files</TableHead>
                <TableHead>
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {view.models.map((model) => (
                <TableRow key={model.id}>
                  <TableCell className="min-w-48 whitespace-normal font-bold [overflow-wrap:anywhere]">{model.id}</TableCell>
                  <TableCell label="Context">{model.context}</TableCell>
                  <TableCell label="Visible to">{model.visibility}</TableCell>
                  <TableCell label="Files" className="whitespace-normal">{model.weights}</TableCell>
                  <TableCell className="text-right">
                    {canManage ? (
                      <Button variant="ghost" onClick={() => setRemoving(model.id)}>
                        Remove
                      </Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
      <AlertDialog open={removing !== null} onOpenChange={(open) => (open ? undefined : setRemoving(null))}>
        <AlertDialogContent className="data-[size=default]:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-lead font-bold">Remove {removing}?</AlertDialogTitle>
            <AlertDialogDescription>Removed from key lists and downloads.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="grid gap-2 min-[22rem]:grid-cols-2">
            <AlertDialogCancel variant="secondary">Cancel</AlertDialogCancel>
            <PostForm action="/org/models" className="contents">
              <input type="hidden" name="org" value={org.id} />
              <input type="hidden" name="intent" value="remove" />
              <input type="hidden" name="model_id" value={removing ?? ""} />
              <Button type="submit" variant="destructive">
                Remove
              </Button>
            </PostForm>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {canManage ? (
        <Section title="Add or Update Model" intro="An existing name replaces that model.">
          <Panel>
            <PostForm action="/org/models">
              <input type="hidden" name="org" value={org.id} />
              <FieldGroup className="grid gap-6 @xl/page:grid-cols-2">
                <Field>
                  <FieldLabel htmlFor="model_id">Name</FieldLabel>
                  <Input id="model_id" name="model_id" required placeholder="acme-helper-8b" autoComplete="off" spellCheck={false} className="bg-background" />
                </Field>
                <Field>
                  <FieldLabel htmlFor="context_length">Context, tokens</FieldLabel>
                  <Input id="context_length" name="context_length" type="number" min="1" step="1" required placeholder="8192" className="bg-background" />
                </Field>
                <Field>
                  <FieldLabel htmlFor="visibility">Visible to</FieldLabel>
                  <Pick
                    id="visibility"
                    name="visibility"
                    value="private"
                    options={[
                      { value: "private", label: "Organization only" },
                      { value: "public", label: "Everyone, billed as usual" },
                    ]}
                  />
                </Field>
                <Field className="sm:col-span-2">
                  <FieldLabel htmlFor="artifacts">Files, as JSON</FieldLabel>
                  <Textarea id="artifacts" name="artifacts" rows={4} spellCheck={false} placeholder='{"gguf": {"url": "https://", "sha256": "", "size": 0, "source": "s3"}}' className="bg-background" />
                  <FieldDescription>Every computer uses gguf. Empty keeps current files.</FieldDescription>
                </Field>
                <Button type="submit" className="w-fit sm:col-span-2">
                  Save model
                </Button>
              </FieldGroup>
            </PostForm>
          </Panel>
        </Section>
      ) : null}
    </>
  );
}

function AuditView({ org, view }: { org: { id: string }; view: Extract<OrgView, { kind: "audit"; hidden: false }> }) {
  return (
    <Section
      title="Activity"
      intro="Every change, and who made it."
      action={
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" render={<a href={view.exports.csv} />}>
            Download CSV
          </Button>
          <Button variant="secondary" render={<a href={view.exports.jsonl} />}>
            Download JSONL
          </Button>
        </div>
      }
    >
      {view.intact ? <StateWord tone={view.intact.ok ? "on" : "bad"}>{view.intact.text}</StateWord> : null}
      <form method="get" action="/org/audit" className="grid gap-4 @xl/page:grid-cols-[1fr_1fr_7rem_auto] @xl/page:items-end">
        <input type="hidden" name="org" value={org.id} />
        <Field>
          <FieldLabel htmlFor="action">Action</FieldLabel>
          <NativeSelect id="action" name="action" className="w-full" defaultValue={view.filters.action}>
            <NativeSelectOption value="">Any</NativeSelectOption>
            {view.actions.map((action) => (
              <NativeSelectOption key={action.value} value={action.value}>
                {action.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        <Field>
          <FieldLabel htmlFor="actor">Email</FieldLabel>
          <Input id="actor" name="actor" autoComplete="off" spellCheck={false} defaultValue={view.filters.actor} />
        </Field>
        <Field>
          <FieldLabel htmlFor="limit">Rows</FieldLabel>
          <Input id="limit" name="limit" type="number" min="1" max="500" defaultValue={view.filters.limit} />
        </Field>
        <Button type="submit" variant="secondary">
          Filter
        </Button>
      </form>
      {view.events.length === 0 ? (
        <Nothing title="No Matches">Clear a filter.</Nothing>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>What</TableHead>
              <TableHead>Who</TableHead>
              <TableHead>On</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {view.events.map((event) => (
              <TableRow key={event.id}>
                <TableCell>{event.when}</TableCell>
                <TableCell label="What" title={event.code} className="min-w-32 whitespace-normal">{event.what}</TableCell>
                <TableCell label="Who" title={event.whoId} className="min-w-32 whitespace-normal [overflow-wrap:anywhere]">{event.who}</TableCell>
                <TableCell label="On" title={event.targetId} className="min-w-32 whitespace-normal [overflow-wrap:anywhere]">{event.target}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {view.older || view.newest ? (
        <div className="flex flex-wrap gap-2">
          {view.newest ? (
            <Button variant="secondary" render={<a href={view.newest} />}>
              Newest
            </Button>
          ) : null}
          {view.older ? (
            <Button variant="secondary" render={<a href={view.older} />}>
              Older
            </Button>
          ) : null}
        </div>
      ) : null}
    </Section>
  );
}

function PilotView({ org, view }: { org: { id: string }; view: Extract<OrgView, { kind: "pilot" }> }) {
  return (
    <>
      <div className="grid gap-4 @xl/page:grid-cols-2">
        <Figure strong label="Saved vs cloud" value={view.saved} note={view.savedNote} />
        <Figure label="Computers" value={view.computers} note={view.computersNote} />
        <Figure label="Tokens on own computers" value={view.tokens} note={view.tokensNote} />
        <Figure label="Requests kept in-house" value={view.inside} note={view.insideNote} />
      </div>
      <Accordion>
        <AccordionItem value="prices">
          <AccordionTrigger heading="h2">Cloud prices to compare</AccordionTrigger>
          <AccordionContent>
            <PostForm action="/org/pilot">
              <input type="hidden" name="org" value={org.id} />
              <FieldGroup className="grid gap-6 @xl/page:grid-cols-2">
                {view.prices.map((price) => (
                  <Field key={price.field}>
                    <FieldLabel htmlFor={price.field}>{price.label}</FieldLabel>
                    <Input id={price.field} name={price.field} type="number" min="0" step="0.01" defaultValue={price.value} className="bg-background" />
                    <FieldDescription>{price.note}</FieldDescription>
                  </Field>
                ))}
                <Button type="submit" className="w-fit sm:col-span-2">
                  Save prices
                </Button>
              </FieldGroup>
            </PostForm>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </>
  );
}

function body({ org, canManage, view }: Pick<OrgProps, "org" | "canManage" | "view">): ReactNode {
  if (view.kind === "create") return <Create regions={view.regions} />;
  if (!org || view.kind === "none") {
    return (
      <Nothing title="Create an Organization First" action={<Button render={<a href="/org/settings" />}>Create</Button>}>
        Then add people, rules and company sign-in.
      </Nothing>
    );
  }
  const shared = { org, canManage };
  switch (view.kind) {
    case "settings":
      return <SettingsView {...shared} view={view} />;
    case "members":
      return <MembersView {...shared} view={view} />;
    case "sso":
      return <SsoView {...shared} view={view} />;
    case "scim":
      return <ScimView {...shared} view={view} />;
    case "edr":
      return <EdrView {...shared} view={view} />;
    case "policy":
      return <PolicyView {...shared} view={view} />;
    case "models":
      return <ModelsView {...shared} view={view} />;
    case "audit":
      return view.hidden ? <Nothing title="Ask an Admin">Activity log: owners, admins and auditors only.</Nothing> : <AuditView org={org} view={view} />;
    case "pilot":
      return <PilotView org={org} view={view} />;
  }
}

export default function Org({ user, flash, org, role, canManage, tabs, view }: OrgProps) {
  const locked = org && !canManage && !(view.kind === "audit") && view.kind !== "pilot" && view.kind !== "members";
  return (
    <AppLayout user={user} place="org" intro={org && role ? `${org.name}. You’re ${/^[AO]/.test(role) ? "an" : "a"} ${role.toLowerCase()} here.` : undefined} flash={flash}>
      <div className={cn("grid gap-6 @4xl/page:gap-10", org && "@4xl/page:grid-cols-[12rem_minmax(0,1fr)]")}>
        {org ? (
          <div>
            <Menu tabs={tabs} />
          </div>
        ) : null}
        <div className="flex min-w-0 flex-col gap-8">
          {locked ? (
            <Alert className="rounded-xl border-0 bg-muted">
              <AlertDescription className="text-foreground">{view.kind === "sso" || view.kind === "scim" ? "Sign-in settings: owners only." : "View only. Ask an owner or admin for changes."}</AlertDescription>
            </Alert>
          ) : null}
          {body({ org, canManage, view })}
        </div>
      </div>
    </AppLayout>
  );
}
