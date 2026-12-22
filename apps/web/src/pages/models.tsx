import { EllipsisVertical } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { Block, Confirm, Nothing, Section, Snippet, StateWord } from "@/components/kit";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Progress } from "@/components/ui/progress";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { ActionError, send, useAction } from "@/lib/action";
import { accountHeader, pageAccount, SWITCHED_ACCOUNTS } from "@/lib/page-account";

export type ModelKindId = "chat" | "embed" | "speech" | "transcribe" | "image" | "video";
export type HeldState = "waiting" | "downloading" | "making" | "starting" | "ready" | "failed";

export type HeldModel = {
  id: string;
  name: string;
  kind: ModelKindId;
  sees?: boolean;
  quant: string | null;
  size: number;
  computer: { id: string; name: string; online: boolean };
  state: HeldState;
  done: number;
  total: number;
  waits: string | null;
  error: string | null;
};

export type ModelsProps = {
  user: AppUser;
  flash: Flash;
  computers: number;
  room: number;
  held: HeldModel[];
  search: boolean;
  found: Found[] | null;
};

type Found = { id: string; repo: string; name: string; maker: string; kind: ModelKindId; size: number | null; about: string | null; license?: string | null };
type Fit = { id: string; name: string; online: boolean; ready: boolean; memory: number; free: number; room: number; fast: number; best: string | null; fits: boolean; has: boolean };
type Details = { model: Found & { earns?: string | null; sees?: boolean; versions: { quant: string | null; size: number; memory: number; made?: boolean }[] }; computers: Fit[] };

const KINDS: { id: ModelKindId; label: string }[] = [
  { id: "chat", label: "Chat" },
  { id: "embed", label: "Document Search" },
  { id: "image", label: "Pictures" },
  { id: "speech", label: "Speech" },
  { id: "transcribe", label: "Transcription" },
  { id: "video", label: "Video" },
];

const PROBLEMS: Record<string, string> = {
  no_space: "Disk full. Free space, then retry.",
  no_memory: "Not enough memory. Remove it, then pick a smaller version.",
  download_failed: "Download stopped. Check its internet, then retry.",
  file_gone: "File no longer offered, or its owner must grant access. Pick another version.",
  file_too_big: "Its drive cannot hold a file this large. Format it as exFAT, NTFS, APFS or ext4.",
  damaged: "File damaged. Retry.",
  engine_failed: "Engine failed to start. Restart NeuronPool there, then retry.",
  start_failed: "Model failed to start. Restart NeuronPool there, then retry.",
  unsupported: "Model type not supported on this computer. Remove it.",
  keeps_stopping: "Model keeps stopping. Close other programs there, or pick a smaller version.",
  folder_locked: "Models folder is locked on that computer. Allow NeuronPool to write to it, then retry.",
  make_failed: "Version failed to build. Remove it, then pick another.",
  needs_software: "Missing software. NeuronPool on that computer names what to install.",
};

const ADD_PROBLEMS: Record<string, string> = {
  account_changed: SWITCHED_ACCOUNTS,
  host_needs_update: "That computer runs its own engine. Add the model there.",
  too_big: "Version too big for this computer.",
  too_many_models: "Computer full. Remove a model first.",
  unknown_version: "Version no longer offered. Pick another.",
  unknown_model: "Model no longer offered.",
  needs_permission: "Maker requires access approval. Can’t be added here.",
  no_files: "No runnable files published.",
  unreachable: "Model library unreachable. Retry shortly.",
};

const MAKERS: Record<string, string> = {
  qwen: "Qwen",
  google: "Google",
  openai: "OpenAI",
  "meta-llama": "Meta",
  mistralai: "Mistral AI",
  microsoft: "Microsoft",
  "ibm-granite": "IBM",
  nvidia: "NVIDIA",
  liquidai: "Liquid AI",
  huggingfacetb: "Hugging Face",
  thinkingmachines: "Thinking Machines",
  "deepseek-ai": "DeepSeek",
  "black-forest-labs": "Black Forest Labs",
  stabilityai: "Stability AI",
};

const FIRST_LOOK = 12;
const COMPUTERS_SHOWN = 8;
const HOPELESS = new Set(["no_memory", "unsupported", "make_failed", "file_gone"]);

export function sizeCopy(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 1e10 ? 0 : 1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1e6))} MB`;
}

export function memoryCopy(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(gb >= 9.95 ? 0 : 1)} GB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

const ADD_AT_ONCE = 300;

function tooFast(res: Response): string | null {
  if (res.status !== 429) return null;
  const wait = Math.ceil(Number(res.headers.get("retry-after")));
  return wait > 0 ? `Too many requests. Retry in ${wait} ${wait === 1 ? "second" : "seconds"}.` : "Too many requests. Retry in a minute.";
}

async function ask<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.status === 401) throw new ActionError("Signed out. Sign in again.", true);
  if (!res.ok) throw new ActionError(tooFast(res) ?? ADD_PROBLEMS[json.error ?? ""] ?? "Model library unreachable. Retry shortly.");
  return json as T;
}

async function post<T = unknown>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, { method: "POST", headers: { accept: "application/json", "content-type": "application/json", ...accountHeader(pageAccount()) }, body: JSON.stringify(body) });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.ok) return json as T;
  if (res.status === 401) throw new ActionError("Signed out. Sign in again.", true);
  throw new ActionError(tooFast(res) ?? ADD_PROBLEMS[json.error ?? ""] ?? "Failed. Try again.");
}

type AddedTo = { host: string; ok: boolean; error?: string };

export function addedCopy(results: AddedTo[]): string {
  const refused = results.filter((result) => !result.ok);
  if (refused.length === 0) return "";
  const added = results.length - refused.length;
  const why = ADD_PROBLEMS[refused[0]!.error ?? ""] ?? "Failed. Try again.";
  if (results.length === 1) return why;
  const reasons = new Set(refused.map((result) => result.error));
  const rest = `${refused.length} ${refused.length === 1 ? "computer" : "computers"} couldn’t take it${reasons.size === 1 ? `. ${why}` : "."}`;
  return added > 0 ? `Added to ${added} ${added === 1 ? "computer" : "computers"}. ${rest}` : rest;
}

async function addToMany(hosts: string[], model: { repo: string; id: string; quant?: string }): Promise<AddedTo[]> {
  const results: AddedTo[] = [];
  for (let at = 0; at < hosts.length; at += ADD_AT_ONCE) {
    const answer = await post<{ results: AddedTo[] }>("/v1/library/add", { ...model, hosts: hosts.slice(at, at + ADD_AT_ONCE) });
    results.push(...answer.results);
  }
  return results;
}

const AWAY = { waiting: "Starts once online", starting: "Starts once online", downloading: "Continues once online", making: "Continues once online", ready: "Offline" } as const;

function percentOf(model: HeldModel): number {
  const whole = model.state === "making" ? model.size : model.total;
  return whole > 0 ? Math.min(100, Math.round((model.done / whole) * 100)) : 0;
}

function stateCopy(model: HeldModel): string {
  if (model.waits && (model.computer.online || model.state !== "waiting")) return model.waits;
  if (!model.computer.online && model.state !== "failed") return AWAY[model.state];
  if (model.state === "downloading") return `Downloading, ${percentOf(model)}%`;
  if (model.state === "making") return `Building, ${percentOf(model)}%`;
  if (model.state === "starting") return model.done > 0 ? `Getting the engine, ${Math.min(99, model.done)}%` : "Starting";
  if (model.state === "waiting") return "Starting soon";
  if (model.state === "failed") return PROBLEMS[model.error ?? ""] ?? "Error on this computer. Restart NeuronPool there, then retry.";
  return "Ready";
}

function appHref(model: HeldModel): string {
  if (model.kind === "chat") return `/docs/coding-agents?model=${encodeURIComponent(model.id)}`;
  return model.kind === "embed" ? "/docs#addresses" : "/docs#media";
}

function HeldRow({ model, refresh }: { model: HeldModel; refresh: () => void }) {
  const { busy, run } = useAction();
  const [removing, setRemoving] = useState(false);
  const path = `/v1/hosts/${encodeURIComponent(model.computer.id)}/models`;
  const running = model.state === "ready" && !model.waits;
  const making = model.state === "making";
  return (
    <TableRow>
      <TableCell className="whitespace-normal">
        <span className="block font-bold [overflow-wrap:anywhere]">{model.name}</span>
        <span className="block font-normal text-muted-foreground">
          {KINDS.find((kind) => kind.id === model.kind)?.label}, {model.sees ? "reads pictures, " : ""}
          {sizeCopy(model.size)}
        </span>
      </TableCell>
      <TableCell label="Computer" className="whitespace-normal [overflow-wrap:anywhere]">{model.computer.name}</TableCell>
      <TableCell label="State" className="min-w-40 whitespace-normal">
        {running ? <StateWord tone={model.computer.online ? "on" : "off"}>{stateCopy(model)}</StateWord> : <span className={model.state === "failed" ? "text-destructive" : "text-muted-foreground"}>{stateCopy(model)}</span>}
        {model.computer.online && !model.waits && (model.state === "downloading" || making) ? (
          <Progress value={percentOf(model)} aria-label={`${making ? "Building" : "Downloading"} ${model.name} ${making ? "on" : "to"} ${model.computer.name}`} className="mt-2" />
        ) : null}
      </TableCell>
      <TableCell className="text-right">
        <span className="flex items-center justify-end gap-1 font-normal">
          {running && model.kind === "chat" ? (
            <Button variant="ghost" aria-label={`Ask ${model.name}`} render={<a href={`/playground?pool=mine&model=${encodeURIComponent(model.id)}`} />}>
              Ask
            </Button>
          ) : null}
          {model.state === "failed" && !HOPELESS.has(model.error ?? "") ? (
            <Button variant="secondary" disabled={busy} onClick={() => void run(() => post(`${path}/retry`, { model: model.id }), refresh)}>
              Retry
            </Button>
          ) : null}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={`More for ${model.name} on ${model.computer.name}`} />}>
              <EllipsisVertical />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {running ? <DropdownMenuItem render={<a href={appHref(model)} />}>Use in app</DropdownMenuItem> : null}
              <DropdownMenuItem variant="destructive" onClick={() => setRemoving(true)}>
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
        <Confirm shown={{ open: removing, onOpenChange: setRemoving }} title={`Remove ${model.name} from ${model.computer.name}?`} confirm="Remove" act={() => post(`${path}/remove`, { model: model.id })} done={refresh}>
          {model.computer.name} deletes its copy.
        </Confirm>
      </TableCell>
    </TableRow>
  );
}

function HeldTable({ held, refresh }: { held: HeldModel[]; refresh: () => void }) {
  const [all, setAll] = useState(false);
  const shown = all ? held : held.slice(0, FIRST_LOOK);
  return (
    <>
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Model</TableHead>
          <TableHead>Computer</TableHead>
          <TableHead>State</TableHead>
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {shown.map((model) => (
          <HeldRow key={`${model.computer.id} ${model.id}`} model={model} refresh={refresh} />
        ))}
      </TableBody>
    </Table>
    {shown.length < held.length ? (
      <Button variant="secondary" className="w-fit" onClick={() => setAll(true)}>
        Show all {held.length}
      </Button>
    ) : null}
    </>
  );
}

function byModel(held: HeldModel[], order: string[]): HeldModel[][] {
  const groups = new Map<string, HeldModel[]>();
  for (const model of held) groups.set(model.id, [...(groups.get(model.id) ?? []), model]);
  const place = (copies: HeldModel[]) => order.indexOf(copies[0]!.id);
  const ready = (model: HeldModel) => Number(model.state === "ready");
  return [...groups.values()].sort((a, b) => place(a) - place(b)).map((copies) => copies.sort((a, b) => ready(a) - ready(b)));
}

function firstOrder(held: HeldModel[]): string[] {
  const unsettled = new Set(held.filter((model) => model.state !== "ready").map((model) => model.id));
  return [...new Set([...held.filter((model) => unsettled.has(model.id)), ...held].map((model) => model.id))];
}

function foundCopy(model: Found, tooBig: boolean): string {
  const about = model.about ?? `By ${MAKERS[model.maker] ?? model.maker}`;
  const sized = model.size ? `${about}${about.endsWith(".") ? "" : ","} ${sizeCopy(model.size)}` : about;
  return tooBig ? `${sized}${sized.endsWith(".") ? "" : "."} Too big for your computers` : sized;
}

function fitCopy(fit: Fit, version: { size: number; memory: number } | null): string {
  if (fit.has) return "Installed";
  if (!fit.ready) return "Runs its own engine. Add the model there";
  if (!version) return `Too big. ${memoryCopy(fit.free)} free`;
  if (version.size > fit.room) return `Too big. Needs ${memoryCopy(version.memory)}, ${memoryCopy(fit.free)} free`;
  const uses = `Uses ${memoryCopy(version.memory)} of ${memoryCopy(fit.memory)}`;
  return version.size > fit.fast ? `Fits, but slower: part runs on the processor. ${uses}` : `Fits. ${uses}`;
}

function AddDialog({ found, onClose, onAdded, onSome }: { found: Found | null; onClose: () => void; onAdded: () => void; onSome: () => void }) {
  const [details, setDetails] = useState<Details | null>(null);
  const [problem, setProblem] = useState("");
  const [quant, setQuant] = useState("");
  const [adding, setAdding] = useState("");
  const [everyone, setEveryone] = useState(false);
  const [shown, setShown] = useState<Found | null>(found);
  if (found && found !== shown) setShown(found);

  useEffect(() => {
    if (!found) return;
    let stale = false;
    setDetails(null);
    setProblem("");
    setQuant("");
    setEveryone(false);
    ask<Details>(`/v1/library/model?repo=${encodeURIComponent(found.repo)}&id=${encodeURIComponent(found.id)}`)
      .then((next) => {
        if (!stale) setDetails(next);
      })
      .catch((error: unknown) => {
        if (!stale) setProblem(error instanceof ActionError ? error.message : "Model library unreachable. Retry shortly.");
      });
    return () => {
      stale = true;
    };
  }, [found]);

  const versions = details?.model.versions ?? [];
  const picked = versions.find((version) => version.quant === quant) ?? null;
  const canRun = (fit: Fit) => fit.ready && !fit.has && (picked ? picked.size <= fit.room : fit.fits);
  const computers = [...(details?.computers ?? [])].sort((a, b) => Number(canRun(b)) - Number(canRun(a)));
  const able = computers.filter(canRun);

  function add(fits: Fit[], mark: string) {
    if (!shown) return;
    setAdding(mark);
    setProblem("");
    addToMany(
      fits.map((fit) => fit.id),
      { repo: shown.repo, id: shown.id, ...(quant ? { quant } : {}) },
    )
      .then((results) => {
        const said = addedCopy(results);
        if (!said) return onAdded();
        setProblem(said);
        const took = new Set(results.filter((result) => result.ok).map((result) => result.host));
        if (took.size === 0) return;
        setDetails((now) => (now ? { ...now, computers: now.computers.map((fit) => (took.has(fit.id) ? { ...fit, has: true } : fit)) } : now));
        onSome();
      })
      .catch((error: unknown) => setProblem(error instanceof ActionError ? error.message : "Failed. Try again."))
      .finally(() => setAdding(""));
  }

  return (
    <Dialog open={found !== null} onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto text-base sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="pr-10 text-lead font-bold [overflow-wrap:anywhere]">{shown?.name}</DialogTitle>
          <DialogDescription className="text-base">{["Pick a computer.", details?.model.sees ? "Reads pictures." : "", details?.model.earns ? `Version ${details.model.earns} earns on the network.` : ""].filter(Boolean).join(" ")}</DialogDescription>
        </DialogHeader>
        {problem ? <p role="alert">{problem}</p> : null}
        {able.length > 1 ? (
          <Button size="lg" disabled={adding !== ""} onClick={() => add(able, "all")}>
            {adding === "all" ? "Adding" : `Add to all ${able.length} computers`}
          </Button>
        ) : null}
        {details ? (
          computers.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {(everyone ? computers : computers.slice(0, COMPUTERS_SHOWN)).map((fit) => {
                const version = picked ?? versions.find((option) => fit.fits && option.quant === fit.best) ?? versions[0] ?? null;
                const fitting = canRun(fit);
                return (
                  <li key={fit.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl bg-muted px-4 py-3">
                    <div className="min-w-0 grow basis-40">
                      <p className="font-bold [overflow-wrap:anywhere]">{fit.name}</p>
                      <p className="text-muted-foreground">{fitCopy(fit, version)}</p>
                    </div>
                    {fitting ? (
                      <Button variant={able.length > 1 ? "secondary" : "default"} className={able.length > 1 ? "bg-background" : undefined} aria-label={`Add to ${fit.name}`} disabled={adding !== ""} onClick={() => add([fit], fit.id)}>
                        {adding === fit.id ? "Adding" : "Add"}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : (
            <div className="flex flex-col items-start gap-4">
              <p>No computer to run it.</p>
              <Button render={<a href="/dashboard/machines#add" />}>Add computer</Button>
            </div>
          )
        ) : problem ? null : (
          <div className="flex flex-col gap-2" aria-busy="true">
            <Skeleton className="h-16 rounded-xl" />
            <Skeleton className="h-16 rounded-xl" />
          </div>
        )}
        {!everyone && computers.length > COMPUTERS_SHOWN ? (
          <Button variant="secondary" onClick={() => setEveryone(true)}>
            Show all {computers.length}
          </Button>
        ) : null}
        {details?.model.repo ? (
          <a className="w-fit py-2 font-bold underline underline-offset-4" href={`https://huggingface.co/${details.model.repo}`} target="_blank" rel="noreferrer">
            {details.model.license ? `License: ${details.model.license}` : "Model details"}
          </a>
        ) : null}
        {versions.length > 1 && details && details.computers.length > 0 ? (
          <Accordion>
            <AccordionItem value="version">
              <AccordionTrigger>Version</AccordionTrigger>
              <AccordionContent className="flex flex-col gap-3">
                {picked?.made ? <p>Made on your computer{details.model.sees ? ", words only" : ""}.</p> : versions[0]!.memory < versions.at(-1)!.memory * 0.8 ? <p>Smaller: less memory, slightly less accurate.</p> : null}
                <NativeSelect aria-label="Version" className="w-full" value={quant} onChange={(event) => setQuant(event.target.value)}>
                  <NativeSelectOption value="">Best fit</NativeSelectOption>
                  {versions.map((version) => (
                    <NativeSelectOption key={version.quant ?? "only"} value={version.quant ?? ""}>
                      {`${version.quant ?? "Standard"}, ${version.made ? "about " : ""}${sizeCopy(version.size)}`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function Finder({ room, computers, start, onAdded }: { room: number; computers: number; start: Found[] | null; onAdded: () => void }) {
  const [kind, setKind] = useState<ModelKindId>("chat");
  const [words, setWords] = useState("");
  const [found, setFound] = useState<Found[] | null>(start);
  const [problem, setProblem] = useState("");
  const [again, setAgain] = useState(0);
  const [picked, setPicked] = useState<Found | null>(null);
  const [all, setAll] = useState(false);
  const first = useRef(true);
  const given = useRef(start !== null);
  const shown = found && !all && !words.trim() ? found.slice(0, FIRST_LOOK) : found;

  useEffect(() => {
    if (given.current) {
      given.current = false;
      first.current = false;
      return;
    }
    let stale = false;
    const wait = setTimeout(
      () => {
        setProblem("");
        ask<{ models: Found[] }>(`/v1/library/search?kind=${kind}&q=${encodeURIComponent(words.trim())}`)
          .then((next) => {
            if (!stale) setFound(next.models);
          })
          .catch((error: unknown) => {
            if (stale) return;
            setFound([]);
            setProblem(error instanceof ActionError ? error.message : "Model library unreachable. Retry shortly.");
          });
      },
      first.current ? 0 : 250,
    );
    first.current = false;
    return () => {
      stale = true;
      clearTimeout(wait);
    };
  }, [kind, words, again]);

  return (
    <Section title="Add Model" intro="Every open model, sized to each computer.">
      <div className="flex flex-col gap-3">
        <Input type="search" aria-label="Search models" placeholder="Qwen, Gemma" value={words} onChange={(event) => setWords(event.target.value)} autoComplete="off" spellCheck={false} className="h-12" />
        <ToggleGroup aria-label="Model type" deselectable={false} value={[kind]} onValueChange={(value) => (value[0] ? setKind(value[0] as ModelKindId) : undefined)} spacing={2} className="flex w-full flex-wrap">
          {KINDS.map((item) => (
            <ToggleGroupItem key={item.id} value={item.id} className="min-h-11 bg-muted px-4 data-pressed:bg-foreground data-pressed:text-background">
              {item.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </div>
      <div className="flex min-h-64 flex-col gap-4" aria-live="polite" aria-busy={found === null}>
        {found === null || shown === null ? (
          <div className="grid gap-2 @2xl/page:grid-cols-2 @6xl/page:grid-cols-3">
            {[0, 1, 2, 3, 4, 5].map((row) => (
              <Skeleton key={row} className="h-20 rounded-xl" />
            ))}
          </div>
        ) : problem ? (
          <Nothing title="Model Library Unreachable" action={<Button onClick={() => setAgain((count) => count + 1)}>Retry</Button>}>
            {problem}
          </Nothing>
        ) : found.length === 0 ? (
          <Nothing title="No Matches">Shorten the name, or paste a Hugging Face link.</Nothing>
        ) : (
          <ul className="grid gap-2 @2xl/page:grid-cols-2 @6xl/page:grid-cols-3">
            {shown.map((model) => {
              const tooBig = computers > 0 && model.size !== null && model.size > room;
              return (
                <li key={`${model.id}|${model.repo}`} className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl bg-muted px-5 py-4">
                  <div className="min-w-0 grow basis-40">
                    <p className="font-bold [overflow-wrap:anywhere]">{model.name}</p>
                    <p className="text-muted-foreground [overflow-wrap:anywhere]">
                      {foundCopy(model, tooBig)}
                    </p>
                  </div>
                  <Button variant="secondary" className="bg-background" aria-label={model.maker ? `Add ${model.name} by ${MAKERS[model.maker] ?? model.maker}` : `Add ${model.name}`} onClick={() => setPicked(model)}>
                    Add
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {found && shown && shown.length < found.length ? (
          <Button variant="secondary" className="w-fit" onClick={() => setAll(true)}>
            Show more
          </Button>
        ) : null}
      </div>
      <AddDialog
        found={picked}
        onClose={() => setPicked(null)}
        onAdded={() => {
          setPicked(null);
          onAdded();
        }}
        onSome={onAdded}
      />
    </Section>
  );
}

export default function Models({ user, flash, computers, room, held: first, search, found }: ModelsProps) {
  const [held, setHeld] = useState(first);
  const [order, setOrder] = useState(() => firstOrder(first));
  const [tick, setTick] = useState(0);
  const moving = held.some((model) => model.state !== "ready" && model.state !== "failed");
  const top = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (tick === 0 && !moving) return;
    let stale = false;
    const wait = setTimeout(
      () => {
        ask<{ models: HeldModel[] }>("/v1/library")
          .then((next) => {
            if (stale) return;
            setHeld(next.models);
            if (next.models.some((model) => model.state !== "ready" && model.state !== "failed")) setTick((count) => count + 1);
          })
          .catch((error: unknown) => {
            if (stale) return;
            if (error instanceof ActionError && error.signedOut) return location.reload();
            setTick((count) => count + 1);
          });
      },
      tick === 0 ? 2000 : 2500,
    );
    return () => {
      stale = true;
      clearTimeout(wait);
    };
  }, [tick, moving]);

  function refresh() {
    void ask<{ models: HeldModel[] }>("/v1/library")
      .then((next) => {
        setHeld(next.models);
        setOrder(firstOrder(next.models));
        setTick((count) => count + 1);
        top.current?.scrollIntoView({ block: "start" });
      })
      .catch(() => send("GET", "/v1/library").catch(() => undefined));
  }

  return (
    <AppLayout user={user} place="models" intro="Load open models. Run them here or in your apps." flash={flash}>
      {computers === 0 ? (
        <Nothing title="Add a Computer First" action={<Button render={<a href="/dashboard/machines#add" />}>Add computer</Button>}>
          Models run on your computers.
        </Nothing>
      ) : null}
      <div ref={top} className="scroll-mt-20 empty:hidden">
        {held.length > 0 ? (
          <Block title="On Your Computers">
            <HeldTable held={byModel(held, order).flat()} refresh={refresh} />
          </Block>
        ) : null}
      </div>
      {search ? <Finder room={room} computers={computers} start={found} onAdded={refresh} /> : (
        <Section title="Use Models From Ollama" intro="This server works without internet. Run this on a computer with Ollama to share its models.">
          <Snippet label="Paste into Terminal" text="NEURONPOOL_RUNNER=ollama neuronpool serve" />
        </Section>
      )}
    </AppLayout>
  );
}
