import { cn } from "cn";
import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";

import { CopyButton } from "@/components/kit";
import { SiteLayout, type SiteUser } from "@/components/site";
import { useHosted } from "@/lib/hosted";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const GROUPS = [
  {
    title: "Get Started",
    links: [
      { href: "/cli", label: "Add Computer" },
      { href: "/docs/coding-agents", label: "Connect Apps" },
      { href: "/docs", label: "API" },
      { href: "/docs/pool-limits", label: "Pool Limits" },
    ],
  },
  {
    title: "Security",
    links: [
      { href: "/security/trust-levels", label: "How Security Works" },
      { href: "/docs/verifiable-inference", label: "Answer Checks" },
      { href: "/verify", label: "Verify Build" },
    ],
  },
  {
    title: "Speed",
    links: [
      { href: "/benchmarks", label: "Results" },
      { href: "/docs/benchmark-methodology", label: "How We Measure" },
    ],
  },
  {
    title: "Run Your Own",
    links: [{ href: "/docs/self-hosting", label: "Self-Hosting" }],
  },
  {
    title: "Legal",
    links: [
      { href: "/privacy", label: "Privacy Policy" },
      { href: "/terms", label: "Terms of Service" },
      { href: "/retention", label: "Data Retention" },
    ],
  },
];

export type TocItem = { id: string; label: string };

function DocsLinks({ current }: { current: string }) {
  const hosted = useHosted();
  return (
    <div className="flex flex-col gap-6">
      {GROUPS.filter((group) => hosted || group.title !== "Legal").map((group) => (
        <div key={group.title}>
          <p className="px-3 font-bold">{group.title}</p>
          <ul className="mt-1">
            {group.links.map((link) => (
              <li key={link.href}>
                <a
                  href={link.href}
                  aria-current={link.href === current ? "page" : undefined}
                  className={cn("block rounded-md px-3 py-2", link.href === current ? "bg-accent font-bold text-signal" : "text-muted-foreground hover:bg-muted hover:text-foreground")}
                >
                  {link.label}
                </a>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

export function DocsLayout({ user = null, path, title, intro, toc = [], children }: { user?: SiteUser; path: string; title: string; intro?: ReactNode; toc?: TocItem[]; children: ReactNode }) {
  return (
    <SiteLayout user={user} next={path}>
      <div className={cn("wrap grid gap-x-12 pb-24 lg:grid-cols-[14rem_minmax(0,1fr)]", toc.length > 1 && "xl:grid-cols-[14rem_minmax(0,1fr)_13rem]")}>
        <nav aria-label="Docs" className="sticky top-17 hidden max-h-[calc(100dvh-4.25rem)] self-start overflow-y-auto py-10 lg:block">
          <DocsLinks current={path} />
        </nav>
        <div className="min-w-0 pt-4 lg:pt-10">
          <Collapsible className="mb-8 rounded-lg bg-muted lg:hidden print:hidden">
            <CollapsibleTrigger className="group flex min-h-14 w-full items-center justify-between gap-4 rounded-lg px-5 font-bold">
              All Docs
              <ChevronDown aria-hidden="true" className="size-4 text-muted-foreground group-aria-expanded:rotate-180" />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <nav aria-label="All docs" className="px-2 pb-5">
                <DocsLinks current={path} />
              </nav>
            </CollapsibleContent>
          </Collapsible>
          <h1 className="text-title font-bold">{title}</h1>
          {intro ? <div className="mt-4 max-w-[60ch] text-lead text-muted-foreground">{intro}</div> : null}
          <div className="mt-10 flex flex-col gap-12">{children}</div>
        </div>
        {toc.length > 1 ? (
          <nav aria-label="On this page" className="sticky top-17 hidden max-h-[calc(100dvh-4.25rem)] self-start overflow-y-auto py-10 xl:block">
            <p className="font-bold">On This Page</p>
            <ul className="mt-2 flex flex-col gap-2 text-muted-foreground">
              {toc.map((item) => (
                <li key={item.id}>
                  <a href={`#${item.id}`} className="hover:text-foreground hover:underline">
                    {item.label}
                  </a>
                </li>
              ))}
            </ul>
          </nav>
        ) : null}
      </div>
    </SiteLayout>
  );
}

export type CodeTab = { id: string; label: ReactNode; code: string };

export function CodeTabs({ tabs, label, className }: { tabs: CodeTab[]; label: string; className?: string }) {
  return (
    <Tabs defaultValue={tabs[0]?.id} className={cn("gap-0 overflow-hidden rounded-2xl bg-muted", className)}>
      <div className="px-3 pt-3">
        <TabsList aria-label={label} className="flex-wrap justify-start bg-transparent p-0">
          {tabs.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id} className="flex-none">
              {tab.label}
            </TabsTrigger>
          ))}
        </TabsList>
      </div>
      {tabs.map((tab) => (
        <TabsContent key={tab.id} value={tab.id}>
          <Code code={tab.code} />
        </TabsContent>
      ))}
    </Tabs>
  );
}

export function Code({ code, className }: { code: string; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-3 p-5 sm:flex-row sm:items-start sm:justify-between", className)}>
      <pre tabIndex={0} className="min-w-0 flex-1 overflow-x-auto leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
        {code}
      </pre>
      <CopyButton text={code} variant="default" className="self-start" />
    </div>
  );
}

export function DocSection({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} aria-label={title} className="flex scroll-mt-24 flex-col gap-4">
      <h2 className="text-lead font-bold">{title}</h2>
      {children}
    </section>
  );
}
