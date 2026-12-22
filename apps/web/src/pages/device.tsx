import { type AppUser, FocusLayout } from "@/components/app";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { PostForm } from "@/components/post-form";
import { SwitchAccount } from "@/components/switch-account";

export type DeviceProps = {
  user: AppUser;
  state:
    | { kind: "form"; code: string; error?: string }
    | { kind: "ready"; name: string | null; code: string; display: string; minutes: number; pools: { id: string; name: string }[] }
    | { kind: "waiting" | "stopped" | "added" | "denied"; title: string; display: string }
    | { kind: "invalid"; error: string };
};

export default function Device({ user, state }: DeviceProps) {
  return (
    <FocusLayout user={user}>
      <div className="flex w-full max-w-md flex-col gap-7">
        {state.kind === "ready" ? (
          <>
            <div>
              <h1 className="text-title font-bold">Confirm Computer</h1>
              <p className="mt-2 text-muted-foreground [overflow-wrap:anywhere]">
                {state.name ? `“${state.name}”` : "A computer"} wants to join {user.email}. Add it only if you ran the command and this code matches its screen.
              </p>
            </div>
            <div className="@container rounded-2xl bg-muted px-2 py-8 text-center">
              <p className="whitespace-nowrap text-lead font-bold @min-[13rem]:text-title @min-[20rem]:text-display">{state.display}</p>
              <p className="mt-2 text-muted-foreground">Valid for {state.minutes} more {state.minutes === 1 ? "minute" : "minutes"}</p>
            </div>
            <PostForm action="/device/approve" className="flex flex-col gap-7">
              <input type="hidden" name="user_code" value={state.code} />
              {state.pools.length > 0 ? (
                <fieldset className="flex flex-col gap-3">
                  <legend className="mb-3 font-bold">Share with</legend>
                  <div className="flex max-h-60 flex-col gap-3 overflow-y-auto p-0.5">
                    {state.pools.map((pool) => (
                      <label key={pool.id} className="flex items-center gap-3">
                        <Checkbox name={`pool:${pool.id}`} defaultChecked />
                        <span className="min-w-0 [overflow-wrap:anywhere]">{pool.name}</span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              ) : null}
              <div className="flex flex-row flex-wrap gap-2 *:grow">
                <Button type="submit" size="lg">
                  Add computer
                </Button>
                <Button type="submit" size="lg" variant="secondary" formAction="/device/deny">
                  Not mine
                </Button>
              </div>
            </PostForm>
            <SwitchAccount next={`/device?user_code=${state.code}`} />
          </>
        ) : "title" in state ? (
          <>
            <div>
              <h1 className="text-title font-bold">{state.title}</h1>
              <p className="mt-2 text-muted-foreground">
                {state.kind === "waiting" ? `${state.display} approved. Waiting for that computer.` : state.kind === "added" ? `${state.display} signed in.` : state.kind === "denied" ? `${state.display} was not added.` : "That computer stopped waiting. Run “neuronpool login” there again."}
              </p>
            </div>
            <Button size="lg" render={<a href="/dashboard/machines" />}>
              View computers
            </Button>
          </>
        ) : state.kind === "invalid" ? (
          <>
            <div>
              <h1 className="text-title font-bold">Invalid Code</h1>
              <p className="mt-2 text-muted-foreground">{state.error}</p>
            </div>
            <Button size="lg" render={<a href="/device" />}>
              Try another code
            </Button>
          </>
        ) : (
          <>
            <div>
              <h1 className="text-title font-bold">Add Computer</h1>
              <p className="mt-2 text-muted-foreground">Enter the 8-character code from its screen.</p>
            </div>
            <form method="get" action="/device" className="flex flex-col gap-5">
              <Field>
                <FieldLabel htmlFor="user_code">Code</FieldLabel>
                <Input id="user_code" name="user_code" defaultValue={state.code} autoComplete="off" spellCheck={false} maxLength={9} placeholder="ABCD-EFGH" className="h-14 text-center text-lead font-bold uppercase" />
                {state.error ? <FieldError>{state.error}</FieldError> : null}
              </Field>
              <Button type="submit" size="lg">
                Continue
              </Button>
            </form>
          </>
        )}
      </div>
    </FocusLayout>
  );
}
