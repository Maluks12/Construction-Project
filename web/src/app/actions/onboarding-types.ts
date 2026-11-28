// What the set-up Server Actions (./onboarding.ts) take and hand back. Kept
// apart because a "use server" file exports only async functions.

import type { DocumentKind, DocumentsResult, ImportResult, ItemProblem, MedicalOutcome } from "@/lib/types";

export type ImportOutcome = {
  result?: ImportResult;
  error?: string;
  // A problem with the file as a whole (ImportFileProblem).
  column?: string | null;
  row?: number | null;
};

// What the browser sends for one row of a bulk load. The record id was made
// when the page was shown (one per row), so sending the batch again after a
// lost answer repeats the same records instead of making new ones.
export type BulkRow = {
  row: string;
  kind: DocumentKind;
  record_id: string;
  file_id?: string;
  worker_id?: string;
  type_key?: string;
  title?: string;
  outcome?: MedicalOutcome;
  number?: string;
  issued_on?: string;
  expires_on?: string;
};

export type UploadOutcome = { files: { row: string; file_id?: string; error?: string }[]; error?: string };

export type SaveOutcome = {
  result?: DocumentsResult;
  error?: string;
  // Each problem with the row it belongs to.
  problems?: (ItemProblem & { row: string })[];
};
