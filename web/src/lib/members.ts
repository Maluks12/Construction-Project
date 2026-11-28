// How team members are shown (docs/api/members.md, ONBOARD), and what a
// change may do. The API enforces every rule; these only hide what it would
// refuse.

import type { Tone } from "@/components/ui";

import type { MemberStatus, PatchStatus, Role } from "./types";

export const MEMBER_STATUS_LABELS: Record<MemberStatus, string> = {
  invited: "Invited",
  active: "Active",
  suspended: "Suspended",
  removed: "Removed",
};

export const MEMBER_STATUS_TONE: Record<MemberStatus, Tone> = {
  invited: "warn",
  active: "ok",
  suspended: "bad",
  removed: "neutral",
};

// The order the role pickers list them in (as the invite form does).
export const ROLES: Role[] = ["supervisor", "she_officer", "contracts_manager", "claims_handler", "bookkeeper", "owner"];

// Where a change may take a status: active and suspended swap; active,
// suspended and invited members can be removed. Removed is final: a new
// invite (same email or mobile) brings someone back, history and all.
export function nextStatuses(status: MemberStatus): PatchStatus[] {
  switch (status) {
    case "active":
      return ["suspended", "removed"];
    case "suspended":
      return ["active", "removed"];
    case "invited":
      return ["removed"];
    case "removed":
      return [];
  }
}

// Today's rules, until the role matrix is approved: an owner changes anyone
// else; a SHE officer anyone but an owner; nobody changes themselves.
export function mayChange(caller: { user_id: string; role: Role }, member: { user_id: string; role: Role; status: MemberStatus }) {
  if (member.user_id === caller.user_id || member.status === "removed") return false;
  if (caller.role === "owner") return true;
  return caller.role === "she_officer" && member.role !== "owner";
}

// Only an owner grants the owner role.
export const grantableRoles = (callerRole: Role) => (callerRole === "owner" ? ROLES : ROLES.filter((r) => r !== "owner"));
