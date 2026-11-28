"use client";

import { useActionState } from "react";

import { createLocation } from "@/app/actions/sites";
import { FormError, SubmitButton } from "@/components/client";
import { Field, Input, Select } from "@/components/ui";
import type { Location } from "@/lib/types";

export function LocationForm({ siteId, locations }: { siteId: string; locations: Location[] }) {
  const [state, action] = useActionState(createLocation, null);
  const v = state?.ok ? {} : (state?.values ?? {});

  return (
    <form action={action} className="space-y-4">
      <input type="hidden" name="site_id" value={siteId} />
      <h3 className="text-sm font-semibold">Add a location</h3>
      <div className="grid gap-4 sm:grid-cols-[140px_1fr]">
        <Field label="Type">
          <Select name="kind" defaultValue={v.kind ?? "zone"}>
            <option value="zone">Zone</option>
            <option value="floor">Floor</option>
          </Select>
        </Field>
        <Field label="Name">
          <Input name="name" required maxLength={100} placeholder="e.g. Basement 2, Tower crane area" defaultValue={v.name} />
        </Field>
      </div>
      <div className="grid gap-4 sm:grid-cols-[1fr_140px]">
        <Field label="Inside" hint="Optional. Put a floor inside a zone, for example.">
          <Select name="parent_id" defaultValue={v.parent_id ?? ""}>
            <option value="">Top level of the site</option>
            {locations
              .slice()
              .sort((a, b) => a.name.localeCompare(b.name))
              .map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name} ({l.kind})
                </option>
              ))}
          </Select>
        </Field>
        <Field label="Order (optional)" hint="Basement 0, Ground 1…">
          <Input name="position" type="number" min={0} max={9999} step={1} inputMode="numeric" defaultValue={v.position} />
        </Field>
      </div>
      <p className="text-xs text-muted">
        Locations with an order come first, lowest number first; the rest follow by name. Use it for floors in
        building order.
      </p>
      <FormError state={state} />
      <SubmitButton variant="secondary" pendingText="Adding…">
        Add location
      </SubmitButton>
    </form>
  );
}
