import { type FormEvent, useState } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { CopyButton, Topic } from "@/components/kit";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { PostForm } from "@/components/post-form";
import { send, useAction } from "@/lib/action";

export type SettingsProps = {
  user: AppUser;
  flash: Flash;
  since: string;
  emails: boolean | null;
  referral: { code: string | null; used: string | null; joined: number; earned: string } | null;
  passwordMin: number | null;
  signIns: { id: string; name: string; used: string; current: boolean }[];
  leaving: { ready: string | null; held: string | null; mustCashOut: boolean; small: boolean; credits: string | null };
};

function Referral({ referral }: { referral: NonNullable<SettingsProps["referral"]> }) {
  const { busy, run } = useAction();
  const [code, setCode] = useState("");
  return (
    <Topic id="referral" title="Referral Code" intro="$2 each when an invitee first adds $25 in credits.">
        {referral.code ? (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-lead font-bold">{referral.code}</p>
              <p className="text-muted-foreground">
                {referral.joined} joined, {referral.earned} earned
              </p>
            </div>
            <CopyButton text={referral.code} label="Copy code" />
          </div>
        ) : (
          <Button className="w-fit" disabled={busy} onClick={() => void run(() => send("POST", "/v1/referral/register"))}>
            Get code
          </Button>
        )}
        {referral.used ? (
          <p className="text-muted-foreground">Joined with code {referral.used}.</p>
        ) : (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              void run(() => send("POST", "/v1/referral/apply", { code }));
            }}
          >
            <Field className="flex-1 basis-40">
              <FieldLabel htmlFor="referral-apply">Have a code?</FieldLabel>
              <Input id="referral-apply" required value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" />
            </Field>
            <Button type="submit" variant="secondary" disabled={busy}>
              Use code
            </Button>
          </form>
        )}
    </Topic>
  );
}

function ChangePassword({ email, min }: { email: string; min: number }) {
  const { busy, run } = useAction();
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(
      () => send("POST", "/v1/account/password", { current_password: form.get("current_password"), new_password: form.get("new_password") }),
      () => location.assign("/dashboard/settings?flash=password_changed"),
    );
  };
  return (
    <Topic title="Password">
        <form className="flex flex-wrap items-end gap-4" onSubmit={submit}>
          <input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
          <Field className="flex-1 basis-40">
            <FieldLabel htmlFor="current_password">Current password</FieldLabel>
            <Input id="current_password" name="current_password" type="password" autoComplete="current-password" required />
          </Field>
          <Field className="flex-1 basis-40">
            <FieldLabel htmlFor="new_password">New password</FieldLabel>
            <Input id="new_password" name="new_password" type="password" autoComplete="new-password" required minLength={min} placeholder={`${min}+ characters`} />
          </Field>
          <Button type="submit" variant="secondary" disabled={busy}>
            Change password
          </Button>
        </form>
    </Topic>
  );
}

function SignIns({ signIns }: { signIns: SettingsProps["signIns"] }) {
  const { busy, run } = useAction();
  return (
    <Topic title="Signed-In Browsers">
        <ul className="flex flex-col gap-4">
          {signIns.map((signIn) => (
            <li key={signIn.id} className="flex min-h-10 flex-wrap items-center justify-between gap-x-4">
              <div className="min-w-0 flex-1 basis-32">
                <p className="font-bold">{signIn.name}</p>
                <p className="text-muted-foreground">{signIn.current ? "This browser" : signIn.used}</p>
              </div>
              {signIn.current ? null : (
                <Button variant="ghost" disabled={busy} aria-label={`Sign out ${signIn.name}`} onClick={() => void run(() => send("DELETE", `/v1/account/sign-ins/${encodeURIComponent(signIn.id)}`))}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
        {signIns.length > 1 ? (
          <Button variant="secondary" className="w-fit" disabled={busy} onClick={() => void run(() => send("POST", "/v1/account/sign-ins/end-others"))}>
            Sign out others
          </Button>
        ) : null}
    </Topic>
  );
}

export default function SettingsPage({ user, flash, since, emails, referral, passwordMin, signIns, leaving }: SettingsProps) {
  return (
    <AppLayout user={user} place="settings" intro={`${user.email}, since ${since}`} flash={flash}>
      {emails === null ? null : (
        <Topic title="Email" intro="Computer offline, failed check, payout sent.">
            <PostForm action="/v1/account/notify-email" className="flex flex-wrap items-center justify-between gap-4">
              <input type="hidden" name="enabled" value={emails ? "0" : "1"} />
              <Field className="w-auto">
                <FieldLabel>{emails ? "Emails on" : "Emails off"}</FieldLabel>
                <FieldDescription className="[overflow-wrap:anywhere]">Sent to {user.email}</FieldDescription>
              </Field>
              <Button type="submit" variant="secondary">
                {emails ? "Turn off" : "Turn on"}
              </Button>
            </PostForm>
        </Topic>
      )}

      {passwordMin === null ? null : <ChangePassword email={user.email} min={passwordMin} />}

      <SignIns signIns={signIns} />

      {referral ? <Referral referral={referral} /> : null}

      <Topic title="Data" intro="Everything we keep about you. Requests and answers excluded.">
        <Button variant="secondary" className="w-fit" render={<a href="/v1/account/export" />}>
          Download data
        </Button>
      </Topic>

      <Topic title="Delete Account" intro="Signs you out and ends every key immediately. Removes computers and pools after 7 days. Billing records stay 7 years without your name, as tax law requires.">
        {leaving.mustCashOut ? (
          <div className="flex flex-wrap items-center justify-between gap-4">
            <p>
              You have <span className="font-bold">{leaving.ready}</span> ready to cash out.
            </p>
            <Button render={<a href="/dashboard/earnings" />}>View earnings</Button>
          </div>
        ) : null}
        <AlertDialog>
          <AlertDialogTrigger render={<Button variant="destructive" className="w-fit" />}>Delete account</AlertDialogTrigger>
          <AlertDialogContent className="data-[size=default]:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="text-lead font-bold">Delete account?</AlertDialogTitle>
              <AlertDialogDescription>
                Can’t be undone.{leaving.ready ? ` You give up ${leaving.ready} in earnings${leaving.mustCashOut ? ". Cash out first to keep them" : leaving.small ? ", under the minimum payout" : ", not payable here"}.` : ""}
                {leaving.held ? (leaving.ready ? ` Also ${leaving.held} on hold.` : ` You give up ${leaving.held} in earnings on hold.`) : ""}
                {leaving.credits ? ` You give up ${leaving.credits} in credits.` : ""}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter className="flex flex-row flex-wrap gap-2 *:grow">
              <AlertDialogCancel variant="secondary">Keep account</AlertDialogCancel>
              <PostForm action="/v1/account/delete" className="contents">
                {leaving.mustCashOut ? <input type="hidden" name="forfeit" value="1" /> : null}
                <Button type="submit" variant="destructive">
                  Delete
                </Button>
              </PostForm>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </Topic>
    </AppLayout>
  );
}
