import { useEffect, useId, useState } from "react";

import { Logo } from "@/components/brand";
import { Code, DocSection, DocsLayout } from "@/components/docs";
import { CopyButton, Facts } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export type AgentsProps = { origin: string; models: { id: string; name: string }[] };

type Setup = { steps: string[]; code?: { title: string; text: string }; note?: string };
type Values = { origin: string; key: string; model: string };

const APPS: { id: string; name: string; logo?: string; mono?: boolean; setup: (values: Values) => Setup }[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    logo: "claudecode",
    setup: ({ origin, key, model }) => ({
      steps: ["Paste this into Terminal.", "Run claude in your project folder."],
      code: {
        title: "Paste into Terminal",
        text: `export ANTHROPIC_BASE_URL="${origin}"\nexport ANTHROPIC_AUTH_TOKEN="${key}"\nexport ANTHROPIC_API_KEY=""\nexport ANTHROPIC_MODEL="${model}"\nexport ANTHROPIC_DEFAULT_SONNET_MODEL="${model}"\nexport ANTHROPIC_DEFAULT_HAIKU_MODEL="${model}"\nexport ANTHROPIC_CUSTOM_HEADERS="X-NeuronPool-Route: pool"`,
      },
      note: "To keep it, put the same names and values under env in ~/.claude/settings.json.",
    }),
  },
  {
    id: "cursor",
    name: "Cursor",
    logo: "cursor",
    mono: true,
    setup: () => ({
      steps: [
        "Sign in to Cursor, then open Settings and Models.",
        "Turn on OpenAI API Key and paste your pool key.",
        "Turn on Override OpenAI Base URL and paste the address.",
        "Choose Add model and paste the model name.",
        "Pick that model in Chat or Agent.",
      ],
      note: "Tab completion and Cloud Agents always use Cursor’s own models.",
    }),
  },
  {
    id: "cline",
    name: "Cline",
    logo: "cline",
    mono: true,
    setup: () => ({
      steps: ["Open Cline’s settings and set API Provider to OpenAI Compatible.", "Paste the address, your pool key and the model name.", "Add a custom header named X-NeuronPool-Route with the value pool."],
    }),
  },
  {
    id: "kilo-code",
    name: "Kilo Code",
    logo: "kilocode",
    mono: true,
    setup: () => ({
      steps: ["Open Kilo Code’s settings and add a profile.", "Set API Provider to OpenAI Compatible.", "Paste the address, your pool key and the model name."],
    }),
  },
  {
    id: "open-webui",
    name: "Open WebUI",
    logo: "openwebui",
    mono: true,
    setup: () => ({
      steps: ["Open Admin Panel, Settings, then Connections.", "Add an OpenAI connection with the address and your pool key.", "Save. Pool models appear in the model list."],
    }),
  },
  {
    id: "other",
    name: "Another App",
    setup: () => ({
      steps: ["Find the OpenAI Compatible, Custom OpenAI or Base URL setting.", "Paste the address, your pool key and the model name."],
    }),
  },
];

function Copyable({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-muted py-3 pr-3 pl-5">
      <div className="min-w-0">
        <p className="text-muted-foreground">{label}</p>
        <p className="font-bold [overflow-wrap:anywhere]">{value}</p>
      </div>
      <CopyButton text={value} />
    </div>
  );
}

export default function Agents({ origin, models }: AgentsProps) {
  const [key, setKey] = useState("");
  const [model, setModel] = useState(models[0]?.id ?? "gpt-oss-20b");
  const [mine, setMine] = useState<AgentsProps["models"]>([]);
  useEffect(() => {
    const asked = new URLSearchParams(location.search).get("model")?.slice(0, 200) ?? "";
    if (asked) {
      setMine([{ id: asked, name: asked }]);
      setModel(asked);
    }
    void fetch("/docs/coding-agents/models", { headers: { accept: "application/json" } })
      .then((res) => (res.ok ? (res.json() as Promise<{ models: AgentsProps["models"] }>) : null))
      .then((json) => {
        const own = json?.models ?? [];
        if (own.length === 0) return;
        setMine((before) => [...own, ...before.filter((item) => !own.some((other) => other.id === item.id))]);
        if (!asked) setModel(own[0]!.id);
      })
      .catch(() => undefined);
  }, []);
  const choices = [...mine, ...models.filter((item) => !mine.some((other) => other.id === item.id))];
  const keyId = useId();
  const modelId = useId();
  const values = { origin, key: key.trim() || "sk-neuronpool-", model };
  return (
    <DocsLayout
      path="/docs/coding-agents"
      title="Connect Apps"
      intro="Run coding apps on pool compute."
      toc={[
        { id: "key", label: "Key and Model" },
        { id: "your-app", label: "App" },
        { id: "check", label: "Test" },
        { id: "help", label: "Troubleshooting" },
      ]}
    >
      <DocSection id="key" title="Key and Model">
        <div className="grid gap-5 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor={keyId}>Pool key</FieldLabel>
            <Input id={keyId} value={key} onChange={(event) => setKey(event.target.value)} placeholder="sk-neuronpool-" autoComplete="off" spellCheck={false} />
            <FieldDescription>
              Create one on{" "}
              <a className="link" href="/dashboard/pools">
                your pool’s page
              </a>
              . Stays in this tab.
            </FieldDescription>
          </Field>
          <Field>
            <FieldLabel htmlFor={modelId}>Model</FieldLabel>
            <NativeSelect id={modelId} className="w-full" value={model} onChange={(event) => setModel(event.target.value)}>
              {choices.map((item) => (
                <NativeSelectOption key={item.id} value={item.id}>
                  {item.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <FieldDescription>Must run on a pool computer.</FieldDescription>
          </Field>
        </div>
      </DocSection>
      <DocSection id="your-app" title="App">
        <Tabs defaultValue="claude-code" className="gap-6">
          <TabsList aria-label="App" className="grid h-auto! w-full grid-cols-1 gap-2 min-[20rem]:grid-cols-2 bg-transparent p-0 sm:grid-cols-3">
            {APPS.map((app) => (
              <TabsTrigger key={app.id} value={app.id} className="min-h-16 justify-start gap-3 rounded-xl bg-muted px-4 whitespace-normal text-foreground data-[selected]:bg-accent data-[selected]:text-signal dark:data-[selected]:bg-accent dark:data-[selected]:text-signal">
                {app.logo ? <Logo name={app.logo} mono={app.mono} /> : null}
                <span className="text-left leading-tight">{app.name}</span>
              </TabsTrigger>
            ))}
          </TabsList>
          {APPS.map((app) => {
            const setup = app.setup(values);
            return (
              <TabsContent key={app.id} value={app.id} className="flex flex-col gap-5">
                <ol className="flex list-decimal flex-col gap-2 pl-6">
                  {setup.steps.map((step) => (
                    <li key={step}>{step}</li>
                  ))}
                </ol>
                {setup.code ? (
                  <div className="rounded-2xl bg-muted">
                    <Code code={setup.code.text} />
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    <Copyable label="Address" value={`${origin}/v1`} />
                    <Copyable label="Key" value={values.key} />
                    <Copyable label="Model" value={model} />
                  </div>
                )}
                {setup.note ? <p className="max-w-[62ch] text-muted-foreground">{setup.note}</p> : null}
              </TabsContent>
            );
          })}
        </Tabs>
      </DocSection>
      <DocSection id="check" title="Test">
        <p className="max-w-[62ch]">Sends one short question. X-NeuronPool-Pool in the reply means your pool answered.</p>
        <div className="rounded-2xl bg-muted">
          <Code
            code={`curl -i ${origin}/v1/chat/completions \\\n  -H "Authorization: Bearer ${values.key}" \\\n  -H "X-NeuronPool-Route: pool" \\\n  -H "Content-Type: application/json" \\\n  -d '{"model":"${model}","messages":[{"role":"user","content":"Say hello."}]}'`}
          />
        </div>
      </DocSection>
      <DocSection id="help" title="Troubleshooting">
        <Facts
          rows={[
            { label: "No computer available", value: "Turn one on, or switch models" },
            { label: "Asks for credits", value: "Use a pool key" },
            { label: "Pool busy", value: "Wait, or add a computer" },
            { label: "Coding answers cut short", value: "Pick gpt-oss 20B or Qwen3 30B" },
          ]}
        />
        <Button variant="secondary" className="w-fit" render={<a href="/docs/pool-limits" />}>
          Pool limits
        </Button>
      </DocSection>
    </DocsLayout>
  );
}
