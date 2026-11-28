// Reads from the Go API, on the Next.js server only (the web app's rule).
// The API has no admin endpoints yet; its two health checks are public, with
// no sign-in, so the overview shows them live:
//   GET /healthz       the API and its database (503 "db unavailable");
//   GET /healthz/jobs  the reminder jobs and the phone sync's pull lag:
//                      503 with `stale` naming what's behind, and
//                      `oldest_write_seconds` (docs/api/notifications.md).

const API_URL = (process.env.API_URL ?? "http://localhost:8080").replace(/\/$/, "");

export type Health = {
  apiUrl: string;
  // Reachable at all.
  api: "up" | "down";
  database: "up" | "down" | "unknown";
  jobs: {
    state: "ok" | "stale" | "unknown";
    stale: string[];
    // How long the oldest write still open on the database has run: every
    // phone's pull waits behind it.
    oldestWriteSeconds: number | null;
  };
};

async function probe(path: string): Promise<{ status: number; body: Record<string, unknown> } | null> {
  try {
    const res = await fetch(`${API_URL}${path}`, { cache: "no-store", signal: AbortSignal.timeout(3000) });
    let body: Record<string, unknown> = {};
    try {
      const json: unknown = await res.json();
      if (json && typeof json === "object") body = json as Record<string, unknown>;
    } catch {
      // Not JSON: the status says enough.
    }
    return { status: res.status, body };
  } catch {
    return null;
  }
}

export async function getHealth(): Promise<Health> {
  const [db, jobs] = await Promise.all([probe("/healthz"), probe("/healthz/jobs")]);
  const stale = Array.isArray(jobs?.body.stale) ? jobs.body.stale.filter((s): s is string => typeof s === "string") : [];
  const oldest = jobs?.body.oldest_write_seconds;
  return {
    apiUrl: API_URL,
    api: db || jobs ? "up" : "down",
    database: !db ? "unknown" : db.status === 200 ? "up" : "down",
    jobs: {
      state: !jobs || (jobs.status !== 200 && jobs.status !== 503) ? "unknown" : jobs.status === 200 ? "ok" : "stale",
      stale,
      oldestWriteSeconds: typeof oldest === "number" ? oldest : null,
    },
  };
}
