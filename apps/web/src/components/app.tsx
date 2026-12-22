import { cn } from "cn";
import { ChevronsUpDown, CircleAlert, CircleCheck, House, MessageCircle, Server, Settings, Wallet } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";

import { Brand, SkipLink } from "@/components/brand";
import { PageAccount } from "@/components/post-form";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
} from "@/components/ui/sidebar";
import { Toaster } from "@/components/ui/toast";
import { Rack } from "@/components/rack";
import { forgetAskKeys, forgetChat } from "@/lib/ask";

export type Place = "home" | "ask" | "models" | "pools" | "computers" | "usage" | "earnings" | "org" | "settings";

const CLUSTERS = [
  { id: "home", label: "Home", icon: House, items: [{ id: "home", href: "/dashboard", label: "Home" }] },
  {
    id: "run",
    label: "Run",
    icon: MessageCircle,
    items: [
      { id: "ask", href: "/playground", label: "Ask" },
      { id: "models", href: "/dashboard/models", label: "Models" },
    ],
  },
  {
    id: "compute",
    label: "Compute",
    icon: Server,
    items: [
      { id: "pools", href: "/dashboard/pools", label: "Pools" },
      { id: "computers", href: "/dashboard/machines", label: "Computers" },
    ],
  },
  {
    id: "billing",
    label: "Billing",
    icon: Wallet,
    items: [
      { id: "earnings", href: "/dashboard/earnings", label: "Earnings" },
      { id: "usage", href: "/dashboard/usage", label: "Usage" },
    ],
  },
  {
    id: "account",
    label: "Account",
    icon: Settings,
    items: [
      { id: "settings", href: "/dashboard/settings", label: "Settings" },
      { id: "org", href: "/org/settings", label: "Organization" },
    ],
  },
] as const;

export type Flash = { text: string; ok: boolean } | null;
export type AppUser = { email: string };

export function FlashNote({ flash }: { flash: Flash }) {
  useEffect(() => {
    const url = new URL(location.href);
    const before = url.searchParams.size;
    for (const key of ["flash", "checkout", "connect"]) url.searchParams.delete(key);
    if (url.searchParams.size !== before) history.replaceState(history.state, "", url.href);
  }, []);
  if (!flash) return null;
  return (
    <Alert role="status" className={cn("items-center rounded-xl border-0", flash.ok ? "bg-accent" : "bg-[color-mix(in_oklch,var(--destructive)_12%,var(--background))]")}>
      {flash.ok ? <CircleCheck className="size-5 text-signal" /> : <CircleAlert className="size-5 text-destructive" />}
      <AlertDescription className="text-foreground">{flash.text}</AlertDescription>
    </Alert>
  );
}

const clusterOf = (place: Place) => CLUSTERS.find((cluster) => cluster.items.some((item) => item.id === place))!;

export function PageTitle({ place, name }: { place: Place; name?: string }) {
  const cluster = clusterOf(place);
  const at = cluster.items.findIndex((item) => item.id === place);
  const own = cluster.items[at]!;
  const links = (items: readonly { href: string; label: string }[]) =>
    items.map((item) => (
      <nav key={item.href} aria-label={item.label}>
        <a href={item.href} className="rounded-sm text-title text-muted-foreground transition-colors hover:text-foreground">
          {item.label}
        </a>
      </nav>
    ));
  return (
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-6 gap-y-1">
      {links(name === undefined ? cluster.items.slice(0, at) : [own])}
      <h1 className="min-w-0 text-title font-bold [overflow-wrap:anywhere]">{name ?? own.label}</h1>
      {links(name === undefined ? cluster.items.slice(at + 1) : [])}
    </div>
  );
}

function AccountMenu({ user }: { user: AppUser }) {
  const leave = useRef<HTMLFormElement>(null);
  return (
    <>
      <form ref={leave} method="post" action="/logout" onSubmit={forgetChat} hidden />
      <DropdownMenu>
        <DropdownMenuTrigger render={<SidebarMenuButton className="h-auto min-h-12" title={user.email} />}>
          <span aria-hidden="true" className="flex size-8 shrink-0 items-center justify-center rounded-md bg-primary font-bold text-primary-foreground uppercase">
            {user.email.slice(0, 1)}
          </span>
          <span className="min-w-0 flex-1 truncate">{user.email}</span>
          <ChevronsUpDown aria-hidden="true" className="text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent side="top" className="min-w-52 *:min-h-11 *:px-3">
          <p className="flex items-center text-muted-foreground [overflow-wrap:anywhere]">{user.email}</p>
          <DropdownMenuItem render={<a href="/docs" />}>Docs</DropdownMenuItem>
          <DropdownMenuItem render={<a href="/status" />}>Status</DropdownMenuItem>
          <DropdownMenuItem onClick={() => leave.current?.requestSubmit()}>Sign out</DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

export function AppLayout({
  user,
  place,
  name,
  intro,
  action,
  flash = null,
  fill = false,
  children,
}: {
  user: AppUser;
  place: Place;
  name?: string;
  intro?: ReactNode;
  action?: ReactNode;
  flash?: Flash;
  fill?: boolean;
  children: ReactNode;
}) {
  useEffect(() => void forgetAskKeys(), []);
  const here = clusterOf(place);
  return (
    <PageAccount value={user.email}>
      <SidebarProvider>
        <SkipLink />
        <Sidebar variant="inset">
          <SidebarHeader>
            <Brand href="/dashboard" className="px-2" />
          </SidebarHeader>
          <SidebarContent className="p-2">
            <SidebarMenu className="gap-1">
              {CLUSTERS.map((cluster) => (
                <SidebarMenuItem key={cluster.id}>
                  <SidebarMenuButton isActive={cluster === here} render={<a href={cluster.items[0].href} aria-current={cluster.items[0].id === place ? "page" : cluster === here ? "true" : undefined} />}>
                    <cluster.icon strokeWidth={1.75} className={cluster === here ? "text-signal" : undefined} />
                    <span className={cluster === here ? "font-bold" : undefined}>{cluster.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </SidebarContent>
          <SidebarFooter>
            <AccountMenu user={user} />
          </SidebarFooter>
        </Sidebar>
        <SidebarInset id="main" tabIndex={-1} className={cn("min-w-0 outline-none md:peer-data-[variant=inset]:rounded-2xl md:peer-data-[variant=inset]:shadow-none", fill && "h-svh overflow-hidden md:h-[calc(100svh-1rem)]")}>
          <header className="sticky top-0 z-30 flex h-14 shrink-0 items-center gap-2 bg-sidebar px-3 md:hidden">
            <SidebarTrigger className="size-11" aria-label="Menu" />
            <Brand href="/dashboard" />
          </header>
          {fill ? (
            children
          ) : (
            <div className="@container/page mx-auto flex w-full max-w-[96rem] flex-col gap-8 px-4 pt-6 pb-16 sm:px-8 md:pt-8 lg:px-10">
              <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
                <div className="min-w-0">
                  <PageTitle place={place} name={name} />
                  {intro ? <p className="mt-1.5 max-w-[62ch] text-muted-foreground [overflow-wrap:anywhere]">{intro}</p> : null}
                </div>
                {action ? <div className="flex flex-wrap gap-2">{action}</div> : null}
              </div>
              <FlashNote flash={flash} />
              {children}
            </div>
          )}
        </SidebarInset>
        <Toaster />
      </SidebarProvider>
    </PageAccount>
  );
}

export function FocusLayout({ user, children }: { user?: AppUser | null; children: ReactNode }) {
  return (
    <PageAccount value={user?.email}>
      <div className="flex min-h-dvh flex-col">
        <header className="flex h-17 items-center justify-between gap-4 px-4 sm:px-8">
          <Brand href={user ? "/dashboard" : "/"} />
          {user ? <span className="truncate text-muted-foreground" title={user.email}>
              {user.email}
            </span> : null}
        </header>
        <main className="flex flex-1 flex-col px-3 pb-3 sm:px-5 sm:pb-5">
          <Rack tone="rack" className="flex flex-1 items-center justify-center rounded-2xl px-3 py-10 sm:px-8 sm:py-16">
            <div className="flex w-full max-w-xl justify-center rounded-2xl bg-background px-5 py-8 shadow-window sm:px-12 sm:py-12">{children}</div>
          </Rack>
        </main>
        <Toaster />
      </div>
    </PageAccount>
  );
}
