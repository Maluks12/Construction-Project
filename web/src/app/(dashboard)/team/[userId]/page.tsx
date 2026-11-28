import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { SiteLink } from "@/components/site-link";
import { Alert, Badge, Card, Facts, PageHeader, Row } from "@/components/ui";
import { getMe, getMember, getMemberHistory, listSites } from "@/lib/data";
import { ROLE_LABELS, formatDateOnly, formatWhen } from "@/lib/format";
import { MEMBER_STATUS_LABELS, MEMBER_STATUS_TONE, grantableRoles, mayChange, nextStatuses } from "@/lib/members";
import { can, memberNames } from "@/lib/site";
import type { HistoryEntry, MemberDetail } from "@/lib/types";

import { ChangeMemberForm } from "./change-form";

export async function generateMetadata({ params }: PageProps<"/team/[userId]">): Promise<Metadata> {
  if (!(await can("manage_members"))) return { title: "Team member" };
  const member = await getMember((await params).userId);
  return { title: member && member !== "forbidden" ? member.full_name : "Team member" };
}

const roleName = (r: string | null) => (r ? (ROLE_LABELS[r as keyof typeof ROLE_LABELS] ?? r) : "—");

// One line for a history row: what changed. Rows from before ONBOARD,
// invitations and their acceptance carry no reason; a name change has no
// prev_role or prev_status.
function describe(e: HistoryEntry, first: boolean, siteNames: (ids: string[] | null) => string) {
  const parts: string[] = [];
  if (e.prev_role && e.prev_role !== e.role) parts.push(`Role ${roleName(e.prev_role)} → ${roleName(e.role)}`);
  if (e.prev_status && e.prev_status !== e.status) {
    parts.push(`${MEMBER_STATUS_LABELS[e.prev_status]} → ${MEMBER_STATUS_LABELS[e.status]}`);
  }
  if (e.site_ids || e.prev_site_ids) parts.push(`Sites ${siteNames(e.prev_site_ids)} → ${siteNames(e.site_ids)}`);
  if (parts.length === 0) {
    parts.push(first ? `Joined as ${roleName(e.role)} (${MEMBER_STATUS_LABELS[e.status].toLowerCase()})` : `Name recorded as ${e.full_name}`);
  }
  return parts.join(" · ");
}

export default async function MemberPage({ params }: PageProps<"/team/[userId]">) {
  const { userId } = await params;
  const back = <Link href="/team" className="hover:text-ink">← Team</Link>;

  if (!(await can("manage_members"))) {
    return (
      <>
        <PageHeader eyebrow={back} title="Team member" />
        <Alert tone="info">Only owners and SHE officers can see or change the organisation&apos;s members.</Alert>
      </>
    );
  }

  const [me, member, history, sites, people] = await Promise.all([
    getMe(),
    getMember(userId),
    getMemberHistory(userId),
    listSites(),
    memberNames(),
  ]);
  if (member === null || history === null) notFound();
  if (member === "forbidden" || history === "forbidden") {
    return (
      <>
        <PageHeader eyebrow={back} title="Team member" />
        <Alert tone="info">Your role doesn&apos;t allow this.</Alert>
      </>
    );
  }

  const siteName = new Map(sites.map((s) => [s.id, s.name]));
  const nameOfSite = (id: string) => siteName.get(id) ?? "An archived site";
  const siteNames = (ids: string[] | null) => (ids && ids.length > 0 ? ids.map(nameOfSite).join(", ") : "none");
  const who = new Map(people.map((p) => [p.user_id, p.full_name]));
  const changeable = mayChange(me, member);

  return (
    <>
      <PageHeader
        eyebrow={back}
        title={member.full_name}
        badges={
          <>
            <Badge>{roleName(member.role)}</Badge>
            <Badge tone={MEMBER_STATUS_TONE[member.status]}>{MEMBER_STATUS_LABELS[member.status]}</Badge>
          </>
        }
      />

      <div className="flex flex-wrap items-start gap-5">
        <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-5">
          <Card>
            <Facts
              items={[
                ["Signs in with", [member.email, member.mobile].filter(Boolean).join(" · ") || "—"],
                ["Role", roleName(member.role)],
                ["Status", MEMBER_STATUS_LABELS[member.status]],
                ["Sites", member.role === "supervisor" ? siteNames(member.site_ids) : "Every site"],
                ["In the organisation since", formatWhen(member.created_at)],
              ]}
            />
          </Card>

          <OpenWorkCard member={member} siteName={nameOfSite} />

          <Card title="History" description="Every change of role, status or name, and every time they were added to or taken off a site. Kept for good.">
            {history.history.length === 0 && history.site_history.length === 0 && <p className="text-sm text-muted">Nothing recorded yet.</p>}
            {[...history.history].reverse().map((e, i, all) => (
              <Row key={`${e.changed_at}:${i}`} aside={<span className="text-xs text-muted">{formatWhen(e.changed_at)}</span>}>
                <span className="font-medium">{describe(e, i === all.length - 1, siteNames)}</span>
                {(e.changed_by_name || e.reason) && (
                  <div className="text-[13px] text-muted">
                    {[e.changed_by_name && `By ${e.changed_by_name}`, e.reason && `“${e.reason}”`].filter(Boolean).join(" · ")}
                  </div>
                )}
              </Row>
            ))}
            {history.site_history.length > 0 && (
              <>
                <h3 className="mt-4 border-t border-line-soft pt-3.5 text-sm font-semibold">Sites</h3>
                {[...history.site_history].reverse().map((e, i) => (
                  <Row key={`${e.changed_at}:${e.site_id}:${i}`} aside={<span className="text-xs text-muted">{formatWhen(e.changed_at)}</span>}>
                    {e.change === "added" ? "Added to " : "Taken off "}
                    {nameOfSite(e.site_id)}
                    {e.changed_by && <span className="text-muted"> · by {who.get(e.changed_by) ?? "someone no longer listed"}</span>}
                  </Row>
                ))}
              </>
            )}
          </Card>
        </div>

        <div className="flex min-w-0 flex-[1_1_340px] flex-col gap-5">
          {changeable ? (
            <Card
              title="Change role or status"
              description="Suspending or removing someone signs them out of this organisation at once. A role change applies from their next request."
            >
              <ChangeMemberForm
                userId={member.user_id}
                currentRole={member.role}
                currentStatus={member.status}
                roles={member.status === "active" || member.status === "suspended" ? grantableRoles(me.role) : [member.role]}
                statuses={nextStatuses(member.status)}
                sites={sites.filter((s) => s.status !== "archived").map((s) => ({ id: s.id, name: s.name }))}
              />
            </Card>
          ) : (
            <Alert tone="info">
              {member.user_id === me.user_id
                ? "You can't change your own membership. Ask another owner."
                : member.status === "removed"
                  ? "Removed members come back only by a new invite with the same email or mobile. Their history continues."
                  : "Only an owner can change an owner."}
            </Alert>
          )}
        </div>
      </div>
    </>
  );
}

// Nothing is reassigned when someone is suspended, removed or moved: their
// open actions stay theirs until someone reassigns each one.
function OpenWorkCard({ member, siteName }: { member: MemberDetail; siteName: (id: string) => string }) {
  const { actions } = member.open_work;
  return (
    <Card
      title="Open work"
      description="Corrective actions they own that are still open or awaiting verification. Nothing is reassigned automatically: open each one to reassign it."
    >
      {actions.length === 0 && <p className="text-sm text-muted">None.</p>}
      {actions.map((a) => (
        <Row
          key={a.id}
          aside={
            <span className="flex flex-col items-end gap-1">
              {a.overdue ? <Badge tone="bad">Overdue</Badge> : <Badge tone="warn">Due {formatDateOnly(a.due_on)}</Badge>}
              {!a.owner_eligible && <Badge tone="bad">Needs a new owner</Badge>}
            </span>
          }
        >
          <SiteLink siteId={a.site_id} to={`/actions?action=${encodeURIComponent(a.id)}`}>{a.title}</SiteLink>
          <div className="text-[13px] text-muted">
            {siteName(a.site_id)} · {a.status === "awaiting_verification" ? "awaiting verification" : "open"}
          </div>
        </Row>
      ))}
    </Card>
  );
}
