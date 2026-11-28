import type { Metadata } from "next";
import Link from "next/link";

import { Badge, Card, PageHeader, Row, type Tone } from "@/components/ui";
import { getHealth, type Health } from "@/lib/data";
import { attention, kpis, services, signups } from "@/lib/sample";

export const metadata: Metadata = { title: "Overview" };

// A write left open this long holds every phone's pull back (SYNC): the API
// marks sync_pull stale past 5 minutes.
const PULL_LAG_LIMIT_S = 5 * 60;

const words = (s: string) => s.replace(/_/g, " ");

// The rows the API's public health checks answer, live.
function liveServices(h: Health): { name: string; detail: string; state: string; tone: Tone }[] {
  const lag = h.jobs.oldestWriteSeconds;
  const behind = h.jobs.stale.filter((s) => s !== "sync_pull");
  return [
    {
      name: "API",
      detail: `construction_db · ${h.apiUrl}/healthz`,
      state: h.api === "up" ? "Up" : "Can't reach it",
      tone: h.api === "up" ? "ok" : "bad",
    },
    {
      name: "Database",
      detail: "Checked by /healthz",
      state: h.database === "up" ? "Up" : h.database === "down" ? "Unavailable" : "Unknown",
      tone: h.database === "up" ? "ok" : h.database === "down" ? "bad" : "neutral",
    },
    {
      name: "Worker",
      detail: "Reminder jobs and audit packs · /healthz/jobs",
      state: h.jobs.state === "unknown" ? "Unknown" : behind.length ? `Behind: ${behind.map(words).join(", ")}` : "Up",
      tone: h.jobs.state === "unknown" ? "neutral" : behind.length ? "warn" : "ok",
    },
    {
      name: "Phone sync",
      detail: "Pulls wait behind the oldest open write",
      state: lag === null ? "Unknown" : lag > PULL_LAG_LIMIT_S ? `Held up ${Math.round(lag / 60)} min` : "Up",
      tone: lag === null ? "neutral" : lag > PULL_LAG_LIMIT_S ? "bad" : "ok",
    },
  ];
}

export default async function OverviewPage() {
  const health = await getHealth();
  // Storage and SMS have no health check in the API yet: still sample.
  const rows = [...liveServices(health), ...services];
  return (
    <>
      <PageHeader title="Platform overview" description="Every organisation on SiteProof, and what needs someone on the team today." />
      <div className="flex flex-col gap-5">
        <div className="grid gap-3.5 [grid-template-columns:repeat(auto-fit,minmax(200px,1fr))]">
          {kpis.map((k) => (
            <div key={k.label} className="rounded-[10px] border border-line bg-surface px-[18px] py-4">
              <div className="text-[13px] text-muted">{k.label}</div>
              <div className="mt-1 font-head text-[34px] leading-tight font-semibold">{k.value}</div>
              <div className="text-[13px] text-muted">{k.sub}</div>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap items-start gap-5">
          <Card className="min-w-0 flex-[999_1_520px]" title={<span className="text-lg">Needs attention</span>}>
            {attention.map((a) => (
              <Row key={a.title} aside={<Badge tone={a.tone}>{a.state}</Badge>}>
                <Link href={a.href} className="link">{a.title}</Link>
                <div className="text-[13px] text-muted">{a.sub}</div>
              </Row>
            ))}
          </Card>
          <Card
            className="flex-[1_1_340px]"
            title="Services"
            description="API, database, worker and phone sync are live from the API's health checks. Storage and SMS are sample values."
          >
            {rows.map((s) => (
              <Row key={s.name} aside={<Badge tone={s.tone}>{s.state}</Badge>}>
                <strong className="font-semibold">{s.name}</strong>
                <div className="text-xs text-muted">{s.detail}</div>
              </Row>
            ))}
          </Card>
        </div>
        <Card title="Recent sign-ups" description="New organisations, newest first.">
          {signups.map((s) => (
            <Row key={s.org} aside={<Badge tone={s.tone}>{s.state}</Badge>}>
              <strong className="font-semibold">{s.org}</strong> <span className="text-muted">· {s.who} · {s.when}</span>
            </Row>
          ))}
        </Card>
      </div>
    </>
  );
}
