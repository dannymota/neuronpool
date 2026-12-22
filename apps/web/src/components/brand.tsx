import { cn } from "cn";

export const MARK_PATH = "M16 47V17h8.4l15.2 18.6V17H48v30h-8.4L24.400 28.400V47z";

export function Mark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className={cn("size-8 shrink-0", className)}>
      <rect width="64" height="64" rx="15" fill="#f5a300" />
      <path d={MARK_PATH} fill="#121213" />
    </svg>
  );
}

export function Brand({ href = "/", className, compact = false }: { href?: string; className?: string; compact?: boolean }) {
  return (
    <a href={href} className={cn("flex min-h-11 items-center gap-2.5 rounded-md text-base font-bold tracking-tight", className)}>
      <Mark />
      <span className={compact ? "max-[24rem]:sr-only" : undefined}>NeuronPool</span>
    </a>
  );
}

export function Logo({ name, className, mono = false }: { name: string; className?: string; mono?: boolean }) {
  return (
    <img
      src={`/_app/media/logos/${name}.svg`}
      alt=""
      width={24}
      height={24}
      loading="lazy"
      decoding="async"
      className={cn("size-6 shrink-0", mono && "dark:invert", className)}
    />
  );
}

export function SkipLink() {
  return (
      <a href="#main" className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:m-3 focus:rounded-md focus:bg-primary focus:px-4 focus:py-2 focus:text-primary-foreground">
        Skip to content
      </a>
  );
}
