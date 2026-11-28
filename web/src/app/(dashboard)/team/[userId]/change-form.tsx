"use client";

import { useActionState, useState } from "react";

import { updateMember } from "@/app/actions/members";
import { FormError, SubmitButton } from "@/components/client";
import { Alert, Field, Select, Textarea } from "@/components/ui";
import { ROLE_LABELS } from "@/lib/format";
import { MEMBER_STATUS_LABELS } from "@/lib/members";
import type { MemberStatus, PatchStatus, Role } from "@/lib/types";

const STATUS_CHOICE: Record<PatchStatus, string> = {
  active: "Active again",
  suspended: "Suspended: can't sign in, keeps their sites",
  removed: "Removed from the organisation",
};

// One PATCH /v1/members/:userId (docs/api/members.md): the new role and/or
// status, and why. Only the roles and statuses this caller may give are
// offered; the API checks again.
export function ChangeMemberForm({
  userId,
  currentRole,
  currentStatus,
  roles,
  statuses,
  sites,
}: {
  userId: string;
  currentRole: Role;
  currentStatus: MemberStatus;
  roles: Role[];
  statuses: PatchStatus[];
  sites: { id: string; name: string }[];
}) {
  const [state, action] = useActionState(updateMember, null);
  const v = state?.ok ? {} : (state?.values ?? {});
  const [role, setRole] = useState(v.role ?? currentRole);
  const [status, setStatus] = useState(v.status ?? currentStatus);

  const intoSupervisor = role === "supervisor" && currentRole !== "supervisor";
  const outOfSupervisor = currentRole === "supervisor" && role !== "supervisor";
  const siteName = new Map(sites.map((s) => [s.id, s.name]));
  const cleared = state?.ok ? (state.data?.cleared_site_ids ?? "").split(",").filter(Boolean) : [];

  return (
    <form action={action} className="space-y-3">
      <input type="hidden" name="user_id" value={userId} />
      <input type="hidden" name="current_role" value={currentRole} />
      <input type="hidden" name="current_status" value={currentStatus} />

      {/* A disabled select isn't sent, so an invited member's role stays out of the change. */}
      <Field label="Role" hint={roles.length === 1 ? "An invited member's role changes only by inviting them again." : undefined}>
        <Select name="role" value={role} onChange={(e) => setRole(e.currentTarget.value as Role)} disabled={roles.length === 1}>
          {roles.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABELS[r]}
              {r === currentRole ? " (as now)" : ""}
            </option>
          ))}
        </Select>
      </Field>

      <Field label="Status">
        <Select name="status" value={status} onChange={(e) => setStatus(e.currentTarget.value as MemberStatus)}>
          <option value={currentStatus}>{MEMBER_STATUS_LABELS[currentStatus]} (as now)</option>
          {statuses.map((s) => (
            <option key={s} value={s}>{STATUS_CHOICE[s]}</option>
          ))}
        </Select>
      </Field>

      {intoSupervisor && (
        <fieldset>
          <legend className="mb-1 text-[13px] font-semibold">Their sites</legend>
          <p className="mb-2 text-xs text-muted">
            A supervisor sees only these. None is fine: add them to sites later on each site&apos;s page.
          </p>
          {sites.length === 0 && <p className="text-sm text-muted">No live sites.</p>}
          {sites.map((s) => (
            <label key={s.id} className="flex items-center gap-2 py-1 text-sm">
              <input type="checkbox" name="site_ids" value={s.id} className="size-4" />
              {s.name}
            </label>
          ))}
        </fieldset>
      )}
      {outOfSupervisor && <Alert tone="warn">They&apos;ll be taken off every site they&apos;re on.</Alert>}
      {status !== currentStatus && status === "suspended" && (
        <Alert tone="warn">They&apos;re signed out at once and can&apos;t sign in. Their sites and records stay; making them active again restores them.</Alert>
      )}
      {status !== currentStatus && status === "removed" && (
        <Alert tone="warn">
          They&apos;re signed out at once and taken off their sites. Their records stay under their name. Only a new invite
          brings them back.
        </Alert>
      )}

      <Field label="Why" hint="Kept with the change for good.">
        <Textarea name="reason" required maxLength={500} defaultValue={v.reason} />
      </Field>
      {state?.ok && (
        <Alert tone="ok">
          Saved.
          {cleared.length > 0 && ` Taken off ${cleared.map((id) => siteName.get(id) ?? "an archived site").join(", ")}.`}
          {(state.data?.status === "suspended" || state.data?.status === "removed") &&
            " Their open actions stay theirs: reassign them under Open work."}
        </Alert>
      )}
      <FormError state={state} />
      <SubmitButton pendingText="Saving…">Save change</SubmitButton>
    </form>
  );
}
