// An API call that didn't succeed. Status 0: the server couldn't be reached
// (no signal, or the request timed out). Kept apart from api.ts so the sync
// code, which has no React Native imports, can use it too.
export class ApiError extends Error {
  status: number;
  // The whole error body, for the structured ones (IncompleteInspection's
  // item_keys, EvidenceProblem's evidence_ids...).
  body: Record<string, unknown>;

  constructor(status: number, message: string, body: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.body = body;
  }
}

// Couldn't reach the server: what the outbox and the phone's copy are for.
export const unreachable = (e: unknown) => e instanceof ApiError && e.status === 0;
