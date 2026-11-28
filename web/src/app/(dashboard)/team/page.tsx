import type { Metadata } from "next";
import Link from "next/link";

import { revokeInvite } from "@/app/actions/invites";
import { InlineAction } from "@/components/client";
import { Alert, Badge, Card, EmptyState, Facts, PageHeader, Tabs } from "@/components/ui";
import { listMembers, listPendingInvites, listSites } from "@/lib/data";
import { ROLE_LABELS, formatDate } from "@/lib/format";
import { MEMBER_STATUS_LABELS, MEMBER_STATUS_TONE } from "@/lib/members";
import { subscription } from "@/lib/sample";
import { can } from "@/lib/site";
import type { MemberStatus } from "@/lib/types";

import { InviteForm } from "./invite-form";

export const metadata: Metadata = { title: "Team & billing" };

const DESCRIPTION = "Owners manage people and the subscription. Supervisors only see the sites they're added to.";

// "Current" is the API's own default: everyone but the removed.
const FILTERS: { key: string; label: string; status?: MemberStatus }[] = [
  { key: "current", label: "Current" },
  { key: "active", label: "Active", status: "active" },
  { key: "invited", label: "Invited", status: "invited" },
  { key: "suspended", label: "Suspended", status: "suspended" },
  { key: "removed", label: "Removed", status: "removed" },
];

export default async function TeamPage({ searchParams }: PageProps<"/team">) {
  const sp = await searchParams;
  const filter = FILTERS.find((f) => f.key === sp.show) ?? FILTERS[0];

  // manage_members (GET /v1/me, ONBOARD): owners and SHE officers.
  const [canManage, invites] = await Promise.all([can("manage_members"), listPendingInvites()]);

  if (invites === "forbidden" && !canManage) {
    return (
      <>
        <PageHeader title="Team & billing" description={DESCRIPTION} />
        <Alert tone="info">Only owners and SHE officers can invite people or see the team.</Alert>
      </>
    );
  }

  const [members, sites] = await Promise.all([
    canManage ? listMembers(filter.status) : ("forbidden" as const),
    listSites(),
  ]);
  const siteName = new Map(sites.map((s) => [s.id, s.name]));

  return (
    <>
      <PageHeader title="Team & billing" description={DESCRIPTION} />
      {invites !== "forbidden" && (
        <div className="grid items-start gap-6 lg:grid-cols-[1fr_360px]">
          <Card
            title="Pending invites"
            description="People who haven't accepted yet. Invites expire after 7 days."
          >
            {invites.length === 0 ? (
              <EmptyState title="No pending invites" />
            ) : (
              <ul className="divide-y divide-line">
                {invites.map((inv) => (
                  <li key={inv.id} className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-sm font-medium">
                        <span className="truncate">{inv.full_name}</span>
                        <Badge>{ROLE_LABELS[inv.role] ?? inv.role}</Badge>
                      </p>
                      <p className="truncate text-xs text-muted">
                        {[inv.email, inv.mobile].filter(Boolean).join(" · ")} · expires{" "}
                        {formatDate(inv.expires_at)}
                      </p>
                    </div>
                    <InlineAction
                      action={revokeInvite}
                      fields={{ invite_id: inv.id }}
                      label="Revoke"
                      confirmLabel="Revoke invite"
                      variant="ghost"
                    />
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card title="Invite someone" description="They'll get a link to set a password and join.">
            <InviteForm />
          </Card>
        </div>
      )}

      <div className="mt-6 grid items-start gap-6 lg:grid-cols-[1fr_360px]">
        <Card
          flush
          title="Members"
          description="Everyone in the organisation, how they sign in, their role and sites. Open someone to change their role or status."
        >
          {members === "forbidden" ? (
            <div className="p-4">
              <Alert tone="info">Only owners and SHE officers can see the organisation&apos;s members.</Alert>
            </div>
          ) : (
            <>
              <Tabs
                tabs={FILTERS.map((f) => ({
                  href: f.key === "current" ? "/team" : `/team?show=${f.key}`,
                  label: f.label,
                  active: f.key === filter.key,
                }))}
              />
              {members.length === 0 ? (
                <div className="p-4">
                  <EmptyState title={filter.status ? `Nobody ${MEMBER_STATUS_LABELS[filter.status].toLowerCase()}` : "Nobody yet"} />
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="tbl">
                    <thead>
                      <tr><th>Name</th><th>Role</th><th>Status</th><th>Signs in with</th><th>Sites</th></tr>
                    </thead>
                    <tbody>
                      {members.map((m) => (
                        <tr key={m.user_id}>
                          <td><Link href={`/team/${m.user_id}`} className="link">{m.full_name}</Link></td>
                          <td>{ROLE_LABELS[m.role] ?? m.role}</td>
                          <td><Badge tone={MEMBER_STATUS_TONE[m.status]}>{MEMBER_STATUS_LABELS[m.status]}</Badge></td>
                          <td className="text-xs text-muted">{[m.email, m.mobile].filter(Boolean).join(" · ") || "—"}</td>
                          <td className="text-xs">
                            {m.role === "supervisor"
                              ? m.site_ids.length === 0
                                ? <span className="text-warn">No sites yet</span>
                                : m.site_ids.map((id) => siteName.get(id) ?? "An archived site").join(", ")
                              : <span className="text-muted">Every site</span>}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </Card>
        <Card title="Subscription" description="Sample values. Billing isn't built yet (BILL), so nothing here is real.">
          <Facts items={subscription} min={150} />
        </Card>
      </div>
    </>
  );
}
