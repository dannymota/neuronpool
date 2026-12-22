import { cn } from "cn";
import { Check, Lock, Server, Trash2 } from "lucide-react";
import type { ReactNode } from "react";

import { Logo, Mark } from "@/components/brand";
import { Phone } from "@/components/device";
import { JoinCard } from "@/components/join-card";
import { PoolDemo } from "@/components/pool-demo";
import { ShareControls } from "@/components/share-controls";
import { SiteLayout, type SiteUser } from "@/components/site";
import { Rack, type RackTone } from "@/components/rack";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { SOURCE_URL } from "@/lib/source";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";

export type HomeProps = { user: SiteUser };

const START = "/signup?next=/dashboard/pools";

const MODELS = [
  { name: "Qwen3 30B", use: "Writing and code", logo: "qwen" },
  { name: "gpt-oss 20B", use: "Long documents", logo: "openai", mono: true },
  { name: "Gemma 3 12B", use: "Everyday questions", logo: "gemma" },
  { name: "Llama 3.1 8B", use: "Quick answers", logo: "meta" },
];

const APPS = [
  { name: "Claude Code", logo: "claudecode" },
  { name: "Cursor", logo: "cursor", mono: true },
  { name: "Cline", logo: "cline", mono: true },
  { name: "Open WebUI", logo: "openwebui", mono: true },
  { name: "LM Studio", logo: "lmstudio", mono: true },
  { name: "Kilo Code", logo: "kilocode", mono: true },
];

export const FAQ = [
  {
    q: "What is a pool?",
    a: "A set of computers that share their compute. You create one, send an invite, and every member can run models on any computer in it. Each request goes to a computer that is free.",
  },
  {
    q: "What does it cost?",
    a: "Nothing to run a pool. Each one handles about 2,000 questions a day.",
  },
  {
    q: "Do I need a powerful computer?",
    a: "No. One gaming PC or recent Mac can serve a whole pool. More memory runs larger models.",
  },
  {
    q: "Who can read my requests?",
    a: "The owner of the computer that answers could. No other member can.",
  },
  {
    q: "Which models does it run?",
    a: "Open models such as Qwen, Llama, Gemma and gpt-oss. They handle writing, code, planning and questions well. The largest commercial models are still stronger on hard problems.",
  },
  {
    q: "Can my computer earn money?",
    a: "Yes. Open it to the network and buyers pay to use it while it is idle. At today’s prices that comes to cents a day.",
  },
];

function Row({ title, children, tone, tile, flip = false }: { title: string; children: ReactNode; tone: RackTone; tile: ReactNode; flip?: boolean }) {
  return (
    <section className="grid grid-cols-1 items-center gap-8 md:grid-cols-2 md:gap-16 lg:gap-28">
      <div className={flip ? "md:order-2" : undefined}>
        <h3 className="text-title font-bold">{title}</h3>
        <div className="mt-4 flex max-w-[34rem] flex-col gap-3 text-lead text-muted-foreground">{children}</div>
      </div>
      <Rack tone={tone} className="grid aspect-square grid-cols-1 items-center rounded-3xl max-md:-order-1 max-sm:aspect-[1/1.18]">
        {tile}
      </Rack>
    </section>
  );
}

function Panel({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("my-8 min-w-0 bg-background p-6 shadow-window sm:p-8 tight:p-4", className)}>{children}</div>;
}

function InviteTile() {
  return (
    <Phone className="absolute top-[8%] left-1/2 origin-top -translate-x-1/2 rotate-[-7deg] max-sm:scale-[0.88] tight:scale-[0.58]">
      <div className="flex flex-1 flex-col justify-center px-6 pb-28">
        <JoinCard heading="h3" pool="Studio Pool">
          <Button size="lg" className="w-full" tabIndex={-1} render={<span />}>
            Join
          </Button>
        </JoinCard>
      </div>
    </Phone>
  );
}

function AddTile() {
  return (
    <Panel className="ml-[8%] flex flex-col gap-6 rounded-l-2xl sm:ml-[12%]">
      <div className="flex gap-3">
        {["apple", "windows", "linux"].map((name) => (
          <span key={name} className="flex size-14 items-center justify-center rounded-lg bg-muted">
            <Logo name={name} mono className="size-7" />
          </span>
        ))}
      </div>
      <div>
        <p className="text-lead font-bold">Confirm Computer</p>
        <p className="mt-1 text-muted-foreground">Match the code on its screen.</p>
      </div>
      <p className="text-title font-bold">KTRM 4829</p>
      <div className="flex flex-wrap gap-2">
        <span className="flex min-h-12 flex-1 items-center justify-center rounded-md bg-primary px-5 font-bold text-primary-foreground">Add computer</span>
        <span className="flex min-h-12 flex-1 items-center justify-center rounded-md bg-secondary px-5 font-bold">Not mine</span>
      </div>
    </Panel>
  );
}

function ModelsTile() {
  return (
    <Panel className="mr-[8%] rounded-r-2xl max-sm:p-3 sm:mr-[12%] tight:mr-3 tight:p-2">
      <ItemGroup className="gap-1">
        {MODELS.map((model, index) => (
          <Item key={model.name} role="listitem" className={cn("flex-nowrap tight:gap-3 tight:p-2", index === 0 && "bg-muted")}>
            <ItemMedia>
              <span className="flex size-11 items-center justify-center rounded-lg dark:bg-white">
                <Logo name={model.logo} className="size-8" />
              </span>
            </ItemMedia>
            <ItemContent className="gap-0">
              <ItemTitle>{model.name}</ItemTitle>
              <ItemDescription>{model.use}</ItemDescription>
            </ItemContent>
            {index === 0 ? <Check className="size-5 shrink-0 text-signal tight:hidden" /> : null}
          </Item>
        ))}
      </ItemGroup>
    </Panel>
  );
}

const PRIVACY = [
  { icon: Lock, title: "In Transit", copy: "Encrypted. Our server locks it for one computer.", className: "ml-[6%] rotate-[-3deg]" },
  { icon: Server, title: "On Studio Mac", copy: "Decrypted to answer. Its owner could read it.", className: "mr-[4%] self-end rotate-[2deg]" },
  { icon: Trash2, title: "Afterward", copy: "The encrypted copy is deleted after 7 days.", className: "ml-[9%] rotate-[-1.5deg]" },
];

function PrivacyTile() {
  return (
    <div className="flex h-full flex-col justify-evenly gap-4 py-6">
      {PRIVACY.map((card) => (
        <div key={card.title} className={cn("flex w-[84%] max-w-100 items-start gap-4 rounded-2xl bg-background p-5 shadow-window sm:p-6 tight:flex-col tight:gap-2 tight:p-4", card.className)}>
          <span className="flex size-12 shrink-0 items-center justify-center rounded-lg bg-accent text-signal">
            <card.icon className="size-6" strokeWidth={1.75} />
          </span>
          <div>
            <p className="font-bold">{card.title}</p>
            <p className="text-muted-foreground">{card.copy}</p>
          </div>
        </div>
      ))}
    </div>
  );
}

export default function Home({ user }: HomeProps) {
  return (
    <SiteLayout user={user}>
      <section className="wrap pt-14 text-center md:pt-20">
        <h1 className="text-display font-bold">Pool your Compute</h1>
        <p className="mx-auto mt-5 max-w-3xl text-lead">
          Run models on hardware you already own and get paid for it.
        </p>
        <Button size="lg" className="mt-8" render={<a href={START} />}>
          Get Started
        </Button>
      </section>

      <section aria-label="A pool at work" className="wrap mt-12 max-md:w-full md:mt-16">
        <Rack tone="rack" className="p-3 sm:p-8 md:rounded-2xl lg:px-16 lg:py-12">
          <PoolDemo />
        </Rack>
      </section>

      <section id="how" className="wrap mt-24 scroll-mt-24 md:mt-32">
        <h2 className="mx-auto max-w-4xl text-center text-display font-bold">
          <span className="block">Every Computer Adds Capacity</span>{" "}
          <span className="block">Every Member Can Use It</span>
        </h2>
        <div className="mt-16 flex flex-col gap-20 md:mt-24 md:gap-28">
          <Row title="Invite by Link" tone="amber" tile={<InviteTile />}>
            <p>Send a link. They create an account and join.</p>
            <p>Members can run models from a phone, with or without a computer to share.</p>
          </Row>
          <Row title="Add Any Computer" tone="rack" tile={<AddTile />} flip>
            <p>A gaming PC, a MacBook, an idle workstation or a rack of servers. Mac, Windows and Linux all work.</p>
            <p>Paste one command, confirm the code, then pick a model for it.</p>
          </Row>
          <Row
            title="Share on Your Terms"
            tone="rack"
            tile={
              <Panel className="mx-[5%] rounded-2xl sm:mx-[11%]">
                <ShareControls />
              </Panel>
            }
          >
            <p>Set the hours, pause at any time, or share only while the computer is idle.</p>
          </Row>
          <Row title="Open Models in Your Apps" tone="amber" tile={<ModelsTile />} flip>
            <p>Ask in the browser, or connect your apps.</p>
            <ul className="mt-2 grid grid-cols-2 gap-x-4 gap-y-3 text-base text-foreground sm:grid-cols-3">
              {APPS.map((app) => (
                <li key={app.name} className="flex items-center gap-2.5">
                  <Logo name={app.logo} mono={app.mono} />
                  {app.name}
                </li>
              ))}
            </ul>
          </Row>
          <Row title="Who Can Read What" tone="rack" tile={<PrivacyTile />}>
            <p>Each request goes to one computer. We keep only a copy locked with that computer’s key.</p>
            <p>
              Its owner could read it, so pool with people you trust.{" "}
              <a className="link" href="/security/trust-levels">
                How security works
              </a>
            </p>
          </Row>
        </div>
      </section>

      <section className="wrap mt-24 grid gap-10 md:mt-32 lg:grid-cols-[1fr_1.7fr] lg:gap-16">
        <h2 className="text-title font-bold">Frequently Asked Questions</h2>
        <Accordion className="flex flex-col gap-2">
          {FAQ.map((item, index) => (
            <AccordionItem key={item.q} value={String(index)}>
              <AccordionTrigger>{item.q}</AccordionTrigger>
              <AccordionContent className="max-w-[62ch] text-muted-foreground">{item.a}</AccordionContent>
            </AccordionItem>
          ))}
        </Accordion>
      </section>

      {SOURCE_URL ? (
        <section className="wrap mt-24 md:mt-32">
          <div className="grid gap-8 rounded-3xl bg-muted p-6 sm:p-10 lg:grid-cols-[1.4fr_1fr] lg:items-center lg:gap-16 lg:p-16">
            <div>
              <h2 className="text-title font-bold">Open Source</h2>
              <p className="mt-4 max-w-[34rem] text-lead text-muted-foreground">
                Read the code that handles your requests, change it, or run the whole service on your own server.
              </p>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1">
              <Button size="lg" render={<a href={SOURCE_URL} />}>
                <Logo name="github" className="invert dark:invert-0" />
                Star on GitHub
              </Button>
              <Button size="lg" variant="secondary" render={<a href="/docs/self-hosting" />}>
                Run your own
              </Button>
            </div>
          </div>
        </section>
      ) : null}

      <section className="wrap my-24 md:my-32">
        <Rack tone="rack" className="rounded-3xl px-4 py-16 md:py-24">
          <div className="mx-auto flex max-w-xl flex-col items-center gap-6 rounded-2xl bg-background px-5 py-10 text-center sm:px-6 shadow-window md:px-12">
            <Mark className="size-16" />
            <h2 className="text-title font-bold">Put Your Hardware to Work</h2>
            <div className="grid w-full gap-2 sm:grid-cols-2">
              <Button size="lg" render={<a href={START} />}>
                Start now
              </Button>
              <Button size="lg" variant="secondary" render={<a href="/cli" />}>
                Add computer
              </Button>
            </div>
          </div>
        </Rack>
      </section>
    </SiteLayout>
  );
}
