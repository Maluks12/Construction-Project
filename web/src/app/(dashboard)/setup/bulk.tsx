"use client";

import { useState, useTransition } from "react";

import { saveBulkDocuments, uploadBulkFiles } from "@/app/actions/onboarding";
import type { BulkRow } from "@/app/actions/onboarding-types";
import { Alert, Field, Input, Select, buttonClass, cx } from "@/components/ui";
import type { CompetencyType, DocumentKind, DocumentType, MedicalOutcome } from "@/lib/types";

// files.md: PDF, JPEG or PNG, up to 20 MiB each.
const ACCEPT = "application/pdf,image/jpeg,image/png";
const TYPES = ["application/pdf", "image/jpeg", "image/png"];
const MAX_FILE = 20 * 1024 * 1024;
// A Server Action takes 21 MB, so files go up a few at a time.
const CHUNK_BYTES = 18 * 1024 * 1024;

const KIND_LABEL: Record<DocumentKind, string> = {
  competency: "Certificate or licence",
  medical: "Medical certificate of fitness",
  vault_document: "Company document",
};

type Row = {
  // The record's id, made when the page was shown; also the row's key.
  id: string;
  kind: DocumentKind;
  workerId: string;
  typeKey: string;
  title: string;
  outcome: MedicalOutcome;
  number: string;
  issuedOn: string;
  expiresOn: string;
  file: File | null;
  // Set once the file is sealed, with which file it was, so choosing another
  // file uploads that one instead.
  fileId?: string;
  fileSig?: string;
  status?: "uploading" | "uploaded";
  error?: string;
};

const sig = (f: File) => `${f.name}:${f.size}:${f.lastModified}`;

// POST /v1/files/batch, then each file's upload and complete, then one
// POST /v1/onboarding/documents for every row (docs/api/onboarding.md).
export function BulkDocuments({
  regimeCode,
  competencyTypes,
  vaultTypes,
  medicalMonths,
  workers,
  ids,
}: {
  regimeCode: string;
  competencyTypes: CompetencyType[];
  vaultTypes: DocumentType[];
  medicalMonths: number;
  workers: { id: string; label: string }[];
  // Record ids made on the server, one per row. After a save the page sends
  // new ones.
  ids: string[];
}) {
  const [spent, setSpent] = useState<Set<string>>(() => new Set(ids.slice(0, 1)));
  const [rows, setRows] = useState<Row[]>(() => [blank(ids[0], "competency")]);
  const [message, setMessage] = useState<{ tone: "ok" | "danger"; text: string } | null>(null);
  const [busy, start] = useTransition();

  function blank(id: string, kind: DocumentKind, workerId = ""): Row {
    return {
      id,
      kind,
      workerId,
      typeKey: kind === "competency" ? (competencyTypes[0]?.key ?? "") : kind === "vault_document" ? (vaultTypes[0]?.key ?? "") : "",
      title: "",
      outcome: "fit",
      number: "",
      issuedOn: "",
      expiresOn: "",
      file: null,
    };
  }

  const free = ids.filter((id) => !spent.has(id));
  const edit = (id: string, patch: Partial<Row>) => setRows((all) => all.map((r) => (r.id === id ? { ...r, ...patch, error: undefined } : r)));

  function addRow() {
    const id = free[0];
    if (!id) return;
    const last = rows.at(-1);
    setSpent(new Set([...spent, id]));
    setRows([...rows, blank(id, last?.kind ?? "competency", last?.kind === "vault_document" ? "" : (last?.workerId ?? ""))]);
  }

  const typeOf = (r: Row) =>
    r.kind === "competency" ? competencyTypes.find((t) => t.key === r.typeKey) : r.kind === "vault_document" ? vaultTypes.find((t) => t.key === r.typeKey) : undefined;
  const expiry = (r: Row) => (r.kind === "medical" ? "required" : (typeOf(r)?.expiry ?? "optional"));

  // What's missing, before anything is sent. The API checks again.
  function check(r: Row): string | undefined {
    if (r.kind !== "vault_document" && !r.workerId) return "Choose the worker.";
    if (r.kind !== "medical" && !r.typeKey) return "Choose the type.";
    if (r.kind !== "vault_document" && !r.issuedOn) return r.kind === "medical" ? "Write when they were examined." : "Write when it was issued.";
    if (expiry(r) === "required" && !r.expiresOn) return "This type needs its expiry date.";
    if (!r.file && !r.fileId) return "Choose the file.";
    if (r.file && r.file.size > MAX_FILE) return "The file is over 20 MB. Upload a smaller scan or PDF.";
    if (r.file && !TYPES.includes(r.file.type)) return "Upload a PDF, JPEG or PNG file.";
    return undefined;
  }

  const toBulkRow = (r: Row): BulkRow => ({
    row: r.id,
    kind: r.kind,
    record_id: r.id,
    file_id: r.fileId,
    worker_id: r.kind === "vault_document" ? undefined : r.workerId,
    type_key: r.kind === "medical" ? undefined : r.typeKey,
    title: r.kind === "vault_document" ? r.title.trim() || typeOf(r)?.label : undefined,
    outcome: r.kind === "medical" ? r.outcome : undefined,
    number: r.kind === "competency" ? r.number : undefined,
    issued_on: r.issuedOn || undefined,
    expires_on: expiry(r) === "none" ? undefined : r.expiresOn || undefined,
  });

  function run() {
    setMessage(null);
    const checked = rows.map((r) => ({ ...r, error: check(r) }));
    if (checked.some((r) => r.error)) {
      setRows(checked);
      setMessage({ tone: "danger", text: "Fix the rows marked below first." });
      return;
    }
    start(async () => {
      let current: Row[] = checked;
      // 1. The files not sealed yet, a chunk at a time.
      const waiting = current.filter((r) => r.file && (!r.fileId || r.fileSig !== sig(r.file)));
      for (const chunk of chunks(waiting)) {
        const inChunk = new Set(chunk.map((r) => r.id));
        current = current.map((r) => (inChunk.has(r.id) ? { ...r, status: "uploading" } : r));
        setRows(current);
        const form = new FormData();
        form.set("rows", JSON.stringify(chunk.map((r) => ({ row: r.id, kind: r.kind, record_id: r.id }))));
        for (const r of chunk) form.append(`file:${r.id}`, r.file!);
        const out = await uploadBulkFiles(form);
        current = current.map((r) => {
          const f = out.files.find((x) => x.row === r.id);
          if (!f) return inChunk.has(r.id) ? { ...r, status: undefined, error: out.error ?? "Not uploaded. Try again." } : r;
          return f.file_id
            ? { ...r, fileId: f.file_id, fileSig: sig(r.file!), status: "uploaded", error: undefined }
            : { ...r, status: undefined, error: f.error };
        });
        setRows(current);
      }
      if (current.some((r) => r.error)) {
        setMessage({ tone: "danger", text: "Some files didn't upload. Fix those rows and press the button again: the files already up aren't sent again." });
        return;
      }

      // 2. Every record together: all or nothing.
      const saved = await saveBulkDocuments(regimeCode, current.map(toBulkRow));
      if (saved.result) {
        const { created, repeated } = saved.result;
        setMessage({
          tone: "ok",
          text: `Saved ${created} ${created === 1 ? "record" : "records"}${repeated ? `, and ${repeated} ${repeated === 1 ? "was" : "were"} saved already` : ""}.`,
        });
        const next = free.find((id) => !current.some((r) => r.id === id));
        setRows(next ? [blank(next, "competency")] : []);
        if (next) setSpent(new Set([...spent, next]));
        return;
      }
      const byRow = new Map<string, string[]>();
      for (const p of saved.problems ?? []) byRow.set(p.row, [...(byRow.get(p.row) ?? []), sentence(p.error)]);
      setRows(current.map((r) => ({ ...r, error: byRow.get(r.id)?.join(" ") })));
      setMessage({
        tone: "danger",
        text: `${saved.error ?? "Nothing was saved."} Fix the rows marked below and press the button again; the files already up aren't sent again.`,
      });
    });
  }

  if (competencyTypes.length === 0 && vaultTypes.length === 0) {
    return <Alert tone="info">This site&apos;s regulations have no certificate or company document types.</Alert>;
  }

  return (
    <div className="space-y-3">
      {workers.length === 0 && (
        <Alert tone="info">The register has no active workers yet: import them above first, then reload this page to load their certificates.</Alert>
      )}
      {rows.map((r, i) => {
        const type = typeOf(r);
        const exp = expiry(r);
        return (
          <fieldset key={r.id} disabled={busy} className={cx("rounded-lg border p-3", r.error ? "border-danger/50" : "border-line")}>
            <legend className="px-1 text-xs text-muted">Row {i + 1}</legend>
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(190px,1fr))]">
              <Field label="What">
                <Select
                  value={r.kind}
                  onChange={(e) => {
                    // Another kind is another file purpose: the file goes up again.
                    const kind = e.currentTarget.value as DocumentKind;
                    edit(r.id, { ...blank(r.id, kind, r.workerId), file: r.file, fileId: undefined, fileSig: undefined, status: undefined });
                  }}
                >
                  {(["competency", "medical", "vault_document"] as const)
                    .filter((k) => (k === "competency" ? competencyTypes.length > 0 : k === "vault_document" ? vaultTypes.length > 0 : true))
                    .map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
                </Select>
              </Field>
              {r.kind !== "vault_document" ? (
                <Field label="Worker">
                  <Select value={r.workerId} onChange={(e) => edit(r.id, { workerId: e.currentTarget.value })}>
                    <option value="" disabled>Choose…</option>
                    {workers.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}
                  </Select>
                </Field>
              ) : (
                <Field label="Title" hint="Left empty, the type's name.">
                  <Input value={r.title} maxLength={200} placeholder={type?.label} onChange={(e) => edit(r.id, { title: e.currentTarget.value })} />
                </Field>
              )}
              {r.kind === "medical" ? (
                <Field label="Outcome" hint="Only the outcome and dates are kept as data.">
                  <Select value={r.outcome} onChange={(e) => edit(r.id, { outcome: e.currentTarget.value as MedicalOutcome })}>
                    <option value="fit">Fit</option>
                    <option value="fit_with_restrictions">Fit with restrictions</option>
                    <option value="unfit">Unfit</option>
                  </Select>
                </Field>
              ) : (
                <Field label="Type" hint={type?.source_ref}>
                  <Select value={r.typeKey} onChange={(e) => edit(r.id, { typeKey: e.currentTarget.value })}>
                    {(r.kind === "competency" ? competencyTypes : vaultTypes).map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
                  </Select>
                </Field>
              )}
              {r.kind === "competency" && (
                <Field label="Number (optional)">
                  <Input value={r.number} maxLength={100} onChange={(e) => edit(r.id, { number: e.currentTarget.value })} />
                </Field>
              )}
              <Field label={r.kind === "medical" ? "Examined on" : r.kind === "competency" ? "Issued on" : "Issued on (optional)"}>
                <Input type="date" value={r.issuedOn} onChange={(e) => edit(r.id, { issuedOn: e.currentTarget.value })} />
              </Field>
              {exp !== "none" && (
                <Field
                  label={exp === "required" ? "Expires on" : "Expires on (optional)"}
                  hint={r.kind === "medical" ? `Usually ${medicalMonths} months after; the certificate's date wins.` : undefined}
                >
                  <Input type="date" value={r.expiresOn} onChange={(e) => edit(r.id, { expiresOn: e.currentTarget.value })} />
                </Field>
              )}
              <Field label="File" hint={r.fileId && r.file && r.fileSig === sig(r.file) ? "Uploaded and sealed." : "PDF, JPEG or PNG, up to 20 MB."}>
                <Input type="file" accept={ACCEPT} className="py-1.5" onChange={(e) => edit(r.id, { file: e.currentTarget.files?.[0] ?? null })} />
              </Field>
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              <span className={cx("text-xs", r.error ? "text-danger" : "text-muted")}>
                {r.error ?? (r.status === "uploading" ? "Uploading…" : r.status === "uploaded" ? "File uploaded" : "")}
              </span>
              {rows.length > 1 && (
                <button type="button" className={buttonClass("ghost", "sm")} onClick={() => setRows(rows.filter((x) => x.id !== r.id))}>
                  Remove row
                </button>
              )}
            </div>
          </fieldset>
        );
      })}

      {message && <Alert tone={message.tone}>{message.text}</Alert>}
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass("secondary")} disabled={busy || free.length === 0} onClick={addRow}>
          + Add a row
        </button>
        <button type="button" className={buttonClass("primary")} disabled={busy || rows.length === 0} onClick={run}>
          {busy ? "Working…" : `Upload and save ${rows.length} ${rows.length === 1 ? "record" : "records"}`}
        </button>
      </div>
    </div>
  );
}

// Rows in groups that fit one Server Action: under CHUNK_BYTES of files, and
// at most 100 declarations (the batch's limit).
function chunks(rows: Row[]): Row[][] {
  const out: Row[][] = [];
  let group: Row[] = [];
  let size = 0;
  for (const r of rows) {
    const n = r.file?.size ?? 0;
    if (group.length > 0 && (size + n > CHUNK_BYTES || group.length >= 100)) {
      out.push(group);
      group = [];
      size = 0;
    }
    group.push(r);
    size += n;
  }
  if (group.length > 0) out.push(group);
  return out;
}

const sentence = (s: string) => {
  const t = s.charAt(0).toUpperCase() + s.slice(1);
  return t.endsWith(".") ? t : `${t}.`;
};
