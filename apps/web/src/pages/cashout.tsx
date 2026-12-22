import { type AppUser, FocusLayout } from "@/components/app";
import { Facts } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { PostForm } from "@/components/post-form";

export type CashoutProps = { user: AppUser; amount: string; net: string; fee: { percent: string; amount: string } | null; held: string };

export default function Cashout({ user, amount, net, fee, held }: CashoutProps) {
  return (
    <FocusLayout user={user}>
      <div className="flex w-full max-w-md flex-col gap-7">
        <div>
          <h1 className="text-title font-bold">Cash Out {amount}?</h1>
          <p className="mt-2 text-muted-foreground">Sends your full ready balance. Can’t be canceled. If Stripe declines, the amount returns to your balance.</p>
        </div>
        <div className="rounded-2xl bg-muted p-6">
          <Facts
            rows={[
              { label: "You get", value: net },
              ...(fee ? [{ label: `Payout fee (${fee.percent})`, value: fee.amount }] : []),
              { label: "To", value: "Your bank account, through Stripe" },
              { label: "Arrives", value: "Usually 2 to 3 business days" },
              { label: "Still on hold", value: held },
            ]}
          />
        </div>
        <PostForm action="/cashout" className="grid gap-2 min-[22rem]:grid-cols-2">
          <Button type="submit" size="lg">
            Cash out
          </Button>
          <Button size="lg" variant="secondary" render={<a href="/dashboard/earnings" />}>
            Cancel
          </Button>
        </PostForm>
      </div>
    </FocusLayout>
  );
}
