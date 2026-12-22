import { EllipsisVertical } from "lucide-react";
import { useState } from "react";

import { Confirm } from "@/components/kit";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { send, useAction } from "@/lib/action";

export type KeyView = {
  id: string;
  name: string;
  prefix: string;
  created: string;
  uses: string;
  orgId: string | null;
  scopes: string[];
  rpm: number;
  tpm: number;
  canLimit: boolean;
};

export type Choice = { id: string; name: string };

const USES: Choice[] = [
  { id: "chat", name: "Ask questions" },
  { id: "embeddings", name: "Search documents" },
  { id: "pictures", name: "Make pictures" },
  { id: "speech", name: "Make speech" },
  { id: "transcription", name: "Write down speech" },
  { id: "video", name: "Make videos" },
];

function LimitDialog({ keyView, pools, open, onOpenChange }: { keyView: KeyView; pools: Choice[]; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { busy, run } = useAction();
  const [scopes, setScopes] = useState(keyView.scopes);
  const options = [...USES, ...pools.map((pool) => ({ id: `pool:${pool.id}`, name: `Use ${pool.name}` }))];
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pr-10 text-lead font-bold">{keyView.name} Access</DialogTitle>
          <DialogDescription>Leave empty for full access.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => send("PUT", `/v1/orgs/${encodeURIComponent(keyView.orgId ?? "")}/keys/${encodeURIComponent(keyView.id)}/scopes`, { scopes }));
          }}
        >
          <FieldGroup className="gap-4">
            {options.map((option) => (
              <Field key={option.id} orientation="horizontal">
                <Checkbox
                  id={`${keyView.id}-${option.id}`}
                  checked={scopes.includes(option.id)}
                  onCheckedChange={(checked) => setScopes((now) => (checked === true ? [...now, option.id] : now.filter((id) => id !== option.id)))}
                />
                <FieldLabel htmlFor={`${keyView.id}-${option.id}`}>{option.name}</FieldLabel>
              </Field>
            ))}
          </FieldGroup>
          <Button type="submit" disabled={busy}>
            Save
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SpeedDialog({ keyView, open, onOpenChange }: { keyView: KeyView; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { busy, run } = useAction();
  const number = (form: FormData, name: string) => (form.get(name) ? Number(form.get(name)) : null);
  return (
    <Dialog open={open} onOpenChange={(next) => onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle className="pr-10 text-lead font-bold">{keyView.name} Limits</DialogTitle>
          <DialogDescription>Limits reset every minute.</DialogDescription>
        </DialogHeader>
        <form
          className="flex flex-col gap-6"
          onSubmit={(event) => {
            event.preventDefault();
            const form = new FormData(event.currentTarget);
            void run(() => send("PATCH", `/v1/api-keys/${encodeURIComponent(keyView.id)}`, { rpm: number(form, "rpm"), tpm: number(form, "tpm") }));
          }}
        >
          <FieldGroup className="gap-4">
            <Field>
              <FieldLabel htmlFor={`${keyView.id}-rpm`}>Requests per minute</FieldLabel>
              <Input id={`${keyView.id}-rpm`} name="rpm" type="number" min="1" max="6000" step="1" defaultValue={keyView.rpm ? String(keyView.rpm) : ""} />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${keyView.id}-tpm`}>Tokens per minute</FieldLabel>
              <Input id={`${keyView.id}-tpm`} name="tpm" type="number" min="1" max="100000000" step="1" placeholder="No limit" defaultValue={keyView.tpm ? String(keyView.tpm) : ""} />
            </Field>
          </FieldGroup>
          <Button type="submit" disabled={busy}>
            Save
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function KeyMenu({ keyView, pools }: { keyView: KeyView; pools: Choice[] }) {
  const [limits, setLimits] = useState(false);
  const [speed, setSpeed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button variant="ghost" size="icon" aria-label={`More for ${keyView.name}`} />}>
          <EllipsisVertical />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onClick={() => setSpeed(true)}>Set limits</DropdownMenuItem>
          {keyView.canLimit ? <DropdownMenuItem onClick={() => setLimits(true)}>Set access</DropdownMenuItem> : null}
          <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <SpeedDialog keyView={keyView} open={speed} onOpenChange={setSpeed} />
      <LimitDialog keyView={keyView} pools={pools} open={limits} onOpenChange={setLimits} />
      <Confirm shown={{ open: deleting, onOpenChange: setDeleting }} title={`Delete ${keyView.name}?`} confirm="Delete key" act={() => send("DELETE", `/v1/api-keys/${encodeURIComponent(keyView.id)}`)}>
        Apps using this key stop immediately. Can’t be undone.
      </Confirm>
    </>
  );
}

export function KeyList({ keys, pools }: { keys: KeyView[]; pools: Choice[] }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Name</TableHead>
          <TableHead>Access</TableHead>
          <TableHead>Created</TableHead>
          <TableHead>
            <span className="sr-only">Actions</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {keys.map((key) => (
          <TableRow key={key.id}>
            <TableCell className="min-w-40 whitespace-normal [overflow-wrap:anywhere]">
              <span className="line-clamp-2 font-bold" title={key.name}>{key.name}</span>
              <span className="block text-muted-foreground">{key.prefix}</span>
            </TableCell>
            <TableCell label="Access" className="min-w-44 whitespace-normal">{key.uses}</TableCell>
            <TableCell label="Created">{key.created}</TableCell>
            <TableCell data-menu className="text-right">
              <KeyMenu keyView={key} pools={pools} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
