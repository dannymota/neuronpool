import { type ComponentProps, createContext, useContext, useEffect, useRef, useState } from "react";

import { cn } from "cn";

import { toast } from "@/components/ui/toast";
import { PAGE_ACCOUNT_FIELD } from "@/lib/page-account";
import { rememberSent, restoreUnsent } from "@/lib/unsent";

export const PageAccount = createContext<string | undefined>(undefined);

export function PostForm({ children, onSubmit, className, ...props }: Omit<ComponentProps<"form">, "method">) {
  const email = useContext(PageAccount);
  const [sending, setSending] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (form.current && restoreUnsent(form.current, email)) toast.warning("Signed out, so not saved. Check it and send again.");
    const back = () => setSending(false);
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, [email]);
  return (
    <form
      {...props}
      ref={form}
      method="post"
      className={cn(className, sending && "[&_[type=submit]]:opacity-50")}
      aria-busy={sending || undefined}
      onSubmit={(event) => {
        onSubmit?.(event);
        if (event.defaultPrevented) return;
        if (sending) event.preventDefault();
        else {
          rememberSent(event.currentTarget, email);
          setTimeout(() => setSending(true));
        }
      }}
    >
      {email ? <input type="hidden" name={PAGE_ACCOUNT_FIELD} value={email} /> : null}
      <div inert={sending} className="contents">
        {children}
      </div>
    </form>
  );
}
