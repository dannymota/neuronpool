import { cn } from "cn";
import { Check, Copy } from "lucide-react";
import { type ReactElement, type ReactNode, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { toast } from "@/components/ui/toast";
import { copyText } from "@/lib/copy";
import { useAction } from "@/lib/action";

export function Section({ id, title, intro, action, children, className }: { id?: string; title: string; intro?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <section id={id} aria-label={title} className={cn("flex scroll-mt-20 flex-col gap-5", className)}>
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
        <div className="max-w-[62ch]">
          <h2 className="text-lead font-bold">{title}</h2>
          {intro ? <p className="mt-1 text-muted-foreground">{intro}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

export function Block({ id, title, intro, action, children, className }: { id?: string; title: string; intro?: ReactNode; action?: ReactNode; children?: ReactNode; className?: string }) {
  return (
    <section id={id} aria-label={title} data-slot="block" className={cn("group/block flex min-w-0 scroll-mt-20 flex-col gap-4 rounded-2xl bg-muted p-3 **:data-[slot=input]:bg-background **:data-[slot=native-select]:bg-background **:data-[slot=textarea]:bg-background sm:p-4", className)}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2 px-2">
        <div className="min-w-0 max-w-[62ch] flex-1 basis-28 py-2">
          <h2 className="text-lead font-bold [overflow-wrap:anywhere]">{title}</h2>
          {intro ? <p className="mt-1 text-muted-foreground">{intro}</p> : null}
        </div>
        {action ? <div className="flex min-h-11 items-center">{action}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function Topic({ id, title, intro, children }: { id?: string; title: string; intro?: ReactNode; children: ReactNode }) {
  return (
    <section id={id} aria-label={title} className="grid scroll-mt-20 gap-4 @4xl/page:grid-cols-3 @4xl/page:gap-8">
      <div className="@4xl/page:pt-5">
        <h2 className="text-lead font-bold">{title}</h2>
        {intro ? <p className="mt-1 max-w-[62ch] text-muted-foreground">{intro}</p> : null}
      </div>
      <Panel className="flex min-w-0 flex-col gap-6 self-start @4xl/page:col-span-2">{children}</Panel>
    </section>
  );
}

export function CopyRow({ label, text, children }: { label: string; text: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div className="min-w-0 flex-1 basis-40">
        <p className="font-bold">{label}</p>
        <p className="text-muted-foreground [overflow-wrap:anywhere]">{text}</p>
      </div>
      {children ?? <CopyButton text={text} />}
    </div>
  );
}

export function Panel({ className, children }: { className?: string; children: ReactNode }) {
  return <div data-slot="block" className={cn("rounded-2xl bg-muted p-5 sm:p-6 **:data-[slot=input]:bg-background **:data-[slot=native-select]:bg-background **:data-[slot=textarea]:bg-background", className)}>{children}</div>;
}

export function Figure({ label, value, note, strong = false, children }: { label: string; value: string; note?: string; strong?: boolean; children?: ReactNode }) {
  return (
    <div className={cn("flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1 rounded-2xl px-5 py-4 @xl:flex-col @xl:flex-nowrap @xl:items-stretch @xl:justify-start @xl:p-5", strong ? "bg-primary text-primary-foreground" : "bg-muted")}>
      <p className="font-bold">{label}</p>
      <p className={cn("font-bold [overflow-wrap:anywhere]", value.length > 7 ? "text-lead" : "text-title")}>{value}</p>
      {note ? <p className={cn("basis-full @xl:basis-auto", strong ? "opacity-90" : "text-muted-foreground")}>{note}</p> : null}
      {children ? <div className="mt-3 basis-full empty:hidden @xl:basis-auto">{children}</div> : null}
    </div>
  );
}

export function Nothing({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <Empty className="rounded-2xl bg-muted px-6 py-10 in-data-[slot=block]:rounded-xl in-data-[slot=block]:bg-background">
      <EmptyHeader className="max-w-md">
        <EmptyTitle className="font-bold">{title}</EmptyTitle>
        {children ? <EmptyDescription>{children}</EmptyDescription> : null}
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  );
}

export function CopyButton({ text, label = "Copy", className, variant = "secondary" }: { text: string; label?: string; className?: string; variant?: "secondary" | "default" | "ghost" }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant={variant}
      className={className}
      onClick={() => {
        void copyText(text).then((done) => {
          if (!done) return void toast.error("Copy blocked by the browser. Select the text instead.");
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        });
      }}
    >
      {copied ? <Check /> : <Copy />}
      <span aria-live="polite">{copied ? "Copied" : label}</span>
    </Button>
  );
}

export function Snippet({ text, label, on = "paper" }: { text: string; label?: string; on?: "paper" | "mist" }) {
  return (
    <div className={cn("overflow-hidden rounded-xl", on === "paper" ? "bg-muted" : "bg-background")}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 pt-2 pr-2 pl-5">
        <span className="font-bold">{label ?? "Commands"}</span>
        <CopyButton text={text} variant="ghost" />
      </div>
      <pre className="overflow-x-auto px-5 pt-1 pb-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</pre>
    </div>
  );
}

export function Confirm({ trigger, shown, title, children, confirm, act, done }: { trigger?: ReactElement; shown?: { open: boolean; onOpenChange: (open: boolean) => void }; title: string; children: ReactNode; confirm: string; act: () => Promise<unknown>; done?: () => void }) {
  const { busy, run } = useAction();
  return (
    <AlertDialog {...shown}>
      {trigger ? <AlertDialogTrigger render={trigger} /> : null}
      <AlertDialogContent className="data-[size=default]:max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-lead font-bold">{title}</AlertDialogTitle>
          <AlertDialogDescription>{children}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter className="flex flex-row flex-wrap gap-2 *:grow">
          <AlertDialogCancel variant="secondary">Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void run(act, done)}>
            {confirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function Facts({ rows }: { rows: { label: string; value: ReactNode }[] }) {
  return (
    <dl className="flex flex-col gap-3">
      {rows.map((row) => (
        <div key={row.label} className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="font-bold [overflow-wrap:anywhere]">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function StateWord({ tone, children }: { tone: "on" | "off" | "bad"; children: ReactNode }) {
  return (
    <span className={cn("inline-flex max-w-full shrink-0 items-center gap-2", tone === "on" ? "font-bold text-signal" : tone === "bad" ? "font-bold text-destructive" : "text-muted-foreground")}>
      <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", tone === "on" ? "bg-primary" : tone === "bad" ? "bg-destructive" : "bg-muted-foreground")} />
      {children}
    </span>
  );
}
