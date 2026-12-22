import type { ReactNode } from "react";

import { cn } from "cn";

import { SiteFooter } from "@/components/site";
import { Brand } from "@/components/brand";
import { Rack } from "@/components/rack";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Card, CardContent } from "@/components/ui/card";

const ART = [
  { text: "Turn these notes into three bullet points.", mine: true, className: "rotate-[2deg]" },
  { text: "Scope agreed. Owner named. Deadline set.", by: "Studio Mac", className: "rotate-[-2deg]" },
  { text: "Suggest a name for a job that rotates logs.", mine: true, className: "rotate-[1deg]" },
  { text: "rotate-logs-nightly", by: "Gaming PC", className: "rotate-[-1.5deg]" },
];

export function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <>
      <div className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-muted p-5 md:p-10">
        <Brand />
        <main className="w-full max-w-sm md:max-w-4xl">
          <Card className="overflow-hidden p-0">
            <CardContent className="grid p-0 md:grid-cols-2">
              <div className="flex flex-col justify-center p-6 md:min-h-128 md:p-8">{children}</div>
              <Rack tone="rack" className="hidden md:block">
                <div aria-hidden="true" className="flex h-full flex-col justify-center gap-8 px-8">
                  {ART.map((line) => (
                    <Bubble key={line.text} align={line.mine ? "end" : "start"} variant={line.mine ? "default" : "outline"} className={cn("max-w-80", line.className)}>
                      <BubbleContent className="rounded-2xl px-5 py-4 shadow-window">
                        {line.by ? <span className="block font-bold">{line.by}</span> : null}
                        {line.text}
                      </BubbleContent>
                    </Bubble>
                  ))}
                </div>
              </Rack>
            </CardContent>
          </Card>
        </main>
      </div>
      <SiteFooter />
    </>
  );
}
