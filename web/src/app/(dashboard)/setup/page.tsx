import { randomUUID } from "node:crypto";

import type { Metadata } from "next";
import Link from "next/link";

import { SiteLink } from "@/components/site-link";
import { NoSite } from "@/components/states";
import { Alert, Badge, Card, PageHeader } from "@/components/ui";
import { getOnboardingProgress, getRegimeTypes, listWorkers } from "@/lib/data";
import { can, currentSite, regimeOf } from "@/lib/site";
import type { Gap, Step, StepKey } from "@/lib/types";

import { BulkDocuments } from "./bulk";
import { WorkerImport } from "./import";

export const metadata: Metadata = { title: "Set-up" };

// What each step is called and where it's done. A gap that names a site opens
// that site's page (the sidebar switches to it).
const STEPS: Record<StepKey, { title: string; href: string; action: string }> = {
  sites: { title: "Your sites", href: "/organisation", action: "Add a site" },
  team: { title: "Your team", href: "/team", action: "Invite people" },
  company_documents: { title: "Company documents", href: "/organisation", action: "Open the vault" },
  workers: { title: "The worker register", href: "#import", action: "Import from a spreadsheet" },
  locations: { title: "Zones and floors", href: "/organisation", action: "Open a site" },
  worker_documents: { title: "Certificates and medicals", href: "#bulk", action: "Load them in bulk" },
  hs_file: { title: "Health and safety file", href: "/people?tab=file", action: "Open the H&S file" },
  required_appointments: { title: "Required appointments", href: "/people?tab=appointments", action: "Record appointments" },
  site_work: { title: "Site work and its notices", href: "/permits", action: "Record site work" },
};

// Where a site's gap is fixed.
const GAP_PAGE: Partial<Record<StepKey, string>> = {
  hs_file: "/people?tab=file",
  required_appointments: "/people?tab=appointments",
  site_work: "/permits",
};

const ID_POOL = 100;

export default async function SetupPage() {
  const { site, sites } = await currentSite();
  if (!site) return <NoSite title="Set-up" />;

  // The set-up endpoints are owners' and SHE officers' (ONBOARD).
  if (!(await can("manage_members"))) {
    return (
      <>
        <PageHeader title="Set-up" />
        <Alert tone="info">Setting the organisation up is for owners and SHE officers.</Alert>
      </>
    );
  }

  const regime = await regimeOf(site.id);
  const [progress, types, workers] = await Promise.all([
    getOnboardingProgress(),
    regime ? getRegimeTypes(regime.code) : null,
    listWorkers({ active: "true" }),
  ]);
  if (progress === "forbidden") {
    return (
      <>
        <PageHeader title="Set-up" />
        <Alert tone="info">Setting the organisation up is for owners and SHE officers.</Alert>
      </>
    );
  }

  const siteName = new Map(sites.map((s) => [s.id, s.name]));
  const regimeTypes = types === "forbidden" ? null : types;
  const required = progress.steps.filter((s) => s.required);
  const left = required.filter((s) => !s.done).length;

  return (
    <>
      <PageHeader
        title="Set-up"
        description="What the organisation still needs before SiteProof can show it as compliant. Worked out from your records each time, so there's nothing to tick off by hand."
        badges={
          progress.complete ? (
            <Badge tone="ok">Every required step is done</Badge>
          ) : (
            <Badge tone="warn">{left} required {left === 1 ? "step" : "steps"} to go</Badge>
          )
        }
      />

      <Card flush title="Steps" className="mb-6">
        <ol className="divide-y divide-line-soft">
          {progress.steps.map((step, i) => (
            <StepRow key={step.key} n={i + 1} step={step} siteName={siteName} />
          ))}
        </ol>
      </Card>

      <div className="flex flex-col gap-6">
        <div id="import">
          <Card
            title="Import the worker register"
            description="A CSV file saved from Excel: a header row with name (required), firm, clock number and trade, in any order. Every row goes in, or none does. No ID numbers."
          >
            <WorkerImport />
          </Card>
        </div>
        <div id="bulk">
          <Card
            title="Load certificates, medicals and company documents"
            description={`Up to ${ID_POOL} at a time. Every file is uploaded first; then every record is saved together, or none is, and any problem is shown on its row.`}
          >
            {regimeTypes ? (
              <BulkDocuments
                regimeCode={regimeTypes.regime_code}
                competencyTypes={regimeTypes.competency_types}
                vaultTypes={regimeTypes.document_types.filter((t) => t.scope === "org")}
                medicalMonths={regimeTypes.medical.default_validity_months}
                workers={(workers === "forbidden" ? [] : workers).map((w) => ({
                  id: w.id,
                  label: [w.name, w.firm, w.clock_number].filter(Boolean).join(" · "),
                }))}
                ids={Array.from({ length: ID_POOL }, () => randomUUID())}
              />
            ) : (
              <Alert tone="warn">This site&apos;s regulations couldn&apos;t be read, so the document types aren&apos;t known. Try again in a moment.</Alert>
            )}
          </Card>
        </div>
      </div>
    </>
  );
}

function StepRow({ n, step, siteName }: { n: number; step: Step; siteName: Map<string, string> }) {
  const meta = STEPS[step.key];
  const page = GAP_PAGE[step.key];
  const counted = step.total === null ? `${step.count}` : `${step.count} of ${step.total}`;
  return (
    <li className="flex flex-wrap items-start gap-3 px-[18px] py-3.5">
      <span
        aria-hidden
        className={`mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold ${step.done ? "bg-ok-soft text-ok" : "bg-surface-2 text-muted"}`}
      >
        {step.done ? "✓" : n}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">{meta.title}</span>
          {step.done ? <Badge tone="ok">Done</Badge> : step.required ? <Badge tone="warn">Required</Badge> : <Badge>Optional</Badge>}
          <span className="text-xs text-muted">{counted}</span>
        </div>
        {step.note && <p className="mt-1 text-xs text-muted">{step.note}</p>}
        {step.gaps.length > 0 && (
          <ul className="mt-2 space-y-1">
            {step.gaps.map((g, i) => (
              <GapRow key={`${g.site_id}:${g.type_key}:${i}`} gap={g} siteName={siteName} page={page} />
            ))}
          </ul>
        )}
      </div>
      {!step.done &&
        (meta.href.startsWith("#") ? (
          <a href={meta.href} className="link shrink-0 text-sm">{meta.action}</a>
        ) : (
          <Link href={meta.href} className="link shrink-0 text-sm">{meta.action}</Link>
        ))}
    </li>
  );
}

function GapRow({ gap, siteName, page }: { gap: Gap; siteName: Map<string, string>; page?: string }) {
  const where = gap.site_id ? siteName.get(gap.site_id) ?? "An archived site" : null;
  return (
    <li className="text-[13px]">
      {where && page && gap.site_id ? (
        <SiteLink siteId={gap.site_id} to={page}>{`${where}: ${gap.label}`}</SiteLink>
      ) : (
        <span>{where ? `${where}: ${gap.label}` : gap.label}</span>
      )}
      {gap.note && <span className="text-muted"> · {gap.note}</span>}
    </li>
  );
}
