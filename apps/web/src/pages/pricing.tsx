import type { ReactNode } from "react";

import { Logo } from "@/components/brand";
import { SiteLayout, type SiteUser } from "@/components/site";
import { cn } from "cn";
import { useHosted } from "@/lib/hosted";
import type { Question } from "@/lib/questions";
import { Rack } from "@/components/rack";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";

export type PlanFacts = { words: string; atOnce: string };

export type PricingProps = {
  user: SiteUser;
  free: PlanFacts;
  credits: { price: string; models: { name: string; logo: string; mono: boolean }[] } | null;
  fees: { payout: string; min: string } | null;
};

function Plan({ name, price, about, facts, action }: { name: string; price: string; about: string; facts: { label: string; value: string }[]; action: ReactNode }) {
  return (
    <section aria-label={name} className="row-span-3 grid grid-rows-subgrid gap-6 rounded-2xl bg-background p-6 text-left shadow-window sm:p-8">
      <div>
        <h2 className="text-lead font-bold">{name}</h2>
        <p className="mt-2 text-title font-bold">{price}</p>
        <p className="mt-3 text-muted-foreground">{about}</p>
      </div>
      <dl className="flex flex-col gap-4">
        {facts.map((fact) => (
          <div key={fact.label}>
            <dt className="text-muted-foreground">{fact.label}</dt>
            <dd className="font-bold">{fact.value}</dd>
          </div>
        ))}
      </dl>
      <div className="self-end pt-2">{action}</div>
    </section>
  );
}

function limitFacts(facts: PlanFacts) {
  return [
    { label: "Daily limit per pool", value: facts.words },
    { label: "Concurrent requests", value: facts.atOnce },
    { label: "Members, computers and pools", value: "Unlimited" },
  ];
}

export function pricingQuestions({ credits, fees, free }: Pick<PricingProps, "credits" | "fees" | "free">): Question[] {
  return [
    ...(free.words === "None"
      ? []
      : [
          {
            q: "How much is 750,000 words?",
            a: "1 million tokens, or about 2,000 questions with answers of 300 words each. Input and output both count.",
          },
        ]),
    ...(fees
      ? [
          {
            q: "What fees are there?",
            a: `One: ${fees.payout} of each payout. Pools, members and computers have none.`,
          },
        ]
      : []),
    ...(free.words === "None"
      ? []
      : [
          {
            q: "What happens when a pool reaches its limit?",
            a: "Requests stop until midnight UTC, and the pool’s page says so. Nothing is charged.",
          },
        ]),
    ...(credits
      ? [
          {
            q: "Do I need credits?",
            a: "No. Pools never use them. Credits pay for network compute, and only after you turn it on.",
          },
        ]
      : []),
  ];
}

export default function Pricing({ user, free, credits, fees }: PricingProps) {
  const hosted = useHosted();
  const faq = pricingQuestions({ credits, fees, free });
  return (
    <SiteLayout user={user} next="/pricing">
      <section className="wrap pt-14 text-center md:pt-20">
        <h1 className="text-display font-bold">Pricing</h1>
        <p className="mx-auto mt-5 max-w-3xl text-lead">
          Pools are free.
          {fees ? <span className="block text-muted-foreground">A fee applies only to payouts.</span> : null}
        </p>
      </section>

      <div className="wrap mt-12 max-md:w-full md:mt-16">
        <Rack tone="rack" className="px-4 py-8 md:rounded-2xl md:px-8 md:py-12 lg:px-12 lg:py-16">
          <div className={cn("mx-auto grid gap-x-4 gap-y-4 md:gap-x-6", hosted ? "max-w-3xl md:grid-cols-2" : "max-w-md")}>
            <Plan
              name={hosted ? "Hosted" : "Pools"}
              price="$0"
              about={hosted ? "We run the service. You bring the computers." : "Your computers answer your requests."}
              facts={limitFacts(free)}
              action={
                <Button size="lg" className="w-full" render={<a href={user ? "/dashboard/pools" : "/signup?next=/dashboard/pools"} />}>
                  {user ? "Open pools" : "Get Started"}
                </Button>
              }
            />
            {hosted ? (
              <Plan
                name="Your Own Server"
                price="$0"
                about="Host it yourself, with no pool limits."
                facts={[
                  { label: "Daily limit per pool", value: "None" },
                  { label: "Concurrent requests", value: "No limit" },
                  { label: "Your cost", value: "Your server" },
                ]}
                action={
                  <Button size="lg" variant="secondary" className="w-full" render={<a href="/docs/self-hosting" />}>
                    Read guide
                  </Button>
                }
              />
            ) : null}
          </div>
        </Rack>
      </div>

      {credits ? (
        <section className="wrap mt-24 grid gap-10 md:mt-32 lg:grid-cols-[1fr_1.7fr] lg:gap-16">
          <div>
            <h2 className="text-title font-bold">Network Compute</h2>
            <p className="mt-4 max-w-[34rem] text-lead text-muted-foreground">
              When no computer in your pool is online, requests can run on the network. It stays off until you turn it on, and you pay with credits, at least $0.0001 per request.
            </p>
          </div>
          <div className="flex flex-col justify-between gap-10 rounded-2xl bg-muted p-6 sm:p-8">
            <div>
              <p className="text-display font-bold">{credits.price}</p>
              <p className="mt-2 text-lead">for 1,000 answers of 300 words</p>
            </div>
            <ul className="flex flex-wrap gap-x-8 gap-y-3">
              {credits.models.map((model) => (
                <li key={model.name} className="flex items-center gap-2.5">
                  <Logo name={model.logo} mono={model.mono} className={model.mono ? undefined : "dark:rounded-sm dark:bg-white dark:p-0.5"} />
                  {model.name}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}

      {fees ? (
        <section className="wrap mt-24 grid gap-10 md:mt-32 lg:grid-cols-[1fr_1.7fr] lg:gap-16">
          <div>
            <h2 className="text-title font-bold">Fees</h2>
            <p className="mt-4 max-w-[34rem] text-lead text-muted-foreground">
              Computers you open to the network earn on every request they answer. Payouts start at {fees.min}.
            </p>
          </div>
          <div className="flex flex-col justify-between gap-10 rounded-2xl bg-muted p-6 sm:p-8">
            <div>
              <p className="text-display font-bold">{fees.payout}</p>
              <p className="mt-2 text-lead">payout fee, taken when your earnings are sent to you.</p>
            </div>
            <div>
              <Button size="lg" variant="secondary" className="text-foreground" render={<a href={user ? "/dashboard/earnings" : "/signup?next=/dashboard/earnings"} />}>
                {user ? "View earnings" : "Start earning"}
              </Button>
            </div>
          </div>
        </section>
      ) : null}

      {faq.length > 0 ? (
        <section className="wrap my-24 grid gap-10 md:my-32 lg:grid-cols-[1fr_1.7fr] lg:gap-16">
          <h2 className="text-title font-bold">Frequently Asked Questions</h2>
          <Accordion className="flex flex-col gap-2">
            {faq.map((item, index) => (
              <AccordionItem key={item.q} value={String(index)}>
                <AccordionTrigger>{item.q}</AccordionTrigger>
                <AccordionContent className="max-w-[62ch] text-muted-foreground">{item.a}</AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        </section>
      ) : (
        <div className="h-24" />
      )}
    </SiteLayout>
  );
}
