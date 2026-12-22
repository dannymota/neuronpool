import { type AppUser, FocusLayout } from "@/components/app";
import { JoinCard } from "@/components/join-card";
import { Facts } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { PostForm } from "@/components/post-form";
import { SwitchAccount } from "@/components/switch-account";

export type JoinProps = {
  user: AppUser | null;
  state:
    | { kind: "invalid"; title: string; text: string; reason?: string }
    | { kind: "already"; poolId: string; poolName: string }
    | { kind: "guest"; poolName: string; next: string }
    | { kind: "open"; code: string; poolName: string; role: string; uses: string; expires: string };
};

export default function Join({ user, state }: JoinProps) {
  return (
    <FocusLayout user={user}>
      {state.kind === "guest" ? (
        <JoinCard pool={state.poolName}>
          <div className="grid w-full gap-2 sm:grid-cols-2">
            <Button size="lg" render={<a href={`/signup?next=${state.next}`} />}>
              Create account
            </Button>
            <Button size="lg" variant="secondary" render={<a href={`/login?next=${state.next}`} />}>
              Sign in
            </Button>
          </div>
        </JoinCard>
      ) : state.kind === "open" ? (
        <div className="w-full max-w-md">
          <JoinCard pool={state.poolName}>
            <div className="w-full rounded-2xl bg-muted p-5 text-left">
              <Facts
                rows={[
                  { label: "Account", value: user?.email ?? "" },
                  { label: "You join as", value: state.role },
                  { label: "Link used", value: state.uses },
                  { label: "Link ends", value: state.expires },
                ]}
              />
            </div>
            <PostForm action={`/join/${state.code}`} className="grid w-full gap-2 min-[22rem]:grid-cols-2">
              <Button type="submit" size="lg">
                Join
              </Button>
              <Button size="lg" variant="secondary" render={<a href="/dashboard" />}>
                Not now
              </Button>
            </PostForm>
            <SwitchAccount next={`/join/${state.code}`} />
          </JoinCard>
        </div>
      ) : (
        <div className="flex max-w-md flex-col items-center gap-6 text-center" data-invite-reason={state.kind === "invalid" ? state.reason : undefined}>
          <div>
            <h1 className="text-title font-bold">{state.kind === "already" ? `Joined ${state.poolName}` : state.title}</h1>
            <p className="mt-3 text-muted-foreground">{state.kind === "already" ? "Already a member." : state.text}</p>
          </div>
          <Button size="lg" render={<a href={state.kind === "already" ? `/pools/${state.poolId}` : user ? "/dashboard/pools" : "/"} />}>
            {state.kind === "already" ? "Open pool" : user ? "View pools" : "Home"}
          </Button>
        </div>
      )}
    </FocusLayout>
  );
}
