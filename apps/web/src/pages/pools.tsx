import { useState } from "react";

import { AppLayout, type AppUser, type Flash } from "@/components/app";
import { Block, Nothing } from "@/components/kit";
import { type PoolRow, PoolItems } from "@/components/people-lists";
import { CreatePoolForm } from "@/pages/overview";
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { ActionError, send, useAction } from "@/lib/action";

export type PoolsProps = { user: AppUser; flash: Flash; pools: PoolRow[]; orgs?: { id: string; name: string }[] };

function ImportForm() {
  const { busy, run } = useAction();
  const [bundle, setBundle] = useState("");
  const [poolId, setPoolId] = useState<string | null>(null);
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        let id = poolId;
        void run(
          async () => {
            let parsed: unknown;
            try {
              parsed = JSON.parse(bundle);
            } catch {
              throw new ActionError("Paste the full exported file.");
            }
            const body = (await send("POST", "/v1/pools/import", parsed)) as { pool?: { id?: string } };
            id = body.pool?.id ?? null;
            setPoolId(id);
          },
          () => {
            location.href = id ? `/pools/${encodeURIComponent(id)}` : "/dashboard/pools";
          },
        );
      }}
    >
      <p>You become owner. Members with a matching email here join automatically.</p>
      <Field>
        <FieldLabel htmlFor="pool-bundle">Pool file</FieldLabel>
        <Textarea id="pool-bundle" required rows={6} value={bundle} onChange={(event) => setBundle(event.target.value)} />
      </Field>
      <Button type="submit" className="w-fit" disabled={busy}>
        Import
      </Button>
    </form>
  );
}

export default function Pools({ user, flash, pools, orgs }: PoolsProps) {
  return (
    <AppLayout user={user} place="pools" intro="Shared compute. Free for members." flash={flash}>
      <div className="grid gap-4 @4xl/page:grid-cols-3">
        <Block title="Your Pools" className="@4xl/page:col-span-2">
          {pools.length > 0 ? <PoolItems pools={pools} /> : <Nothing title="No Pools">Create one or open an invite link.</Nothing>}
        </Block>
        <div className="grid content-start gap-4">
          <Block id="create-pool" title="Create Pool" intro="Creates an invite link.">
            <div className="px-2 pb-2">
              <CreatePoolForm orgs={orgs} />
            </div>
          </Block>
          <Accordion>
            <AccordionItem value="import">
              <AccordionTrigger>Import from another server</AccordionTrigger>
              <AccordionContent>
                <ImportForm />
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </div>
      </div>
    </AppLayout>
  );
}
