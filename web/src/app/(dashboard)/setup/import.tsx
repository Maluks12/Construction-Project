"use client";

import Link from "next/link";
import { useState, useTransition } from "react";

import { importWorkers } from "@/app/actions/onboarding";
import type { ImportOutcome } from "@/app/actions/onboarding-types";
import { Alert, Badge, Field, Input, buttonClass, cx } from "@/components/ui";

const SHOWN = 50;

// PUT /v1/worker-imports/:importId (docs/api/workers.md): first a dry run
// that shows the rows as read and every problem, then the same file for real.
// The file stays chosen between the two (a form submit would clear it), so
// both calls go to the Server Action directly.
export function WorkerImport() {
  const [file, setFile] = useState<File | null>(null);
  const [checked, setChecked] = useState<ImportOutcome | null>(null);
  const [imported, setImported] = useState<ImportOutcome | null>(null);
  const [pending, start] = useTransition();
  const [running, setRunning] = useState<"check" | "import" | null>(null);

  function send(dryRun: boolean) {
    if (!file) return;
    const form = new FormData();
    form.set("file", file);
    form.set("dry_run", dryRun ? "true" : "false");
    setRunning(dryRun ? "check" : "import");
    start(async () => {
      const outcome = await importWorkers(form);
      if (dryRun) {
        setChecked(outcome);
        setImported(null);
      } else {
        setImported(outcome);
        // A refused import shows its problems where the check's were.
        if (outcome.error) setChecked(outcome);
      }
      setRunning(null);
    });
  }

  const result = checked?.result;
  const problems = result?.problems ?? [];
  const byRow = new Map<number, string[]>();
  for (const p of problems) byRow.set(p.row, [...(byRow.get(p.row) ?? []), p.field ? `${p.field}: ${p.error}` : p.error]);
  const rows = result
    ? problems.length > 0
      ? result.rows.filter((r) => byRow.has(r.row))
      : result.rows.slice(0, SHOWN)
    : [];
  const ready = result && result.dry_run && problems.length === 0 && !checked?.error;
  const done = imported?.result && !imported.error && !imported.result.dry_run ? imported.result : null;

  return (
    <div className="space-y-4">
      <Field label="CSV file" hint="Save it from Excel as CSV UTF-8 (plain CSV works too). Up to 1 MB and 5,000 workers.">
        <Input
          type="file"
          accept=".csv,text/csv"
          className="py-1.5"
          onChange={(e) => {
            setFile(e.currentTarget.files?.[0] ?? null);
            setChecked(null);
            setImported(null);
          }}
        />
      </Field>
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass("secondary")} disabled={!file || pending} onClick={() => send(true)}>
          {running === "check" ? "Checking…" : "Check the file"}
        </button>
        {ready && !done && (
          <button type="button" className={buttonClass("primary")} disabled={pending} onClick={() => send(false)}>
            {running === "import" ? "Importing…" : `Import ${result.row_count} ${result.row_count === 1 ? "worker" : "workers"}`}
          </button>
        )}
      </div>

      {done && (
        <Alert tone="ok">
          Imported {done.row_count} {done.row_count === 1 ? "worker" : "workers"}.{" "}
          <Link href="/people" className="link">Open the register</Link>
        </Alert>
      )}
      {imported?.error && !imported.result && <Alert>{imported.error}</Alert>}

      {checked?.error && (
        <Alert>
          {checked.error}
          {checked.column && ` Column: “${checked.column}”.`}
          {checked.row && ` Row ${checked.row}.`}
        </Alert>
      )}

      {result && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>
              {result.row_count} {result.row_count === 1 ? "row" : "rows"} read, separated by “{result.separator}”, with
              the columns {result.columns.join(", ")}.
            </span>
            {problems.length > 0 ? (
              <Badge tone="bad">{problems.length} {problems.length === 1 ? "problem" : "problems"}: nothing imported</Badge>
            ) : (
              <Badge tone="ok">No problems</Badge>
            )}
          </div>
          {result.encoding === "windows-1252" && (
            <Alert tone="warn">
              Read as Windows-1252: check the names below, especially letters like ë and é. If they look wrong, save the
              file from Excel as CSV UTF-8 and check it again.
            </Alert>
          )}
          {problems.length > 0 && (
            <p className="text-sm text-muted">Fix these rows in the spreadsheet, save it as CSV again, then choose it and check it again.</p>
          )}
          <div className="overflow-x-auto rounded-lg border border-line">
            <table className="tbl">
              <thead>
                <tr><th>Row</th><th>Name</th><th>Firm</th><th>Clock number</th><th>Trade</th>{problems.length > 0 && <th>Problem</th>}</tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.row} className={cx(byRow.has(r.row) && "bg-danger-soft/40")}>
                    <td className="text-muted">{r.row}</td>
                    <td>{r.name || "—"}</td>
                    <td>{r.firm ?? "—"}</td>
                    <td>{r.clock_number ?? "—"}</td>
                    <td>{r.trade ?? "—"}</td>
                    {problems.length > 0 && <td className="text-danger">{(byRow.get(r.row) ?? []).join("; ")}</td>}
                  </tr>
                ))}
                {/* Problems for rows that weren't read as workers (e.g. the row as a whole). */}
                {problems
                  .filter((p) => !result.rows.some((r) => r.row === p.row))
                  .map((p, i) => (
                    <tr key={`p${i}`} className="bg-danger-soft/40">
                      <td className="text-muted">{p.row}</td>
                      <td colSpan={4}>—</td>
                      <td className="text-danger">{p.field ? `${p.field}: ${p.error}` : p.error}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          {problems.length === 0 && result.rows.length > SHOWN && (
            <p className="text-xs text-muted">Showing the first {SHOWN} of {result.rows.length} rows.</p>
          )}
        </div>
      )}
    </div>
  );
}
