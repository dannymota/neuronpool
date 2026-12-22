import { useState } from "react";

import { Field, FieldContent, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

const HOURS = [
  { value: "always", label: "Always", copy: "any time" },
  { value: "nights", label: "Nights", copy: "from 10 PM to 8 AM" },
  { value: "weekends", label: "Weekends", copy: "on weekends" },
];

export function ShareControls() {
  const [sharing, setSharing] = useState(true);
  const [away, setAway] = useState(true);
  const [hours, setHours] = useState(["nights"]);
  const chosen = HOURS.find((option) => option.value === hours[0]) ?? HOURS[0]!;
  return (
    <div className="@container flex flex-col gap-6">
      <div>
        <p className="text-lead font-bold">Gaming PC</p>
        <p aria-live="polite" className="min-h-[3.1em] text-muted-foreground">
          {sharing ? `The pool can use it ${chosen.copy}${away ? ", while nobody uses it" : ""}.` : "Only its owner can use it."}
        </p>
      </div>
      <Field orientation="horizontal">
        <FieldLabel htmlFor="demo-share" className="flex-1">
          Share with pool
        </FieldLabel>
        <Switch id="demo-share" checked={sharing} onCheckedChange={(checked) => setSharing(checked === true)} />
      </Field>
      <ToggleGroup
        aria-label="Hours"
        deselectable={false}
        value={hours}
        onValueChange={(value) => setHours(value)}
        disabled={!sharing}
        spacing={2}
        className="grid w-full grid-cols-1 gap-1.5 @min-[21rem]:grid-cols-3"
      >
        {HOURS.map((option) => (
          <ToggleGroupItem key={option.value} value={option.value} className="px-1 bg-input data-pressed:bg-primary data-pressed:text-primary-foreground">
            {option.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      <Field orientation="horizontal">
        <FieldContent className="min-w-0 [overflow-wrap:anywhere]">
          <FieldLabel htmlFor="demo-away">Only when away</FieldLabel>
          <FieldDescription>Pauses on mouse or keyboard use.</FieldDescription>
        </FieldContent>
        <Switch id="demo-away" checked={away} disabled={!sharing} onCheckedChange={(checked) => setAway(checked === true)} />
      </Field>
    </div>
  );
}
