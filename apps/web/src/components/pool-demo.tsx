import { useChat } from "@ai-sdk/react";
import { createChat } from "@shadcn/helpers/ai-sdk";
import { cn } from "cn";
import { ArrowUp, Laptop, type LucideIcon, Monitor, PcCase, Server } from "lucide-react";
import type { UIMessage } from "ai";

import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item";
import { Message, MessageContent, MessageHeader } from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
} from "@/components/ui/message-scroller";

type Computer = { id: string; name: string; icon: LucideIcon; off?: boolean };

const COMPUTERS: Computer[] = [
  { id: "studio", name: "Studio Mac", icon: Server },
  { id: "gaming", name: "Gaming PC", icon: PcCase },
  { id: "travel", name: "Travel laptop", icon: Laptop },
  { id: "office", name: "Office desktop", icon: Monitor, off: true },
];

const ANSWERED_BY = ["travel", "studio", "gaming", "travel"];

const chat = createChat()
  .user("Write a SQL query for the ten customers with the most orders.")
  .assistant("SELECT c.name, COUNT(o.id) AS orders FROM customers c JOIN orders o ON o.customer_id = c.id GROUP BY c.id, c.name ORDER BY orders DESC LIMIT 10;")
  .user("Summarize in one line: the release slips a week because the payment tests fail on Safari.")
  .assistant(
    "The release moves one week while the Safari payment tests are fixed.",
  )
  .user("Make this sound less annoyed: “Per my last email, the file is attached.”")
  .sleep(500)
  .assistant("“Here’s the file again in case it got buried. Tell me if it won’t open and I’ll send it another way.”")
  .user("Name three risks of moving a database on a Friday.")
  .sleep(500)
  .assistant(
    "Nobody is around if it breaks over the weekend. A rollback takes longer with the team offline. Monday traffic arrives before the problems are found.",
  );

const FIRST = chat.get(4);
const transport = chat.transport({ delayMs: 28 });

function textOf(message: UIMessage): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function computerFor(answerIndex: number): Computer {
  return COMPUTERS.find((computer) => computer.id === ANSWERED_BY[answerIndex]) ?? COMPUTERS[0]!;
}

function ComputerRow({ computer, active, busy }: { computer: Computer; active: boolean; busy: boolean }) {
  const Icon = computer.icon;
  const state = computer.off ? "Off" : active ? (busy ? "Answering" : "Answered") : "Ready";
  return (
    <Item
      size="sm"
      role="listitem"
      className={cn("flex-nowrap gap-3 px-3 py-2.5", active && "bg-sidebar-accent shadow-lift")}
    >
      <ItemMedia>
        <Icon className={cn("size-6", active ? "text-signal" : "text-muted-foreground")} strokeWidth={1.75} />
      </ItemMedia>
      <ItemContent className="gap-0">
        <ItemTitle className={cn(computer.off && "font-normal text-muted-foreground")}>{computer.name}</ItemTitle>
        <ItemDescription className={cn(active && "text-signal")}>{state}</ItemDescription>
      </ItemContent>
    </Item>
  );
}

export function PoolDemo() {
  const { messages, sendMessage, setMessages, status } = useChat({ messages: FIRST, transport });
  const next = chat.next(messages);
  const busy = status === "submitted" || status === "streaming";
  const asked = messages.filter((message) => message.role === "user").length;
  const current = computerFor(asked - 1);

  return (
    <div className="grid overflow-hidden rounded-2xl bg-background shadow-window md:grid-cols-[17.5rem_1fr]">
      <aside className="flex flex-col bg-sidebar p-3 md:p-4">
        <p className="px-3 pt-1 pb-3 font-bold">Studio Pool</p>
        <ItemGroup className="max-md:grid max-md:grid-cols-[repeat(auto-fit,minmax(7.75rem,1fr))] has-data-[size=sm]:gap-1">
          {COMPUTERS.map((computer) => (
            <ComputerRow key={computer.id} computer={computer} active={computer.id === current.id} busy={busy} />
          ))}
        </ItemGroup>
        <Button variant="secondary" className="mt-auto w-full max-md:hidden" render={<a href="/signup?next=/dashboard/pools" />}>
          Invite
        </Button>
      </aside>
      <MessageScrollerProvider>
        <div className="flex h-124 min-w-0 flex-col md:h-132">
          <MessageScroller className="min-h-0 flex-1">
            <MessageScrollerViewport>
              <MessageScrollerContent className="gap-6 p-5 md:p-8" aria-busy={busy}>
                {messages.map((message, index) => {
                  const mine = message.role === "user";
                  const answerIndex = messages.slice(0, index).filter((item) => item.role === "assistant").length;
                  return (
                    <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={mine}>
                      <Message align={mine ? "end" : "start"}>
                        <MessageContent>
                          {mine ? null : <MessageHeader className="px-0 text-foreground">{computerFor(answerIndex).name}</MessageHeader>}
                          <Bubble variant={mine ? "muted" : "ghost"} align={mine ? "end" : "start"}>
                            <BubbleContent className={cn(mine ? "px-4 py-2.5" : "max-w-[58ch]")}>{textOf(message)}</BubbleContent>
                          </Bubble>
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                })}
              </MessageScrollerContent>
            </MessageScrollerViewport>
          </MessageScroller>
          <form
            className="p-4 pt-0 md:p-6 md:pt-0"
            onSubmit={(event) => {
              event.preventDefault();
              if (next && !busy) void sendMessage(next);
            }}
          >
            {next || busy ? (
              <InputGroup>
                <InputGroupTextarea
                  aria-label="Question"
                  readOnly
                  tabIndex={-1}
                  rows={1}
                  className="min-h-13 px-4 py-3.5"
                  value={next && !busy ? textOf(next) : ""}
                  placeholder={`${current.name} is answering`}
                />
                <InputGroupAddon align="inline-end" className="pr-2">
                  <InputGroupButton type="submit" variant="default" size="icon-sm" className="size-10" aria-label="Ask" disabled={!next || busy}>
                    <ArrowUp />
                  </InputGroupButton>
                </InputGroupAddon>
              </InputGroup>
            ) : (
              <div className="flex flex-row flex-wrap gap-2 *:grow">
                <Button size="lg" render={<a href="/signup?next=/dashboard/pools" />}>
                  Build your own
                </Button>
                <Button size="lg" type="button" variant="secondary" onClick={() => setMessages(FIRST)}>
                  Start over
                </Button>
              </div>
            )}
          </form>
        </div>
      </MessageScrollerProvider>
    </div>
  );
}
