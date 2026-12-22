import { Menu } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";

import { Brand, SkipLink } from "@/components/brand";
import { Button } from "@/components/ui/button";
import { useHosted } from "@/lib/hosted";
import { SOURCE_URL } from "@/lib/source";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

const NAV = [
  { href: "/#how", label: "How It Works" },
  { href: "/cli", label: "Add Computer" },
  { href: "/pricing", label: "Pricing" },
  { href: "/docs", label: "Docs" },
];

const FOOTER = [
  {
    title: "Product",
    links: [
      { href: "/cli", label: "Add Computer" },
      { href: "/pricing", label: "Pricing" },
      { href: "/playground", label: "Ask" },
      { href: "/status", label: "Status" },
      { href: "/benchmarks", label: "Speed" },
    ],
  },
  {
    title: "Developers",
    links: [
      { href: "/docs", label: "Docs" },
      { href: "/docs/coding-agents", label: "Connect Apps" },
      { href: "/docs/self-hosting", label: "Self-Hosting" },
      { href: "/verify", label: "Verify Build" },
      ...(SOURCE_URL ? [{ href: SOURCE_URL, label: "GitHub" }] : []),
    ],
  },
  {
    title: "Legal",
    links: [
      { href: "/security/trust-levels", label: "Security" },
      { href: "/privacy", label: "Privacy" },
      { href: "/terms", label: "Terms" },
      { href: "/retention", label: "Retention" },
    ],
  },
];

const OWN_FOOTER = FOOTER.map((group) => (group.title === "Legal" ? { title: "Security", links: [{ href: "/security/trust-levels", label: "Trust Levels" }] } : group));

export type SiteUser = { email: string } | null;

function authHref(kind: "login" | "signup", next?: string): string {
  return next ? `/${kind}?next=${encodeURIComponent(next)}` : `/${kind}`;
}

function useSignedIn(user: SiteUser): boolean {
  const [signedIn, setSignedIn] = useState(user !== null);
  useEffect(() => {
    if (user) return;
    const abort = new AbortController();
    fetch("/v1/auth/me", { signal: abort.signal, headers: { accept: "application/json" } })
      .then((res) => (res.ok ? (res.json() as Promise<{ account?: unknown }>) : null))
      .then((body) => setSignedIn(Boolean(body?.account)))
      .catch(() => undefined);
    return () => abort.abort();
  }, [user]);
  return signedIn;
}

export function SiteHeader({ user, next }: { user: SiteUser; next?: string }) {
  const signedIn = useSignedIn(user);
  return (
    <header className="@container/header sticky top-0 z-40 bg-background/85 backdrop-blur-md">
      <div className="wrap flex h-17 items-center justify-between gap-4">
        <div className="flex @min-[64rem]/header:flex-1">
          <Brand compact />
        </div>
        <nav aria-label="Site" className="hidden shrink-0 items-center gap-1 @min-[64rem]/header:flex">
          {NAV.map((item) => (
            <Button key={item.href} variant="ghost" className="font-normal" render={<a href={item.href} />}>
              {item.label}
            </Button>
          ))}
        </nav>
        <div className="flex items-center justify-end gap-2 @min-[64rem]/header:min-w-max @min-[64rem]/header:flex-1">
          {signedIn ? (
            <Button className="@max-[19.5rem]/header:hidden" render={<a href="/dashboard" />}>
              Dashboard
            </Button>
          ) : (
            <>
              <Button variant="secondary" className="@max-[40rem]/header:hidden" render={<a href={authHref("login", next)} />}>
                Sign in
              </Button>
              <Button className="@max-[19.5rem]/header:hidden" render={<a href={authHref("signup", next)} />}>
                Create account
              </Button>
            </>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="@min-[64rem]/header:hidden" aria-label="Menu" />}>
              <Menu />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {NAV.map((item) => (
                <DropdownMenuItem key={item.href} render={<a href={item.href} />}>
                  {item.label}
                </DropdownMenuItem>
              ))}
              {signedIn ? (
                <DropdownMenuItem render={<a href="/dashboard" />}>Dashboard</DropdownMenuItem>
              ) : (
                <>
                  <DropdownMenuItem render={<a href={authHref("login", next)} />}>Sign in</DropdownMenuItem>
                  <DropdownMenuItem render={<a href={authHref("signup", next)} />}>Create account</DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </header>
  );
}

export function SiteFooter() {
  const footer = useHosted() ? FOOTER : OWN_FOOTER;
  return (
    <footer className="bg-muted">
      <div className="wrap grid gap-x-8 gap-y-10 py-14 sm:grid-cols-3 lg:grid-cols-[2fr_1fr_1fr_1fr]">
        <Brand className="self-start sm:max-lg:col-span-3" />
        {footer.map((group) => (
          <nav key={group.title} aria-label={group.title} className="flex flex-col">
            <h2 className="mb-1 font-bold">{group.title}</h2>
            {group.links.map((link) => (
              <a key={link.href} href={link.href} className="w-fit py-2.5 text-muted-foreground hover:text-foreground hover:underline">
                {link.label}
              </a>
            ))}
          </nav>
        ))}
      </div>
    </footer>
  );
}

export function SiteLayout({ user, next, children }: { user: SiteUser; next?: string; children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      <SkipLink />
      <SiteHeader user={user} next={next} />
      <main id="main" tabIndex={-1} className="flex-1 outline-none">
        {children}
      </main>
      <SiteFooter />
    </div>
  );
}
