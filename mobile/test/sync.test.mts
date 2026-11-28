// Tests for sync.ts against a fake API: push answers, photos, pulls, resets, lost sites. Run with `npm test` (Node 22.18 or later: it runs
// TypeScript by stripping the types).

import { strict as assert } from "node:assert";
import { ApiError } from "../src/lib/api-error.ts";
import { LocalCopy } from "../src/lib/local.ts";
import { Outbox, type Queued } from "../src/lib/outbox.ts";
import { Sync } from "../src/lib/sync.ts";

const S = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
let clock = Date.parse("2026-11-28T08:00:00Z");

type Rec = { ref: string; method: string; path: string; body: unknown };
type Answer = { status: number; body?: unknown; retry_after?: number };

function setup(server: {
  push?: (records: Rec[], call: number) => Answer[] | ApiError | { processed: number; results: Answer[] };
  get?: (path: string) => unknown;
  complete?: (path: string) => unknown;
  offline?: boolean;
}) {
  const saved: Queued[][] = [];
  const outbox = new Outbox(async (items) => { saved.push(items); });
  const copy = new LocalCopy();
  const uploads: { url: string; bytes: number[] }[] = [];
  const pushes: Rec[][] = [];
  const photos = new Map<string, Uint8Array>([["p1.bin", Uint8Array.from([1, 2, 3])]]);
  let signedOut = 0;
  const call = async <T,>(path: string, init?: { method?: string; body?: unknown }): Promise<T> => {
    if (server.offline) throw new ApiError(0, "offline");
    if (path === "/v1/sync/push") {
      const records = (init!.body as { records: Rec[] }).records;
      pushes.push(records);
      const out = server.push!(records, pushes.length);
      if (out instanceof ApiError) throw out;
      if (Array.isArray(out)) return { server_time: new Date(clock).toISOString(), processed: out.length, results: out.map((r, i) => ({ ref: records[i].ref, ...r })) } as T;
      return { server_time: new Date(clock).toISOString(), processed: out.processed, results: out.results.map((r, i) => ({ ref: records[i].ref, ...r })) } as T;
    }
    if (path.endsWith("/complete")) return server.complete!(path) as T;
    const v = server.get?.(path);
    if (v instanceof ApiError) throw v;
    if (v === undefined) throw new ApiError(404, "site not found");
    return v as T;
  };
  const sync = new Sync({
    outbox, copy, call,
    upload: async (u, bytes) => { uploads.push({ url: u.url, bytes: [...bytes] }); return 200; },
    photos: { read: async (f) => photos.get(f), remove: async (f) => { photos.delete(f); } },
    now: () => clock,
    save: async () => {},
    signedOut: () => { signedOut++; },
    changed: () => {},
  });
  return { outbox, copy, sync, uploads, pushes, photos, saved, signedOut: () => signedOut };
}

let id = 0;
const rec = (path: string, extra: Partial<Queued> = {}): Queued => ({
  id: `r${++id}`, method: "PUT", path, body: { x: 1 }, site: path.includes(S2) ? S2 : path.includes(S) ? S : null,
  label: "", queuedAt: "x", state: "waiting", tries: 0, ...extra,
});

const emptyPulls = (path: string) => {
  if (path.startsWith("/v1/sync?") || path === "/v1/sync") return { server_time: new Date(clock).toISOString(), reset: false, has_more: false, cursor: "c-org", items: [], me: { user_id: "u" }, sites: [] };
  return undefined;
};

// ---- 1. Push: every kind of answer, and the photo flow ----
{
  const t = setup({
    push: (records, n) => records.map((r): Answer => {
      if (r.path.includes("/evidence/")) return { status: 201, body: { id: "e1", status: "pending", upload: { method: "PUT", url: "https://store/e1", headers: {}, expires_at: new Date(clock + 900_000).toISOString() } } };
      if (r.path.includes("/items/")) return n === 1 ? { status: 409, body: { error: "evidence not verified yet" } } : { status: 200, body: {} };
      if (r.path.includes("/sign-ins/")) return { status: 409, body: { error: "this worker is already signed in", sign_in_id: "other" } };
      if (r.path.includes("/attendance/")) return { status: 409, body: { error: "talk changed since base_updated_at; get it and edit again", current: { id: "t" } } };
      if (r.path.includes("/actions/")) return { status: 404, body: { error: "action not found" } };
      if (r.path.includes("/roster/")) return { status: 400, body: { error: "reason must be 1-500 characters" } };
      if (r.path.includes("/diary/")) return { status: 503, body: { error: "server busy, try again" }, retry_after: 7 };
      return { status: 201, body: {} };
    }),
    complete: () => ({ id: "e1", status: "verified" }),
    get: emptyPulls,
  });
  await t.outbox.add(rec(`/v1/sites/${S}/evidence/e1`, { photo: { file: "p1.bin", capturedAt: "x", stage: "declare" } }));
  await t.outbox.add(rec(`/v1/sites/${S}/inspections/i1/items/base`));
  await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/t1`));
  await t.outbox.add(rec(`/v1/sites/${S}/sign-ins/s1`));
  await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/t1/attendance/a1`));
  await t.outbox.add(rec(`/v1/sites/${S}/actions/a1/closeouts/c1`));
  await t.outbox.add({ ...rec(`/v1/sites/${S}/roster/w1/remove`), method: "POST" });
  await t.outbox.add(rec(`/v1/construction/sites/${S}/diary/2026-11-28/revisions/r1`));
  await t.sync.run();
  const st = Object.fromEntries(t.outbox.all().map((q) => [q.path.split("/").slice(-2).join("/"), q.state]));
  assert.equal(st["evidence/e1"], "sent");
  assert.equal(t.outbox.all()[0].photo?.stage, "done");
  assert.deepEqual(t.uploads, [{ url: "https://store/e1", bytes: [1, 2, 3] }]);
  assert.equal(t.photos.has("p1.bin"), false, "the photo's file is gone once it's sealed");
  assert.equal(st["items/base"], "sent", "the answer went again after its photo was sealed");
  assert.equal(st["toolbox-talks/t1"], "sent");
  assert.equal(st["sign-ins/s1"], undefined, "dropped (already signed in elsewhere), then pruned");
  assert.equal(st["attendance/a1"], "conflict");
  assert.deepEqual((t.outbox.all().find((q) => q.path.endsWith("/a1"))!.result as any).current, { id: "t" });
  assert.equal(st["closeouts/c1"], "later", "a missing parent goes again later, not straight to failed");
  assert.equal(t.outbox.all().find((q) => q.path.endsWith("/c1"))!.tries, 1, "only once per sync");
  assert.equal(st["w1/remove"], "failed");
  assert.equal(st["revisions/r1"], "waiting");
  assert.equal(t.outbox.all().find((q) => q.path.endsWith("/r1"))!.notBefore, clock + 7000);
  assert.equal(t.pushes.length, 2);
  assert.deepEqual(t.pushes[1].map((r) => r.path.split("/").pop()), ["base"]);
}

// ---- 2. A record the batch refuses (index), and a batch too large ----
{
  let calls = 0;
  const t = setup({
    push: (records) => {
      calls++;
      if (records.some((r) => r.path.endsWith("/bad"))) return new ApiError(400, "Route not allowed in a batch.", { error: "route not allowed in a batch", index: records.findIndex((r) => r.path.endsWith("/bad")) });
      if (records.length > 2) return new ApiError(400, "Batch too large.", { error: "batch too large; at most 1 MiB", index: null });
      return records.map(() => ({ status: 201 }));
    },
    get: emptyPulls,
  });
  for (let i = 0; i < 4; i++) await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/t${i}`));
  await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/bad`));
  await t.sync.run();
  const states = t.outbox.all().map((q) => q.state);
  assert.deepEqual(states, ["sent", "sent", "sent", "sent", "failed"]);
  assert.ok(calls >= 3);
}

// ---- 3. `processed` short of the batch: the rest go again ----
{
  const t = setup({
    push: (records, n) => (n === 1 ? { processed: 1, results: [{ status: 201 }] } : records.map(() => ({ status: 201 }))),
    get: emptyPulls,
  });
  for (let i = 0; i < 3; i++) await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/p${i}`));
  await t.sync.run();
  assert.deepEqual(t.outbox.all().map((q) => q.state), ["sent", "sent", "sent"]);
  assert.equal(t.pushes.length, 2);
  assert.equal(t.pushes[1].length, 2);
}

// ---- 4. Pull: paging, the reference fetched once, then a reset and a lost site ----
{
  const site = (sid: string) => ({ site: { id: sid, name: sid, status: "active" }, regime_code: "za", reference_sha256: "h1" });
  let orgCalls = 0;
  let refCalls = 0;
  let sites = [site(S), site(S2)];
  let resetSite = false;
  const t = setup({
    push: (records) => records.map(() => ({ status: 201 })),
    get: (path) => {
      if (path.startsWith("/v1/sync") && !path.startsWith("/v1/sync/sites")) {
        orgCalls++;
        const first = !path.includes("cursor=c-org-1");
        return { server_time: new Date(clock + 120_000).toISOString(), reset: false, has_more: first && orgCalls === 1, cursor: first && orgCalls === 1 ? "c-org-1" : "c-org-2", me: { user_id: "u" }, sites,
          items: [{ kind: "worker", id: `w${orgCalls}`, data: { id: `w${orgCalls}`, name: "W", active: true } }] };
      }
      if (path.endsWith("/reference")) {
        refCalls++;
        const sid = path.split("/")[4];
        return { site_id: sid, regime_code: "za", sha256: "h1", parts: { checklists: { checklists: [] } } };
      }
      const m = /^\/v1\/sync\/sites\/([^/?]+)/.exec(path);
      if (m) {
        if (!sites.some((s) => s.site.id === m[1])) return undefined;
        // A real server answers reset once: the cursor it sends then is good.
        const reset = resetSite && m[1] === S;
        if (reset) resetSite = false;
        return { server_time: new Date(clock).toISOString(), reset, has_more: false, cursor: `c-${m[1]}`,
          items: [{ kind: "inspection", id: `i-${m[1]}`, data: { id: `i-${m[1]}`, status: "completed" } }] };
      }
      return undefined;
    },
  });
  await t.sync.run();
  assert.equal(t.copy.meta.cursors.org, "c-org-2");
  assert.equal(t.copy.meta.cursors[S], `c-${S}`);
  assert.ok(t.copy.meta.pulledAt[S]);
  assert.equal(refCalls, 1, "one fetch for the regime both sites share");
  assert.equal(t.copy.meta.serverOffsetMs, 0);
  assert.equal(t.sync.status.online, true);
  const ctx = { now: () => clock, photoTime: () => undefined };
  assert.equal((t.copy.read(`/v1/sites/${S}/inspections/i-${S}`, [], ctx) as any).status, "completed");
  assert.equal((t.copy.read("/v1/workers/w2", [], ctx) as any).name, "W");

  // Sent yesterday on S, then the server was restored: it goes again.
  await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/old`, { state: "sent", sentAt: clock - 86_400_000 }));
  await t.outbox.add(rec(`/v1/sites/${S2}/toolbox-talks/s2`, { state: "waiting" }));
  t.outbox.all()[1].state = "waiting";
  sites = [site(S)];
  resetSite = true;
  // S2 is gone before its record could go: no access.
  const before = t.pushes.length;
  t.outbox.all()[1].notBefore = clock + 999_999;
  await t.sync.run();
  assert.equal(t.outbox.all()[0].state, "waiting", "resent after the reset");
  assert.equal(t.outbox.all()[1].state, "no_access");
  assert.equal(t.copy.meta.cursors[S2], undefined);
  assert.equal(t.copy.read(`/v1/sites/${S2}/inspections/i-${S2}`, [], ctx), undefined);
  assert.ok(t.pushes.length >= before);
  await t.sync.run();
  assert.equal(t.outbox.all()[0].state, "sent");
}

// ---- 5. Offline: nothing lost ----
{
  const t = setup({ offline: true });
  await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/off`));
  await t.sync.run();
  assert.equal(t.sync.status.online, false);
  assert.equal(t.outbox.all()[0].state, "waiting");
}

// ---- 6. A 401 for a record: the batch stops and the phone signs out ----
{
  const t = setup({ push: (records) => records.map((_, i) => (i === 0 ? { status: 401 } : { status: 201 })), get: emptyPulls });
  await t.outbox.add(rec(`/v1/sites/${S}/toolbox-talks/x`));
  await t.sync.run();
  assert.equal(t.signedOut(), 1);
  assert.equal(t.outbox.all()[0].state, "waiting");
}

// ---- 7. An expired upload link: declared again for a fresh one ----
{
  let declared = 0;
  const t = setup({
    push: (records) => records.map(() => {
      declared++;
      return { status: 200, body: { id: "e9", status: "pending", upload: { method: "PUT", url: `https://store/${declared}`, headers: {}, expires_at: new Date(clock + (declared === 1 ? -1 : 900_000)).toISOString() } } };
    }),
    complete: () => ({ id: "e9", status: "verified" }),
    get: emptyPulls,
  });
  await t.outbox.add(rec(`/v1/sites/${S}/evidence/e9`, { photo: { file: "p1.bin", capturedAt: "x", stage: "declare" } }));
  await t.sync.run();
  // Declared again in the same sync, uploaded with the fresh link only.
  assert.equal(t.outbox.all()[0].photo?.stage, "done");
  assert.deepEqual(t.uploads.map((u) => u.url), ["https://store/2"]);
}
console.log("sync: ok");
