"use server";

import { revalidatePath } from "next/cache";

import { ApiError, api } from "@/lib/api";
import { ROLES } from "@/lib/members";
import type { MemberChange, PatchStatus, Role, UpdateRequest } from "@/lib/types";

import type { FormState } from "./state";

const field = (form: FormData, name: string) => String(form.get(name) ?? "").trim();

const STATUSES: PatchStatus[] = ["active", "suspended", "removed"];

// Changes a member's role, status or both (docs/api/members.md). Only what
// differs from the member as the form showed them is sent, always with the
// reason. Moving someone into supervisor sends the sites ticked as their
// sites (none ticked is []). Owners and SHE officers.
export async function updateMember(_: FormState, form: FormData): Promise<FormState> {
  const userId = field(form, "user_id");
  const role = field(form, "role");
  const status = field(form, "status");
  const reason = field(form, "reason");
  const values = { role, status, reason };

  const body: UpdateRequest = { reason };
  if (role && role !== field(form, "current_role")) {
    if (!ROLES.includes(role as Role)) return { error: "Choose a role.", values };
    body.role = role as Role;
  }
  if (status && status !== field(form, "current_status")) {
    if (!STATUSES.includes(status as PatchStatus)) return { error: "Choose a status.", values };
    body.status = status as PatchStatus;
  }
  if (!body.role && !body.status) return { error: "Change the role or the status first.", values };
  if (!reason) return { error: "Write why. It's kept with the change for good.", values };
  if (body.role === "supervisor") body.site_ids = form.getAll("site_ids").map(String);

  let change: MemberChange;
  try {
    change = await api<MemberChange>(`/v1/members/${encodeURIComponent(userId)}`, { method: "PATCH", body });
  } catch (e) {
    if (e instanceof ApiError) return { error: e.message, values };
    throw e;
  }
  revalidatePath("/team");
  revalidatePath(`/team/${userId}`);
  // Their open actions now show "needs a new owner" where they can't act.
  revalidatePath("/actions");
  return {
    ok: true,
    data: { role: change.role, status: change.status, cleared_site_ids: change.cleared_site_ids.join(",") },
  };
}
