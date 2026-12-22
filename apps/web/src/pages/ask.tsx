import { useChat } from "@ai-sdk/react";
import { cn } from "cn";
import { ArrowUp, ChevronDown, ImagePlus, Square, X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

import { AppLayout, type AppUser, PageTitle } from "@/components/app";
import { Answer } from "@/components/answer";
import { SiteLayout } from "@/components/site";
import { Rack } from "@/components/rack";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupTextarea } from "@/components/ui/input-group";
import { Message, MessageContent, MessageHeader } from "@/components/ui/message";
import { MessageScroller, MessageScrollerContent, MessageScrollerItem, MessageScrollerProvider, MessageScrollerViewport } from "@/components/ui/message-scroller";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { ASK_NOW, type AskMessage, type AskTarget, fetchPlaces, type Place, type PlacesView, poolTransport, saveChat, savedChat, savedPick, savePick, SIGNED_OUT } from "@/lib/ask";

import { MOST_PICTURES, type Picture, pictureFrom } from "@/lib/pictures";

export type AskProps = { user: AppUser | null; places: Place[]; names: Record<string, string>; modelNames: Record<string, string>; question: string; pool?: string; model?: string };

const IDEAS = ["Draft a commit message for a bug fix.", "Compare two ways to cache an API response.", "Explain compound interest in three sentences."];

function textOf(message: AskMessage): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}

function picturesOf(message: AskMessage): string[] {
  return message.parts.flatMap((part) => (part.type === "file" && part.mediaType.startsWith("image/") ? [part.url] : []));
}

function thoughtOf(message: AskMessage): string {
  return message.parts.map((part) => (part.type === "reasoning" ? part.text : "")).join("");
}

function Thinking({ text, now }: { text: string; now: boolean }) {
  return (
    <Collapsible className="mb-3">
      <CollapsibleTrigger className="group flex min-h-11 items-center gap-2 text-muted-foreground hover:text-foreground">
        {now ? "Thinking" : "Thought"}
        <ChevronDown aria-hidden className="size-4 transition-transform group-aria-expanded:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className="max-h-80 max-w-[60ch] overflow-y-auto pb-3 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{text}</p>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Picker({ id, label, value, onChange, children, className }: { id: string; label: string; value: string; onChange: (value: string) => void; children: ReactNode; className?: string }) {
  return (
    <NativeSelect id={id} aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} className={cn("w-full", className)}>
      {children}
    </NativeSelect>
  );
}

const LOOK_AGAIN_MS = 5_000;

function usePlaces(first: PlacesView, owner: string | null): PlacesView {
  const [shown, setShown] = useState(first);
  const [looks, setLooks] = useState(0);
  const coming = shown.places.some((place) => place.coming);

  useEffect(() => {
    if (owner === null) return;
    let stale = false;
    const look = () =>
      fetchPlaces(owner)
        .then((next) => {
          if (!stale) setShown(next);
        })
        .catch(() => undefined)
        .finally(() => {
          if (!stale) setLooks((count) => count + 1);
        });
    const back = () => {
      if (document.visibilityState === "visible") void look();
    };
    const wait = coming ? setTimeout(() => (document.hidden ? undefined : void look()), LOOK_AGAIN_MS) : undefined;
    document.addEventListener("visibilitychange", back);
    return () => {
      stale = true;
      clearTimeout(wait);
      document.removeEventListener("visibilitychange", back);
    };
  }, [owner, coming, looks]);

  return shown;
}

function Chat({ user, places: firstPlaces, names: firstNames, modelNames: firstModelNames, question, pool, model: asked }: AskProps) {
  const { places, names, modelNames } = usePlaces({ places: firstPlaces, names: firstNames, modelNames: firstModelNames }, user?.email ?? null);
  const [placeId, setPlaceId] = useState(pool ?? (places.find((place) => place.models.length > 0) ?? places[0])?.id ?? "");
  const place = places.find((item) => item.id === placeId) ?? places[0];
  const [picked, setPicked] = useState(asked ?? "");
  const [key, setKey] = useState("");
  const [draft, setDraft] = useState(question);
  const model = place?.models.includes(picked) ? picked : (place?.models[0] ?? "");
  const target = useRef<AskTarget | null>(null);
  target.current = place ? { place, model, owner: user?.email ?? "", key, names } : null;
  const [transport] = useState(() =>
    poolTransport(() => {
      if (!target.current) throw new Error("Create a pool first.");
      return target.current;
    }),
  );
  const { messages, sendMessage, setMessages, status, stop, error, clearError } = useChat<AskMessage>({ transport });
  const busy = status === "submitted" || status === "streaming";
  const canAsk = Boolean(place && model && (place.kind !== "key" || key.trim()));
  const sees = place?.sees?.includes(model) ?? false;
  const [pictures, setPictures] = useState<Picture[]>([]);
  const [pictureProblem, setPictureProblem] = useState("");
  const chooser = useRef<HTMLInputElement>(null);

  async function addPictures(files: File[]) {
    setPictureProblem("");
    try {
      const made = await Promise.all(files.slice(0, MOST_PICTURES).map(pictureFrom));
      setPictures((held) => [...held, ...made].slice(-MOST_PICTURES));
    } catch (problem) {
      setPictureProblem((problem as Error).message);
    }
  }

  const [cut, setCut] = useState(false);
  const [restored, setRestored] = useState(false);
  const chat = { owner: user?.email ?? "", place: placeId, model, messages, answering: busy };
  const latest = useRef(chat);
  latest.current = chat;

  function send(text: string) {
    const clean = text.trim();
    const shown = sees ? pictures : [];
    if ((!clean && shown.length === 0) || busy || !canAsk) return;
    clearError();
    setCut(false);
    setDraft("");
    setPictures([]);
    setPictureProblem("");
    void sendMessage(clean ? { text: clean, files: shown } : { files: shown });
  }

  useEffect(() => {
    let waiting: string | null = null;
    try {
      waiting = sessionStorage.getItem(ASK_NOW);
      sessionStorage.removeItem(ASK_NOW);
    } catch {
      waiting = null;
    }
    setRestored(true);
    if (waiting) {
      if (canAsk) send(waiting);
      else setDraft(waiting);
      return;
    }
    if (pool || asked) return;
    const last = savedPick(user?.email ?? "");
    if (last && places.some((item) => item.id === last.place && item.models.length > 0)) {
      setPlaceId(last.place);
      setPicked(last.model);
    }
    const saved = question ? null : savedChat(user?.email ?? "");
    if (!saved) return;
    if (places.some((item) => item.id === saved.place)) setPlaceId(saved.place);
    setPicked(saved.model);
    setMessages(saved.messages);
    setCut(saved.answering);
  }, []);

  useEffect(() => {
    if (restored) saveChat(latest.current);
  }, [restored, status, messages.length, placeId, model]);

  useEffect(() => {
    const keep = () => saveChat(latest.current);
    window.addEventListener("pagehide", keep);
    return () => window.removeEventListener("pagehide", keep);
  }, []);

  const blocked = !place
    ? { text: "Join a pool or bring a computer online.", href: "/dashboard/pools", label: "Get Started" }
    : place.kind !== "key" && place.models.length === 0
      ? {
          text: place.coming
            ? place.coming
            : place.online
            ? place.kind === "mine"
              ? "Computers online. No chat model loaded."
              : `Computers in ${place.name} online. No chat model loaded.`
            : place.paused
              ? (place.why ?? `Computers in ${place.name} paused. Resume one.`)
              : place.kind === "mine"
                ? "Your computers are offline."
                : `No computers online in ${place.name}.`,
          href: place.online ? "/dashboard/models" : place.kind === "mine" ? "/dashboard/machines" : `/pools/${place.id}`,
          label: place.coming ? "View models" : place.online ? "Add model" : place.kind === "mine" ? "View computers" : "View pool",
        }
      : null;

  return (
    <MessageScrollerProvider>
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="flex flex-wrap items-center gap-3 px-4 pt-6 pb-4 sm:px-8 md:pt-8 lg:px-10">
          <div className="mr-auto max-xl:order-first">{user ? <PageTitle place="ask" /> : <h1 className="text-title font-bold">Ask</h1>}</div>
          <div className="flex w-full flex-wrap gap-2 empty:hidden xl:w-2xl">
          {places.length > 1 || place?.kind === "anyone" ? (
            <div className="min-w-44 flex-1">
              <Picker id="ask-place" label="Who answers" value={place?.id ?? ""} onChange={(next) => {
                setPlaceId(next);
                savePick({ owner: user?.email ?? "", place: next, model: picked });
              }}>
                {places.map((item) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {item.name}
                  </NativeSelectOption>
                ))}
              </Picker>
            </div>
          ) : null}
          {place && place.models.length > 0 ? (
            <div className="min-w-44 flex-1">
              <Picker id="ask-model" label="Model" value={model} onChange={(next) => {
                setPicked(next);
                savePick({ owner: user?.email ?? "", place: place.id, model: next });
              }}>
                {place.models.map((item) => (
                  <NativeSelectOption key={item} value={item}>
                    {modelNames[item] ?? item}
                  </NativeSelectOption>
                ))}
              </Picker>
            </div>
          ) : null}
          </div>
          {messages.length > 0 ? (
            <Button variant="secondary" className="max-xl:order-first max-xl:ml-auto" disabled={busy} onClick={() => {
                setMessages([]);
                setCut(false);
              }}>
              New chat
            </Button>
          ) : null}
        </div>

        {messages.length === 0 ? (
          <Rack tone="amber" className="mx-4 flex min-h-0 flex-1 flex-col rounded-2xl sm:mx-8 lg:mx-10">
            <div className="flex min-h-0 flex-1 flex-col items-center overflow-y-auto p-4 sm:p-8">
            <div className="my-auto w-full max-w-lg rounded-2xl bg-background p-5 shadow-window sm:p-7">
              {blocked ? (
                <div className="flex flex-col items-start gap-4">
                  <p className="max-w-full text-lead font-bold wrap-anywhere">{blocked.text}</p>
                  <Button size="lg" render={<a href={blocked.href} />}>
                    {blocked.label}
                  </Button>
                </div>
              ) : (
                <>
                  <p className="text-lead font-bold wrap-anywhere">{place?.kind === "pool" ? `Ask ${place.name}` : place?.prices?.[model] ? `1,000 Answers for ${place.prices[model]}` : "Ask Anything"}</p>
                  {user ? null : (
                    <Button size="lg" className="mt-4 w-full" render={<a href="/login?next=/playground" />}>
                      Sign in to ask
                    </Button>
                  )}
                  {place?.kind === "key" ? (
                    <Field className="mt-6">
                      <FieldLabel htmlFor="ask-key">{user ? "Key" : "Or use a key"}</FieldLabel>
                      <Input id="ask-key" type="password" autoComplete="off" spellCheck={false} value={key} onChange={(event) => setKey(event.target.value)} placeholder="sk-neuronpool-" />
                    </Field>
                  ) : null}
                  <div className={cn("mt-4 flex flex-col gap-2", !user && !key.trim() && "hidden")}>
                    {IDEAS.map((idea) => (
                      <Button
                        key={idea}
                        type="button"
                        variant="secondary"
                        className="h-auto min-h-12 justify-start px-4 py-3 text-left font-normal whitespace-normal [overflow-wrap:anywhere]"
                        onClick={() => (canAsk && place?.kind !== "anyone" ? send(idea) : setDraft(idea))}
                      >
                        {idea}
                      </Button>
                    ))}
                  </div>
                </>
              )}
            </div>
            </div>
          </Rack>
        ) : (
          <MessageScroller className="min-h-0 flex-1">
            <MessageScrollerViewport>
              <MessageScrollerContent className="mx-auto w-full max-w-3xl gap-7 px-4 py-6 sm:px-8" aria-busy={busy}>
                {messages.map((message, index) => {
                  const mine = message.role === "user";
                  const text = textOf(message);
                  const thought = thoughtOf(message);
                  const working = busy && index === messages.length - 1;
                  return (
                    <MessageScrollerItem key={message.id} messageId={message.id} scrollAnchor={mine}>
                      <Message align={mine ? "end" : "start"}>
                        <MessageContent>
                          {mine ? null : <MessageHeader className="px-0 text-foreground">{message.metadata?.by ?? "Answer"}</MessageHeader>}
                          <Bubble variant={mine ? "muted" : "ghost"} align={mine ? "end" : "start"}>
                            <BubbleContent className={cn(mine ? "px-4 py-2.5 whitespace-pre-wrap" : "max-w-[60ch]")}>
                              {thought ? <Thinking text={thought} now={working && !text} /> : null}
                              {picturesOf(message).map((url, at) => (
                                <img key={at} src={url} alt="Your picture" className="my-1.5 max-h-64 max-w-full rounded-lg" />
                              ))}
                              {mine ? text : text ? <Answer text={text} /> : working ? (thought ? null : "Answering") : "No answer returned."}
                            </BubbleContent>
                          </Bubble>
                        </MessageContent>
                      </Message>
                    </MessageScrollerItem>
                  );
                })}
                {status === "submitted" ? <p className="text-muted-foreground">Finding a free computer</p> : null}
              </MessageScrollerContent>
            </MessageScrollerViewport>
          </MessageScroller>
        )}

        <div className="mx-auto w-full max-w-3xl px-4 pt-4 pb-5 sm:px-8">
          {error || cut ? (
            <Alert role="alert" className="mb-3 rounded-xl border-0 bg-[color-mix(in_oklch,var(--destructive)_12%,var(--background))]">
              <AlertDescription className="text-foreground">{error ? error.message : "Reload stopped the answer. Ask again."}
                {error?.message === SIGNED_OUT ? (
                  <a className="link ml-2" href="/login" target="_blank" rel="noopener">
                    Sign in
                  </a>
                ) : null}
              </AlertDescription>
            </Alert>
          ) : null}
          {pictureProblem ? (
            <p role="alert" className="mb-3">
              {pictureProblem}
            </p>
          ) : null}
          {sees && pictures.length > 0 ? (
            <ul className="mb-3 flex flex-wrap gap-3">
              {pictures.map((picture, at) => (
                <li key={picture.url} className="relative">
                  <img src={picture.url} alt={picture.filename ?? "Picture"} className="size-20 rounded-lg object-cover" />
                  <Button type="button" variant="secondary" size="icon-sm" className="absolute -top-2 -right-2 size-8 rounded-full" aria-label="Remove picture" onClick={() => setPictures((held) => held.filter((_, other) => other !== at))}>
                    <X />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              send(draft);
            }}
          >
            <InputGroup>
              {sees ? (
                <InputGroupAddon align="inline-start" className="self-end pb-2 pl-2.5">
                  <input
                    ref={chooser}
                    type="file"
                    accept="image/*"
                    multiple
                    hidden
                    onChange={(event) => {
                      void addPictures([...(event.target.files ?? [])]);
                      event.target.value = "";
                    }}
                  />
                  <InputGroupButton type="button" variant="ghost" size="icon-sm" className="size-10" aria-label="Add picture" title="Add picture" onClick={() => chooser.current?.click()}>
                    <ImagePlus />
                  </InputGroupButton>
                </InputGroupAddon>
              ) : null}
              <InputGroupTextarea
                aria-label="Your question"
                rows={1}
                value={draft}
                placeholder="Ask anything"
                className={cn("max-h-48 min-h-14 px-5 py-4", sees && "pl-2")}
                onChange={(event) => setDraft(event.target.value)}
                onPaste={(event) => {
                  const files = [...event.clipboardData.files].filter((file) => file.type.startsWith("image/"));
                  if (!sees || files.length === 0) return;
                  event.preventDefault();
                  void addPictures(files);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  send(draft);
                }}
              />
              <InputGroupAddon align="inline-end" className="self-end pr-2.5 pb-2">
                {busy ? (
                  <InputGroupButton type="button" variant="default" size="icon-sm" className="size-10" aria-label="Stop" onClick={() => void stop()}>
                    <Square />
                  </InputGroupButton>
                ) : (
                  <InputGroupButton type="submit" variant="default" size="icon-sm" className="size-10" aria-label="Ask" disabled={!canAsk || (!draft.trim() && !(sees && pictures.length > 0))}>
                    <ArrowUp />
                  </InputGroupButton>
                )}
              </InputGroupAddon>
            </InputGroup>
          </form>
        </div>
      </div>
    </MessageScrollerProvider>
  );
}

export default function Ask({ user, places, names, modelNames, question, pool, model }: AskProps) {
  if (user) {
    return (
      <AppLayout user={user} place="ask" fill>
        <Chat user={user} places={places} names={names} modelNames={modelNames} question={question} pool={pool} model={model} />
      </AppLayout>
    );
  }
  return (
    <SiteLayout user={null} next="/playground">
      <div className="wrap flex h-[calc(100svh-6rem)] min-h-160 flex-col pb-6">
        <Chat user={null} places={places} names={names} modelNames={modelNames} question={question} pool={pool} model={model} />
      </div>
    </SiteLayout>
  );
}
