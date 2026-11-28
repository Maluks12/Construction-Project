"use server";

// The first-run set-up (ONBOARD): the worker register from a CSV file and
// certificates, medicals and company documents in bulk. Owners and SHE
// officers; online only. docs/api/workers.md and docs/api/onboarding.md.

import { createHash } from "node:crypto";

import { revalidatePath } from "next/cache";

import { ApiError, api } from "@/lib/api";
import { getMe } from "@/lib/data";
import { declaration, fileIdOf, idFromHash, readFile, store, type CheckedFile } from "@/lib/upload";
import type {
  BatchDeclareItem,
  BatchDeclareResponse,
  DocumentItem,
  DocumentKind,
  DocumentsResult,
  FilePurpose,
  ImportResult,
  ItemProblem,
} from "@/lib/types";

import type { BulkRow, ImportOutcome, SaveOutcome, UploadOutcome } from "./onboarding-types";

// ---- The worker register from a spreadsheet ----

// workers.md: the file is the body, at most 1 MiB and 5,000 workers.
const MAX_IMPORT_BYTES = 1024 * 1024;

// One PUT /v1/worker-imports/:importId, a dry run or the import itself.
// The import id comes from the organisation and the file's hash: the same
// file always gets the same id, so importing it again after a lost answer
// returns the first result instead of a second import, and a different file
// gets an id of its own.
export async function importWorkers(form: FormData): Promise<ImportOutcome> {
  const file = form.get("file");
  const dryRun = form.get("dry_run") === "true";
  if (!(file instanceof File) || file.size === 0) return { error: "Choose the CSV file." };
  if (/\.(xlsx|xlsm|xls)$/i.test(file.name)) {
    return { error: "That's an Excel workbook. In Excel choose File › Save As › CSV UTF-8, then choose the .csv file here." };
  }
  if (file.size > MAX_IMPORT_BYTES) {
    return { error: "The file is over 1 MB (about 10,000 rows). Split it into smaller files." };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const me = await getMe();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const importId = idFromHash(`${me.org_id}:worker-import:${sha256}`);

  try {
    // The type is set here, never taken from the browser: Windows reports a
    // .csv as application/vnd.ms-excel, or as nothing at all.
    const result = await api<ImportResult>(`/v1/worker-imports/${importId}${dryRun ? "?dry_run=true" : ""}`, {
      method: "PUT",
      raw: { body: bytes, contentType: "text/csv" },
    });
    if (!dryRun) {
      revalidatePath("/people");
      revalidatePath("/setup");
    }
    return { result };
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    // Row problems: an ImportResult listing every one; nothing was imported.
    if (e.status === 400 && Array.isArray(e.body.problems)) {
      return { result: e.body as unknown as ImportResult, error: e.message };
    }
    return {
      error: e.message,
      column: typeof e.body.column === "string" ? e.body.column : null,
      row: typeof e.body.row === "number" ? e.body.row : null,
    };
  }
}

// ---- Documents in bulk ----

const PURPOSE: Record<DocumentKind, FilePurpose> = {
  competency: "competency",
  medical: "medical",
  vault_document: "org_document",
};

// One chunk of a bulk load's files: declares them in one request
// (POST /v1/files/batch), then uploads each to its signed link and completes
// it. The browser sends a chunk at a time, as a Server Action takes 21 MB.
// Each file's id comes from its row's record id and kind and the file's
// hash, so a file sent again is the sealed one already there (200), not a
// new upload, and a row changed to another kind (another purpose) gets a new
// id instead of "file id already used with different details".
export async function uploadBulkFiles(form: FormData): Promise<UploadOutcome> {
  let rows: Pick<BulkRow, "row" | "kind" | "record_id">[];
  try {
    rows = JSON.parse(String(form.get("rows") ?? "[]"));
  } catch {
    return { files: [], error: "The upload was malformed. Reload the page and try again." };
  }

  const out: UploadOutcome["files"] = [];
  const ready: { row: string; file: CheckedFile; item: BatchDeclareItem }[] = [];
  for (const r of rows) {
    try {
      const file = await readFile(form.get(`file:${r.row}`));
      ready.push({ row: r.row, file, item: { file_id: fileIdOf(`${r.record_id}:${r.kind}`, file), ...declaration(file, PURPOSE[r.kind]) } });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      out.push({ row: r.row, error: e.message });
    }
  }
  if (ready.length === 0) return { files: out };

  let declared: BatchDeclareResponse;
  try {
    declared = await api<BatchDeclareResponse>("/v1/files/batch", { method: "POST", body: { files: ready.map((r) => r.item) } });
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    return { files: [...out, ...ready.map((r) => ({ row: r.row, error: e.message }))] };
  }

  // One result per declaration, in order, each with the status its own PUT
  // would have had. A few at a time to storage, as the reference suggests.
  const results = declared.results;
  const work = ready.map((r, i) => async () => {
    const res = results[i];
    if (!res || !res.file || res.status >= 400) {
      out.push({ row: r.row, error: res?.error ? capital(res.error) : "The file couldn't be declared. Try again." });
      return;
    }
    try {
      out.push({ row: r.row, file_id: await store(res.file, r.file.bytes) });
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      out.push({ row: r.row, error: e.message });
    }
  });
  for (let i = 0; i < work.length; i += 4) await Promise.all(work.slice(i, i + 4).map((run) => run()));
  return { files: out };
}

const orNull = (s: string | undefined) => (s && s.trim() !== "" ? s.trim() : null);

function itemOf(r: BulkRow, regimeCode: string, at: string): DocumentItem {
  const fileId = r.file_id ?? "";
  switch (r.kind) {
    case "competency":
      return {
        kind: "competency",
        id: r.record_id,
        worker_id: r.worker_id ?? null,
        competency: {
          regime_code: regimeCode,
          type_key: r.type_key ?? "",
          number: orNull(r.number),
          issued_on: r.issued_on ?? "",
          expires_on: orNull(r.expires_on),
          file_id: fileId,
          client_recorded_at: at,
        },
      };
    case "medical":
      return {
        kind: "medical",
        id: r.record_id,
        worker_id: r.worker_id ?? null,
        medical: {
          regime_code: regimeCode,
          outcome: r.outcome ?? "fit",
          examined_on: r.issued_on ?? "",
          expires_on: r.expires_on ?? "",
          file_id: fileId,
          client_recorded_at: at,
        },
      };
    case "vault_document":
      return {
        kind: "vault_document",
        id: r.record_id,
        document: {
          regime_code: regimeCode,
          type_key: r.type_key ?? "",
          title: (r.title ?? "").trim(),
          version: {
            file_id: fileId,
            issued_on: orNull(r.issued_on),
            expires_on: orNull(r.expires_on),
            client_uploaded_at: at,
          },
        },
      };
  }
}

// Saves every row's record in one POST /v1/onboarding/documents: all or
// nothing. Problems come back by index, so each is matched to its row.
export async function saveBulkDocuments(regimeCode: string, rows: BulkRow[]): Promise<SaveOutcome> {
  const at = new Date().toISOString();
  const items = rows.map((r) => itemOf(r, regimeCode, at));
  const withRows = (problems: ItemProblem[]) => problems.map((p) => ({ ...p, row: rows[p.index]?.row ?? "" }));
  try {
    const result = await api<DocumentsResult>("/v1/onboarding/documents", { method: "POST", body: { items } });
    revalidatePath("/people");
    revalidatePath("/organisation");
    revalidatePath("/setup");
    return { result };
  } catch (e) {
    if (!(e instanceof ApiError)) throw e;
    // 400 (problems) and 409 (a file not verified yet): a DocumentsResult
    // naming every item's problem. Nothing was saved.
    const problems = Array.isArray(e.body.problems) ? withRows(e.body.problems as ItemProblem[]) : undefined;
    return { error: e.message, problems };
  }
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1) + (s.endsWith(".") ? "" : ".");
