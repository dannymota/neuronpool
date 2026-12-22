import type { ReactNode } from "react";

import { type AppUser, FocusLayout } from "@/components/app";
import { Rack } from "@/components/rack";
import { SiteLayout } from "@/components/site";
import { Button } from "@/components/ui/button";
import { PostForm } from "@/components/post-form";

export type MessageProps = {
  user?: AppUser | null;
  title: string;
  text: string;
  action: { href: string; label: string };
  form?: { action: string; fields: Record<string, string>; label: string } | null;
};

function Frame({ user, children }: { user?: AppUser | null; children: ReactNode }) {
  if (user) return <FocusLayout user={user}>{children}</FocusLayout>;
  return (
    <SiteLayout user={null}>
      <div className="wrap pb-10">
        <Rack tone="rack" className="flex min-h-[60svh] items-center justify-center rounded-2xl px-3 py-10 sm:px-8 sm:py-16">
          <div className="flex w-full max-w-xl justify-center rounded-2xl bg-background px-5 py-8 shadow-window sm:px-12 sm:py-12">{children}</div>
        </Rack>
      </div>
    </SiteLayout>
  );
}

export default function MessagePage({ user, title, text, action, form }: MessageProps) {
  return (
    <Frame user={user}>
      <div className="flex max-w-md flex-col items-center gap-6 text-center">
        <div>
          <h1 className="text-title font-bold">{title}</h1>
          <p className="mt-3 text-muted-foreground">{text}</p>
        </div>
        <div className={form ? "grid w-full gap-2 sm:grid-cols-2" : "contents"}>
          {form ? (
            <PostForm action={form.action} className="contents">
              {Object.entries(form.fields).map(([name, value]) => (
                <input key={name} type="hidden" name={name} value={value} />
              ))}
              <Button type="submit" size="lg">
                {form.label}
              </Button>
            </PostForm>
          ) : null}
          <Button size="lg" variant={form ? "secondary" : "default"} render={<a href={action.href} />}>
            {action.label}
          </Button>
        </div>
      </div>
    </Frame>
  );
}
