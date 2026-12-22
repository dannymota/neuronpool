import { type FormEvent, useState } from "react";

import { Panel } from "@/components/kit";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { PostForm } from "@/components/post-form";

export type PolicyDoc = {
  models?: { allow?: string[] };
  routes?: { allow?: string[] };
  min_trust?: string;
  max_tokens?: number;
  max_rpm?: number;
  retention_days?: number | null;
  dlp?: Record<string, unknown> & { builtin_action?: string };
};

const ROUTES = [
  { id: "pool", label: "Organization pools" },
  { id: "prefer-pool", label: "Pools, then network" },
  { id: "self", label: "Own computers" },
  { id: "public", label: "Network" },
];

const pretty = (doc: PolicyDoc) => JSON.stringify(doc, null, 2);

function parse(text: string): PolicyDoc | null {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as PolicyDoc) : null;
  } catch {
    return null;
  }
}

function toggled(list: string[], id: string, on: boolean): string[] {
  return on ? [...list, id] : list.filter((item) => item !== id);
}

export function PolicyForm({ orgId, doc, prior, draft, models, managed, canManage }: { orgId: string; doc: PolicyDoc; prior: string; draft: string | null; models: string[]; managed: boolean; canManage: boolean }) {
  const [text, setText] = useState(draft ?? pretty(doc));
  const [broken, setBroken] = useState(false);
  const current = parse(text);
  const rules = current ?? {};
  const off = !canManage || !current;

  function change(next: Partial<PolicyDoc>) {
    const merged: PolicyDoc = { ...rules, ...next };
    for (const key of Object.keys(merged) as (keyof PolicyDoc)[]) if (merged[key] === undefined) delete merged[key];
    setText(pretty(merged));
  }

  const number = (value: string) => (value.trim() === "" ? undefined : Math.max(1, Math.round(Number(value))));
  const allowedModels = rules.models?.allow;
  const allowedRoutes = rules.routes?.allow?.length ? rules.routes.allow : ROUTES.map((route) => route.id);
  const choices = [...new Set([...models, ...(allowedModels ?? [])])];

  return (
    <PostForm
      action="/org/policy"
      className="flex flex-col gap-5"
      onSubmit={(event: FormEvent) => {
        if (current) return;
        event.preventDefault();
        setBroken(true);
      }}
    >
      <input type="hidden" name="org" value={orgId} />
      <input type="hidden" name="prior" value={prior} />
      <Panel>
        <FieldGroup className="gap-8">
          <FieldSet disabled={off}>
            <FieldLegend className="font-bold">Allowed computers</FieldLegend>
            <div className="grid gap-3 sm:grid-cols-2">
              {ROUTES.map((route) => (
                <Field key={route.id} orientation="horizontal">
                  <Checkbox
                    id={`route-${route.id}`}
                    disabled={off}
                    checked={allowedRoutes.includes(route.id)}
                    onCheckedChange={(checked) => {
                      const next = toggled(allowedRoutes, route.id, checked === true);
                      if (next.length > 0) change({ routes: { allow: next } });
                    }}
                  />
                  <FieldLabel htmlFor={`route-${route.id}`} className="font-normal">
                    {route.label}
                  </FieldLabel>
                </Field>
              ))}
            </div>
          </FieldSet>
          <FieldSet disabled={off}>
            <FieldLegend className="font-bold">Allowed models</FieldLegend>
            <Field orientation="horizontal">
              <Checkbox
                id="all-models"
                disabled={off}
                checked={allowedModels === undefined}
                onCheckedChange={(checked) => change({ models: checked === true ? undefined : { allow: choices } })}
              />
              <FieldLabel htmlFor="all-models" className="font-normal">
                All, including new
              </FieldLabel>
            </Field>
            {allowedModels ? (
              <div className="grid gap-3 sm:grid-cols-2">
                {choices.map((model) => (
                  <Field key={model} orientation="horizontal">
                    <Checkbox
                      id={`model-${model}`}
                      disabled={off}
                      checked={allowedModels.includes(model)}
                      onCheckedChange={(checked) => change({ models: { allow: toggled(allowedModels, model, checked === true) } })}
                    />
                    <FieldLabel htmlFor={`model-${model}`} className="font-normal">
                      {model}
                    </FieldLabel>
                  </Field>
                ))}
              </div>
            ) : null}
          </FieldSet>
          <div className="grid gap-6 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="rule-tokens">Max answer, tokens</FieldLabel>
              <Input
                id="rule-tokens"
                type="number"
                min="1"
                disabled={off}
                placeholder="No limit"
                value={rules.max_tokens?.toString() ?? ""}
                onChange={(event) => change({ max_tokens: number(event.target.value) })}
                className="bg-background"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="rule-rpm">Requests per minute, per key</FieldLabel>
              <Input
                id="rule-rpm"
                type="number"
                min="1"
                disabled={off}
                placeholder="No limit"
                value={rules.max_rpm?.toString() ?? ""}
                onChange={(event) => change({ max_rpm: number(event.target.value) })}
                className="bg-background"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="rule-dlp">Card numbers, Social Security numbers and keys</FieldLabel>
              <NativeSelect
                id="rule-dlp"
                className="w-full"
                disabled={off}
                value={rules.dlp ? (rules.dlp.builtin_action ?? "redact") : ""}
                onChange={(event) => change({ dlp: event.target.value ? { ...rules.dlp, builtin_action: event.target.value } : undefined })}
              >
                {rules.dlp && Object.keys(rules.dlp).some((name) => name !== "builtin_action") ? null : <NativeSelectOption value="">Send as typed</NativeSelectOption>}
                <NativeSelectOption value="redact">Redact before sending</NativeSelectOption>
                <NativeSelectOption value="block">Block request</NativeSelectOption>
                <NativeSelectOption value="log">Send and log</NativeSelectOption>
              </NativeSelect>
            </Field>
            <Field>
              <FieldLabel htmlFor="rule-trust">Minimum check</FieldLabel>
              <NativeSelect
                id="rule-trust"
                className="w-full"
                disabled={off}
                value={rules.min_trust ?? ""}
                onChange={(event) => change({ min_trust: event.target.value || undefined })}
              >
                <NativeSelectOption value="">Any computer</NativeSelectOption>
                <NativeSelectOption value="none">Any, even unchecked</NativeSelectOption>
                <NativeSelectOption value="software">Official NeuronPool app</NativeSelectOption>
                {managed || rules.min_trust === "edr" ? <NativeSelectOption value="edr">Company managed</NativeSelectOption> : null}
                {rules.min_trust === "hardware" ? <NativeSelectOption value="hardware">Secure hardware</NativeSelectOption> : null}
              </NativeSelect>
            </Field>
          </div>
        </FieldGroup>
      </Panel>
      <Accordion defaultValue={draft && !parse(draft) ? ["text"] : []}>
        <AccordionItem value="text">
          <AccordionTrigger>Edit as JSON</AccordionTrigger>
          <AccordionContent>
            <Field>
              <FieldLabel htmlFor="doc" className="sr-only">
                Rules as JSON
              </FieldLabel>
              <Textarea
                id="doc"
                rows={14}
                spellCheck={false}
                readOnly={!canManage}
                value={text}
                onChange={(event) => {
                  setBroken(false);
                  setText(event.target.value);
                }}
                className="bg-background"
              />
              <FieldDescription>For rules outside the form, such as custom patterns to hide.</FieldDescription>
            </Field>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
      <input type="hidden" name="doc" value={text} />
      {broken || !current ? <FieldError>Invalid JSON. Fix to save.</FieldError> : null}
      {canManage ? (
        <Button type="submit" size="lg" className="w-fit">
          Save rules
        </Button>
      ) : null}
    </PostForm>
  );
}
