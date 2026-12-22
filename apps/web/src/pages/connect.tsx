import { IdCard, Landmark, ReceiptText } from "lucide-react";

import { type AppUser, type Flash, FlashNote, FocusLayout } from "@/components/app";
import { Button } from "@/components/ui/button";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { PostForm } from "@/components/post-form";

export type ConnectProps = { user: AppUser; flash: Flash; testMode: boolean; held: string; connected: boolean; countries: Array<{ code: string; name: string }>; country: string };

const NEEDS = [
  { icon: IdCard, title: "Identity", text: "Name, date of birth, address. Required by law." },
  { icon: Landmark, title: "Bank account", text: "A bank account or debit card in your name." },
  { icon: ReceiptText, title: "Tax details", text: "Only above the reporting threshold." },
];

export default function Connect({ user, flash, testMode, held, connected, countries, country }: ConnectProps) {
  return (
    <FocusLayout user={user}>
      <div className="flex w-full max-w-lg flex-col gap-7">
        <FlashNote flash={flash} />
        <div>
          <h1 className="text-title font-bold">Set Up Payouts</h1>
          <p className="mt-2 text-muted-foreground">
            Stripe handles payouts and bank details. We never see them.
            {testMode ? " Test mode. Nothing reaches your bank." : ""}
          </p>
        </div>
        <ul className="flex flex-col gap-5 rounded-2xl bg-muted p-6">
          {NEEDS.map((need) => (
            <li key={need.title} className="flex gap-4">
              <need.icon className="mt-0.5 size-6 shrink-0 text-signal" strokeWidth={1.75} />
              <div>
                <p className="font-bold">{need.title}</p>
                <p className="text-muted-foreground">{need.text}</p>
              </div>
            </li>
          ))}
        </ul>
        <PostForm action="/connect/onboard" className="flex flex-wrap gap-2">
          {connected ? null : (
            <label className="mb-3 flex w-full flex-col gap-2 font-bold">
              Bank account country
              <NativeSelect name="country" required defaultValue={country} className="w-full font-normal">
                <NativeSelectOption value="" disabled>
                  Select country
                </NativeSelectOption>
                {countries.map((item) => (
                  <NativeSelectOption key={item.code} value={item.code}>
                    {item.name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </label>
          )}
          <Button type="submit" size="lg" className="flex-auto">
            Continue to Stripe
          </Button>
          <Button size="lg" variant="secondary" className="flex-auto" render={<a href="/dashboard/earnings" />}>
            Not now
          </Button>
        </PostForm>
        <p className="text-muted-foreground">{held} on hold stays on hold.</p>
      </div>
    </FocusLayout>
  );
}
