// The phone's copy (SYNC): what it can show without signal.
//
//   - Every record the sync pull sends, under the GET path that returns it
//     (docs/api/sync.md, "What a pull holds"), and the regime's reference
//     data (checklists, toolbox topics, document and incident types).
//   - The answers of GETs made online, kept as a fallback.
//   - The captures still in the outbox, laid over both whenever something is
//     read: a talk started offline shows, with the names signed on it.
//
// A GET that can't reach the server is answered from here (api.ts). A write
// that waits in the outbox gets its answer built here, from the request and
// this copy, as far as the phone can know it: what only the server works out
// (an incident's deadlines, a sign-in's warnings) comes with the next sync.
// No React Native imports, so the tests run it in Node.

import type { Queued } from "./outbox";
import { TO_SEND } from "./outbox";
import { matchPattern, pushRoute, siteOf } from "./routes";
import type {
  Action,
  Attendance,
  ChecklistCatalog,
  Closeout,
  DeadlineDetail,
  Diary,
  Inspection,
  InspectionItem,
  Me,
  Notification,
  PullItem,
  Reference,
  Revision,
  Sheet,
  SignIn,
  SignInDay,
  SyncSite,
  Talk,
  ToolboxTopicList,
  WorkerDetail,
} from "./types";

export const TZ = "Africa/Johannesburg";

// Mirrors format.ts sastDay, kept here so this file has no app imports.
const dayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ });
export const sastDay = (iso: string) => dayFmt.format(new Date(iso));

export const NOT_FOUND = Symbol("not on this phone");

type Entry = { body: unknown; at: number; pulled: boolean };

export type Meta = {
  me: Me | null;
  sites: SyncSite[];
  // The pull's cursors: "org" and each site id.
  cursors: Record<string, string>;
  // When each scope ("org" or a site id) last finished a pass; null: never.
  pulledAt: Record<string, number>;
  // Each site's regime and the reference data's hash held for each regime.
  siteRegime: Record<string, string>;
  refSha: Record<string, string>;
  // Server time minus this phone's time, from the last pull or push.
  serverOffsetMs: number | null;
  lastSyncAt: number | null;
};

const blankMeta = (): Meta => ({
  me: null,
  sites: [],
  cursors: {},
  pulledAt: {},
  siteRegime: {},
  refSha: {},
  serverOffsetMs: null,
  lastSyncAt: null,
});

// Online answers kept per scope beyond what the pull sends.
const MAX_KEPT_GETS = 300;

const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));

// What a queued record's answer is built from.
type Rec = { id: string; method: string; path: string; body: Record<string, unknown>; params: Record<string, string>; pattern: string };

export type Ctx = {
  now: () => number;
  // When a photo still in the outbox was taken.
  photoTime: (evidenceId: string) => string | undefined;
};

export class LocalCopy {
  meta: Meta = blankMeta();
  private paths = new Map<string, Entry>();
  private refs = new Map<string, Record<string, unknown>>();
  // What changed since the last save: "meta", "ref:<code>", or a scope.
  private dirty = new Set<string>();
  private local = new WeakSet<object>();

  // ---- Saving and loading (offline.ts writes these to the store) ----

  scopeOf(path: string) {
    return siteOf(path) ?? "org";
  }

  takeDirty() {
    const out = [...this.dirty];
    this.dirty.clear();
    return out;
  }

  dumpScope(scope: string): Record<string, Entry> {
    const out: Record<string, Entry> = {};
    for (const [p, e] of this.paths) if (this.scopeOf(p) === scope) out[p] = e;
    return out;
  }

  loadScope(entries: Record<string, Entry>) {
    for (const [p, e] of Object.entries(entries)) this.paths.set(p, e);
  }

  scopes() {
    return [...new Set([...this.paths.keys()].map((p) => this.scopeOf(p)))];
  }

  dumpRef(code: string) {
    return this.refs.get(code);
  }

  loadRef(code: string, parts: Record<string, unknown>) {
    this.refs.set(code, parts);
  }

  touchMeta() {
    this.dirty.add("meta");
  }

  // ---- What the sync writes ----

  // A server body for a GET path, from a pull or an online GET.
  put(path: string, body: unknown, pulled: boolean, now: number) {
    this.paths.set(path, { body, at: now, pulled });
    this.dirty.add(this.scopeOf(path));
    if (!pulled) this.trim(this.scopeOf(path));
  }

  drop(path: string) {
    if (this.paths.delete(path)) this.dirty.add(this.scopeOf(path));
  }

  // Everything pulled for a scope (a reset, or a site the phone lost).
  dropScope(scope: string, pulledOnly: boolean) {
    for (const [p, e] of this.paths) {
      if (this.scopeOf(p) === scope && (!pulledOnly || e.pulled)) this.paths.delete(p);
    }
    delete this.meta.pulledAt[scope];
    this.dirty.add(scope);
    this.dirty.add("meta");
  }

  pullItem(scope: string, item: PullItem, now: number) {
    const path = itemPath(scope, item);
    if (path) this.put(path, item.data, true, now);
  }

  setReference(ref: Reference) {
    this.refs.set(ref.regime_code, ref.parts);
    this.meta.refSha[ref.regime_code] = ref.sha256;
    this.meta.siteRegime[ref.site_id] = ref.regime_code;
    this.dirty.add(`ref:${ref.regime_code}`);
    this.dirty.add("meta");
  }

  // The reference part a site's regime holds, if any.
  refPart(siteId: string, part: string): unknown {
    const code = this.meta.siteRegime[siteId];
    return code ? this.refs.get(code)?.[part] : undefined;
  }

  // Keeps the newest online answers that the pull doesn't send.
  private trim(scope: string) {
    const kept = [...this.paths].filter(([p, e]) => !e.pulled && this.scopeOf(p) === scope);
    if (kept.length <= MAX_KEPT_GETS) return;
    kept.sort((a, b) => a[1].at - b[1].at);
    for (const [p] of kept.slice(0, kept.length - MAX_KEPT_GETS)) this.paths.delete(p);
  }

  // ---- Reading ----

  isLocal(v: unknown) {
    return typeof v === "object" && v !== null && this.local.has(v);
  }

  // The records laid over what the phone holds: everything still to send,
  // and what was sent since its scope's last pull (the copy doesn't show it
  // yet).
  overlays(queue: readonly Queued[]) {
    return queue.filter((q) => {
      if (TO_SEND.includes(q.state)) return true;
      if (q.state !== "sent") return false;
      const pulled = this.meta.pulledAt[q.site ?? "org"] ?? 0;
      return (q.sentAt ?? 0) > pulled;
    });
  }

  // A GET answered from the phone: a body, NOT_FOUND (the phone holds the
  // whole scope and this isn't in it), or undefined (the phone doesn't know).
  read(path: string, queue: readonly Queued[], ctx: Ctx): unknown {
    const recs = this.overlays(queue).map(toRec).filter((r): r is Rec => r !== null);
    const view = this.view(path, recs, ctx);
    if (view !== undefined) return view;
    return this.record(path, recs, ctx);
  }

  // An online answer with the outbox's records laid over it: what a screen
  // shows while they wait to send. Lists come back as the server sent them.
  overlay(path: string, body: unknown, queue: readonly Queued[], ctx: Ctx): unknown {
    const recs = this.overlays(queue).map(toRec).filter((r): r is Rec => r !== null);
    let out: unknown = body;
    let copied = false;
    for (const r of recs) {
      for (const e of this.effects(r, ctx)) {
        if (e.path !== path && !(e.family && e.family(path))) continue;
        if (!copied) {
          out = clone(out);
          copied = true;
        }
        out = e.apply(out);
      }
    }
    return out;
  }

  // The answer for a write that waits in the outbox (the record is already
  // in the queue).
  answer(method: string, path: string, body: unknown, queue: readonly Queued[], ctx: Ctx): unknown {
    const route = pushRoute(method, path);
    const out = route ? this.buildAnswer(route.pattern, route.params, path, (body ?? {}) as Record<string, unknown>, queue, ctx) : body;
    const value = out === undefined || out === NOT_FOUND ? { ...((body ?? {}) as object) } : out;
    if (typeof value === "object" && value !== null) this.local.add(value);
    return value;
  }

  private base(path: string) {
    return clone(this.paths.get(path)?.body);
  }

  private pulled(scope: string) {
    return this.meta.pulledAt[scope] !== undefined;
  }

  // One record's path: the base with every overlay that touches it.
  private record(path: string, recs: Rec[], ctx: Ctx): unknown {
    let body = this.base(path);
    for (const r of recs) {
      for (const e of this.effects(r, ctx)) {
        if (e.path === path || (e.family && e.family(path))) body = e.apply(body);
      }
    }
    if (body !== undefined) return body;
    return this.absent(path);
  }

  // What a path the phone holds no entry for means.
  private absent(path: string): unknown {
    const scope = this.scopeOf(path);
    if (!this.pulled(scope)) return undefined;
    const [pathname, search] = path.split("?");
    const q = new URLSearchParams(search ?? "");
    const site = siteOf(path);
    const date = q.get("date");
    // A day with nobody signed in is an empty register, not a missing one.
    if (site && date && /^\/v1\/sites\/[^/]+\/sign-ins$/.test(pathname)) {
      return { site_id: site, date, sign_ins: [], sheets: [], absent: [], overlaps: [], headcount: 0 } satisfies SignInDay;
    }
    if (site && /^\/v1\/sites\/[^/]+\/locations$/.test(pathname)) return { locations: [] };
    if (site && /^\/v1\/sites\/[^/]+\/roster$/.test(pathname)) return { roster: [] };
    if (site && /^\/v1\/construction\/sites\/[^/]+\/appointments$/.test(pathname)) return { appointments: [] };
    if (path === "/v1/notifications?limit=200") return { notifications: [] };
    const single = [
      /^\/v1\/sites\/[^/]+\/(inspections|actions|incidents|deadlines|toolbox-talks)\/[^/]+$/,
      /^\/v1\/construction\/sites\/[^/]+\/(diary|site-work|safety-file)\/[^/]+$/,
      /^\/v1\/workers\/[^/]+$/,
      /^\/v1\/vault\/documents\/[^/]+$/,
    ];
    if (!search && single.some((r) => r.test(pathname))) return NOT_FOUND;
    return undefined;
  }

  // Every path of one kind the phone holds or the outbox makes.
  private candidates(pattern: RegExp, recs: Rec[], ctx: Ctx) {
    const out = new Set<string>();
    for (const p of this.paths.keys()) if (pattern.test(p)) out.add(p);
    for (const r of recs) for (const e of this.effects(r, ctx)) if (pattern.test(e.path)) out.add(e.path);
    return [...out];
  }

  private all<T>(pattern: RegExp, recs: Rec[], ctx: Ctx): T[] {
    return this.candidates(pattern, recs, ctx)
      .map((p) => this.record(p, recs, ctx))
      .filter((b): b is T => b !== undefined && b !== NOT_FOUND);
  }

  // Lists and reference data, built from the records: the phone asks for
  // them with queries the pull doesn't send (Today's "my actions", say).
  private view(path: string, recs: Rec[], ctx: Ctx): unknown {
    const [pathname, search] = path.split("?");
    const q = new URLSearchParams(search ?? "");
    const limit = Number(q.get("limit") ?? "") || undefined;
    const cap = <T>(list: T[]) => (limit ? list.slice(0, limit) : list);
    const meId = this.meta.me?.user_id;

    if (path === "/v1/me") return this.meta.me ? clone(this.meta.me) : undefined;
    if (pathname === "/v1/sites") {
      if (!this.pulled("org")) return undefined;
      return { sites: this.meta.sites.map((s) => clone(s.site)).filter((s) => (s as { status?: string }).status !== "archived") };
    }

    let m = /^\/v1\/sites\/([^/]+)\/(checklists|toolbox-topics)$/.exec(pathname);
    if (m) {
      const part = this.refPart(decode(m[1]), m[2] === "checklists" ? "checklists" : "toolbox_topics");
      return part === undefined ? undefined : clone(part);
    }
    m = /^\/v1\/construction\/sites\/([^/]+)\/site-work-facts$/.exec(pathname);
    if (m) {
      const part = this.refPart(decode(m[1]), "site_work_facts");
      return part === undefined ? undefined : clone(part);
    }
    m = /^\/v1\/regimes\/([^/]+)\/types$/.exec(pathname);
    if (m) {
      const part = this.refs.get(decode(m[1]))?.document_types;
      return part === undefined ? undefined : clone(part);
    }

    m = /^\/v1\/sites\/([^/]+)\/(inspections|actions|deadlines|toolbox-talks)$/.exec(pathname);
    if (m) {
      const site = m[1];
      // The list is the phone's only when it holds the whole site.
      if (!this.pulled(decode(site))) return undefined;
      const items = new RegExp(`^/v1/sites/${escape(site)}/${m[2]}/[^/?]+$`);
      if (m[2] === "inspections") {
        const status = q.get("status");
        const list = this.all<Inspection>(items, recs, ctx)
          .filter((i) => !status || i.status === status)
          .sort((a, b) => b.started_at.localeCompare(a.started_at))
          .map(({ items: answers, findings: _findings, ...rest }) => ({
            ...rest,
            answered_count: answers.filter((it) => it.result !== null).length,
            failed_count: answers.filter((it) => it.result === "fail").length,
          }));
        return { inspections: cap(list) };
      }
      if (m[2] === "actions") {
        const owner = q.get("owner");
        const state = q.get("state");
        const source = q.get("source");
        const eligible = q.get("owner_eligible");
        const list = this.all<Action>(items, recs, ctx)
          .filter((a) => !owner || a.owner_id === (owner === "me" ? meId : owner))
          .filter((a) => !state || a.state === state)
          .filter((a) => !source || a.source === source)
          .filter((a) => eligible === null || String(a.owner_eligible) === eligible)
          .sort((a, b) => a.due_on.localeCompare(b.due_on));
        return { actions: cap(list) };
      }
      if (m[2] === "deadlines") {
        const state = q.get("state");
        const subject = q.get("subject_type");
        const list = this.all<DeadlineDetail>(items, recs, ctx)
          .filter((d) => !state || d.state === state)
          .filter((d) => !subject || d.subject_type === subject)
          .sort((a, b) => a.due_at.localeCompare(b.due_at))
          .map(({ satisfactions: _all, ...rest }) => rest);
        return { deadlines: cap(list) };
      }
      const date = q.get("date");
      const list = this.all<Talk>(items, recs, ctx)
        .filter((t) => !date || t.talk_date === date)
        .sort((a, b) => b.started_at.localeCompare(a.started_at))
        .map(({ photos, attendance: _signed, not_signed: _not, ...rest }) => ({ ...rest, photo_count: photos.length }));
      return { talks: cap(list) };
    }

    if (pathname === "/v1/notifications" && path !== "/v1/notifications?limit=200") {
      const held = this.record("/v1/notifications?limit=200", recs, ctx);
      if (held === undefined || held === NOT_FOUND) return undefined;
      const unread = q.get("unread") === "true";
      const list = (held as { notifications: Notification[] }).notifications.filter((n) => !unread || !n.read_at);
      return { notifications: cap(list) };
    }

    if (pathname === "/v1/workers") {
      if (!this.pulled("org")) return undefined;
      const active = q.get("active");
      const words = (q.get("q") ?? "").trim().toLowerCase();
      const list = this.all<WorkerDetail>(/^\/v1\/workers\/[^/?]+$/, recs, ctx)
        .filter((w) => active === null || String(w.active) === active)
        .filter((w) => !words || [w.name, w.firm, w.clock_number].some((v) => v?.toLowerCase().includes(words)))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ competencies: _c, medicals: _m, ...rest }) => rest);
      return { workers: cap(list) };
    }
    return undefined;
  }

  // ---- What each queued record does to the copy ----

  private effects(r: Rec, ctx: Ctx): Effect[] {
    const me = this.meta.me?.user_id ?? "";
    const now = new Date(ctx.now()).toISOString();
    const b = r.body;
    const site = r.params.id;
    const sp = (rest: string) => `/v1/sites/${site}${rest}`;
    const str = (v: unknown) => (typeof v === "string" ? v : null);

    switch (r.pattern) {
      case "/v1/sites/:id/inspections/:inspectionId": {
        const path = sp(`/inspections/${r.params.inspectionId}`);
        return [{ path, apply: (base) => base ?? this.newInspection(r, me) }];
      }
      case "/v1/sites/:id/inspections/:inspectionId/items/:itemKey": {
        const path = sp(`/inspections/${r.params.inspectionId}`);
        return [
          {
            path,
            apply: (base) => {
              const i = base as Inspection | undefined;
              if (!i) return base;
              const at = str(b.client_answered_at) ?? now;
              i.items = i.items.map((it) => {
                if (it.key !== r.params.itemKey) return it;
                // The newest answer wins, as on the server.
                if (it.client_answered_at && it.client_answered_at > at) return it;
                const ids = Array.isArray(b.evidence_ids) ? (b.evidence_ids as string[]) : [];
                return {
                  ...it,
                  result: (b.result as InspectionItem["result"]) ?? null,
                  severity: (b.severity as InspectionItem["severity"]) ?? null,
                  comment: str(b.comment),
                  client_answered_at: at,
                  answered_at: at,
                  evidence: ids.map(
                    (id) =>
                      it.evidence.find((e) => e.evidence_id === id) ?? {
                        evidence_id: id,
                        client_captured_at: ctx.photoTime(id) ?? at,
                        captured_before_start: false,
                        attached_at: at,
                      },
                  ),
                };
              });
              return i;
            },
          },
        ];
      }
      case "/v1/sites/:id/inspections/:inspectionId/complete":
      case "/v1/sites/:id/inspections/:inspectionId/abandon": {
        const path = sp(`/inspections/${r.params.inspectionId}`);
        const done = r.pattern.endsWith("/complete");
        return [
          {
            path,
            apply: (base) => {
              const i = base as Inspection | undefined;
              if (!i || i.status !== "in_progress") return base;
              if (done) {
                const at = str(b.client_completed_at) ?? now;
                return { ...i, status: "completed", client_completed_at: at, completed_at: at };
              }
              return { ...i, status: "abandoned", abandoned_at: now, abandoned_by: me, abandon_reason: str(b.reason) };
            },
          },
        ];
      }
      case "/v1/sites/:id/incidents/:incidentId/versions/:version": {
        const path = sp(`/incidents/${r.params.incidentId}`);
        return [{ path, apply: (base) => this.incidentVersion(base, r, me, site) }];
      }
      case "/v1/sites/:id/deadlines/:deadlineId/satisfactions/:satisfactionId": {
        const path = sp(`/deadlines/${r.params.deadlineId}`);
        return [
          {
            path,
            apply: (base) => {
              const d = base as DeadlineDetail | undefined;
              if (!d) return base;
              const sat = {
                id: r.params.satisfactionId,
                deadline_id: d.id,
                satisfied_at: str(b.satisfied_at) ?? now,
                method: b.method as DeadlineDetail["satisfactions"][number]["method"],
                reference: str(b.reference),
                note: str(b.note),
                evidence_id: str(b.evidence_id),
                document_id: str(b.document_id),
                document_version: typeof b.document_version === "number" ? b.document_version : null,
                recorded_by: me,
                recorded_at: now,
                device_id: str(b.device_id),
                recorded_after_due: d.state === "overdue",
                retraction: null,
              };
              const others = d.satisfactions.filter((x) => x.id !== sat.id);
              return {
                ...d,
                satisfactions: [...others, sat],
                satisfaction: sat,
                state: d.state === "overdue" ? "satisfied_late" : "satisfied",
              };
            },
          },
        ];
      }
      case "/v1/sites/:id/actions/:actionId/closeouts/:closeoutId": {
        const path = sp(`/actions/${r.params.actionId}`);
        return [
          {
            path,
            apply: (base) => {
              const a = base as Action | undefined;
              if (!a || a.closeouts.some((c) => c.id === r.params.closeoutId)) return base;
              const at = str(b.client_submitted_at) ?? now;
              const ids = Array.isArray(b.evidence_ids) ? (b.evidence_ids as string[]) : [];
              const closeout: Closeout = {
                id: r.params.closeoutId,
                note: str(b.note),
                submitted_by: me,
                client_submitted_at: at,
                submitted_at: at,
                device_id: str(b.device_id),
                evidence: ids.map((id) => ({ evidence_id: id, client_captured_at: ctx.photoTime(id) ?? at, captured_before_raised: false })),
                decision: null,
                late: false,
                recorded_after_due: false,
              };
              return { ...a, closeouts: [...a.closeouts, closeout], status: "awaiting_verification", state: "awaiting_verification", pending_closeout_id: closeout.id, awaiting_since: at };
            },
          },
        ];
      }
      case "/v1/sites/:id/toolbox-talks/:talkId": {
        const path = sp(`/toolbox-talks/${r.params.talkId}`);
        return [{ path, apply: (base) => this.talk(base as Talk | undefined, r, me, now) }];
      }
      case "/v1/sites/:id/toolbox-talks/:talkId/photos/:evidenceId": {
        const path = sp(`/toolbox-talks/${r.params.talkId}`);
        return [
          {
            path,
            apply: (base) => {
              const t = base as Talk | undefined;
              if (!t || t.photos.some((p) => p.evidence_id === r.params.evidenceId)) return base;
              const kind = b.kind === "paper_register" ? "paper_register" : "photo";
              return { ...t, photos: [...t.photos, { evidence_id: r.params.evidenceId, kind, added_by: me, added_at: now }] };
            },
          },
        ];
      }
      case "/v1/sites/:id/toolbox-talks/:talkId/attendance/:attendanceId": {
        const path = sp(`/toolbox-talks/${r.params.talkId}`);
        return [
          {
            path,
            apply: (base) => {
              const t = base as Talk | undefined;
              if (!t || t.attendance.some((a) => a.id === r.params.attendanceId)) return base;
              const at = str(b.client_signed_at) ?? now;
              const signed: Attendance = {
                id: r.params.attendanceId,
                talk_id: t.id,
                name: str(b.name) ?? "",
                firm: str(b.firm),
                clock_number: str(b.clock_number),
                method: b.method === "paper" ? "paper" : "tap",
                recorded_by: me,
                client_signed_at: at,
                signed_at: at,
                device_id: str(b.device_id),
                retraction: null,
                worker_id: null,
              };
              return {
                ...t,
                attendance: [...t.attendance, signed],
                signed_count: t.signed_count + 1,
                not_signed: t.not_signed.filter((p) => !samePerson(p, signed)),
              };
            },
          },
        ];
      }
      case "/v1/sites/:id/toolbox-talks/:talkId/attendance/:attendanceId/retract": {
        const path = sp(`/toolbox-talks/${r.params.talkId}`);
        return [
          {
            path,
            apply: (base) => {
              const t = base as Talk | undefined;
              const a = t?.attendance.find((x) => x.id === r.params.attendanceId);
              if (!t || !a || a.retraction) return base;
              const retraction = { reason: str(b.reason) ?? "", retracted_by: me, client_retracted_at: str(b.client_retracted_at) ?? now, retracted_at: now };
              return {
                ...t,
                attendance: t.attendance.map((x) => (x.id === a.id ? { ...x, retraction } : x)),
                signed_count: Math.max(0, t.signed_count - 1),
              };
            },
          },
        ];
      }
      case "/v1/sites/:id/sign-ins/:signInId": {
        const at = str(b.client_signed_in_at) ?? now;
        const date = sastDay(at);
        const path = sp(`/sign-ins?date=${date}`);
        const workerId = str(b.worker_id) ?? "";
        const fresh = (b.new_worker ?? null) as { name?: string; firm?: string | null; clock_number?: string | null; trade?: string | null } | null;
        const out: Effect[] = [
          {
            path,
            apply: (base) => {
              const day = (base as SignInDay | undefined) ?? { site_id: site, date, sign_ins: [], sheets: [], absent: [], overlaps: [], headcount: 0 };
              if (day.sign_ins.some((s) => s.id === r.params.signInId)) return day;
              const known = this.base(`/v1/workers/${workerId}`) as WorkerDetail | undefined;
              const expected = day.absent.find((a) => a.worker_id === workerId);
              const who = fresh ?? known ?? expected ?? { name: "Someone", firm: null, clock_number: null };
              const ends = new Date(new Date(at).getTime() + 16 * 60 * 60 * 1000).toISOString();
              const signIn: SignIn = {
                id: r.params.signInId,
                site_id: site,
                worker_id: workerId,
                name: who.name ?? "",
                firm: who.firm ?? null,
                clock_number: who.clock_number ?? null,
                method: b.method === "paper" ? "paper" : "tap",
                matched_existing: false,
                recorded_by: me,
                client_signed_in_at: at,
                received_at: at,
                sign_in_date: date,
                time_zone: TZ,
                received_after_close: false,
                device_id: str(b.device_id),
                sign_out: null,
                retraction: null,
                ends_at: ends,
                lapsed: false,
                warnings: [],
              };
              return {
                ...day,
                sign_ins: [...day.sign_ins, signIn],
                absent: day.absent.filter((a) => a.worker_id !== workerId),
                headcount: day.headcount + 1,
              };
            },
          },
        ];
        // Someone new is added to the register by their sign-in.
        if (fresh?.name) {
          out.push({
            path: `/v1/workers/${workerId}`,
            apply: (base) =>
              base ??
              ({
                id: workerId,
                name: fresh.name ?? "",
                firm: fresh.firm ?? null,
                clock_number: fresh.clock_number ?? null,
                trade: fresh.trade ?? null,
                active: true,
                created_by: me,
                created_at: at,
                updated_by: null,
                updated_at: null,
                competencies: [],
                medicals: [],
              } satisfies WorkerDetail),
          });
        }
        return out;
      }
      case "/v1/sites/:id/sign-ins/:signInId/sign-out":
      case "/v1/sites/:id/sign-ins/:signInId/retract": {
        const out = r.pattern.endsWith("/sign-out");
        const prefix = sp("/sign-ins?date=");
        return [
          {
            path: "",
            family: (p) => p.startsWith(prefix),
            apply: (base) => {
              const day = base as SignInDay | undefined;
              if (!day?.sign_ins.some((s) => s.id === r.params.signInId)) return base;
              return {
                ...day,
                sign_ins: day.sign_ins.map((s) => {
                  if (s.id !== r.params.signInId) return s;
                  if (out) {
                    const at = str(b.client_signed_out_at) ?? now;
                    return s.sign_out ? s : { ...s, sign_out: { method: b.method === "paper" ? "paper" : "tap", signed_out_by: me, client_signed_out_at: at, received_at: at } };
                  }
                  return s.retraction ? s : { ...s, retraction: { retracted_by: me, retracted_at: now, reason: str(b.reason) ?? "" } };
                }),
              };
            },
          },
        ];
      }
      case "/v1/sites/:id/sign-in-sheets/:date/:evidenceId": {
        const path = sp(`/sign-ins?date=${r.params.date}`);
        return [
          {
            path,
            apply: (base) => {
              const day = (base as SignInDay | undefined) ?? { site_id: site, date: r.params.date, sign_ins: [], sheets: [], absent: [], overlaps: [], headcount: 0 };
              if (day.sheets.some((s) => s.evidence_id === r.params.evidenceId)) return day;
              const sheet: Sheet = { site_id: site, sheet_date: r.params.date, evidence_id: r.params.evidenceId, added_by: me, added_at: now };
              return { ...day, sheets: [...day.sheets, sheet] };
            },
          },
        ];
      }
      case "/v1/construction/sites/:id/diary/:date/revisions/:revisionId": {
        const path = `/v1/construction/sites/${site}/diary/${r.params.date}`;
        return [{ path, apply: (base) => this.diaryRevision(base as Diary | undefined, r, me, site, now) }];
      }
      case "/v1/construction/sites/:id/diary/:date/addenda/:addendumId": {
        const path = `/v1/construction/sites/${site}/diary/${r.params.date}`;
        return [
          {
            path,
            apply: (base) => {
              const d = base as Diary | undefined;
              if (!d || d.addenda.some((a) => a.id === r.params.addendumId)) return base;
              const addendum = {
                id: r.params.addendumId,
                site_id: site,
                diary_date: r.params.date,
                reason: str(b.reason) ?? "",
                note: str(b.note),
                sections: (b.sections ?? {}) as Diary["addenda"][number]["sections"],
                evidence_ids: Array.isArray(b.evidence_ids) ? (b.evidence_ids as string[]) : [],
                added_by: me,
                client_added_at: str(b.client_added_at) ?? now,
                server_received_at: now,
                device_id: str(b.device_id),
              };
              return { ...d, addenda: [...d.addenda, addendum], addendum_count: d.addendum_count + 1 };
            },
          },
        ];
      }
      case "/v1/notifications/:notificationId/read": {
        return [
          {
            path: "",
            family: (p) => p.startsWith("/v1/notifications"),
            apply: (base) => {
              const list = base as { notifications?: Notification[] } | undefined;
              if (!list?.notifications) return base;
              return {
                ...list,
                notifications: list.notifications.map((n) => (n.id === r.params.notificationId && !n.read_at ? { ...n, read_at: now } : n)),
              };
            },
          },
        ];
      }
      default:
        return [];
    }
  }

  private newInspection(r: Rec, me: string): Inspection {
    const b = r.body;
    const site = r.params.id;
    const catalog = (this.base(`/v1/sites/${site}/checklists`) ?? this.refPart(site, "checklists")) as ChecklistCatalog | undefined;
    const list = catalog?.checklists ?? [];
    const template = list.find((t) => t.key === b.template_key && t.version === b.template_version) ?? list.find((t) => t.key === b.template_key);
    const at = typeof b.client_started_at === "string" ? b.client_started_at : new Date().toISOString();
    return {
      id: r.params.inspectionId,
      site_id: site,
      status: "in_progress",
      template_key: String(b.template_key ?? ""),
      template_version: Number(b.template_version ?? 0),
      template_sha256: String(b.template_sha256 ?? ""),
      template_title: template?.title ?? String(b.template_key ?? "Inspection"),
      template_source_ref: template?.source_ref ?? "",
      item_count: template?.items.length ?? 0,
      started_by: me,
      client_started_at: at,
      started_at: at,
      device_id: typeof b.device_id === "string" ? b.device_id : null,
      corrects_id: typeof b.corrects_id === "string" ? b.corrects_id : null,
      client_completed_at: null,
      completed_at: null,
      abandoned_at: null,
      abandoned_by: null,
      abandon_reason: null,
      items: (template?.items ?? []).map((it, i) => ({
        key: it.key,
        position: i + 1,
        prompt: it.prompt,
        source_ref: it.source_ref,
        response_type: it.response_type,
        result: null,
        severity: null,
        comment: null,
        client_answered_at: null,
        answered_at: null,
        evidence: [],
      })),
      findings: [],
    };
  }

  private incidentVersion(base: unknown, r: Rec, me: string, site: string): unknown {
    const b = r.body;
    const version = Number(r.params.version);
    const prev = base as { latest_version?: number } | undefined;
    if (prev?.latest_version && prev.latest_version >= version) return base;
    const types = (this.refPart(site, "incident_types") ?? []) as { key: string; label: string; reportable: boolean }[];
    const codes = Array.isArray(b.taxonomy_codes) ? (b.taxonomy_codes as string[]) : [];
    const chosen = codes.map((k) => types.find((t) => t.key === k) ?? { key: k, label: k, reportable: false });
    const at = typeof b.client_submitted_at === "string" ? b.client_submitted_at : new Date().toISOString();
    const people = Array.isArray(b.people) ? (b.people as Record<string, unknown>[]) : [];
    return {
      ...(prev ?? {}),
      id: r.params.incidentId,
      site_id: site,
      reported_by: me,
      created_at: (prev as { created_at?: string } | undefined)?.created_at ?? at,
      latest_version: version,
      reportable: chosen.some((t) => t.reportable),
      version: {
        version,
        types: chosen.map(({ key, label, reportable }) => ({ key, label, reportable })),
        occurred_at: b.occurred_at,
        employer_aware_at: b.employer_aware_at ?? null,
        location: b.location ?? null,
        description: b.description ?? null,
        people: people.map((p, i) => ({ position: i + 1, ...p })),
        evidence: [],
        submitted_by: me,
        client_submitted_at: at,
        submitted_at: at,
        device_id: b.device_id ?? null,
        amend_reason: b.amend_reason ?? null,
      },
      changes: { added: [], superseded: [], withdrawn: [] },
      // Worked out by the server when the report arrives.
      deadlines: (prev as { deadlines?: unknown[] } | undefined)?.deadlines ?? [],
      witness_statements: (prev as { witness_statements?: unknown[] } | undefined)?.witness_statements ?? [],
    };
  }

  private talk(t: Talk | undefined, r: Rec, me: string, now: string): Talk {
    const b = r.body;
    const str = (v: unknown) => (typeof v === "string" ? v : null);
    if (t) {
      // Once people have signed, only the end time can be set, once.
      if (t.attendance.some((a) => !a.retraction)) return t.ended_at ? t : { ...t, ended_at: str(b.ended_at), updated_at: now };
      return {
        ...t,
        topic_key: str(b.topic_key),
        topic: str(b.topic) ?? t.topic,
        presenter_name: str(b.presenter_name) ?? t.presenter_name,
        notes: str(b.notes),
        started_at: str(b.started_at) ?? t.started_at,
        ended_at: str(b.ended_at),
        updated_at: now,
      };
    }
    const site = r.params.id;
    const started = str(b.started_at) ?? now;
    const date = sastDay(started);
    const topics = (this.base(`/v1/sites/${site}/toolbox-topics`) ?? this.refPart(site, "toolbox_topics")) as ToolboxTopicList | undefined;
    const key = str(b.topic_key);
    // Everyone signed in on site that day and still there may sign.
    const day = this.base(`/v1/sites/${site}/sign-ins?date=${date}`) as SignInDay | undefined;
    return {
      id: r.params.talkId,
      site_id: site,
      topic_key: key,
      topic: str(b.topic) ?? topics?.topics.find((x) => x.key === key)?.title ?? "Toolbox talk",
      presenter_name: str(b.presenter_name) ?? "",
      notes: str(b.notes),
      started_at: started,
      ended_at: str(b.ended_at),
      talk_date: date,
      time_zone: TZ,
      recorded_by: me,
      device_id: str(b.device_id),
      created_at: now,
      updated_at: null,
      signed_count: 0,
      photos: [],
      attendance: [],
      not_signed: (day?.sign_ins ?? [])
        .filter((s) => !s.retraction && !s.sign_out && !s.lapsed)
        .map((s) => ({ worker_id: s.worker_id, name: s.name, firm: s.firm, clock_number: s.clock_number, sign_in_id: s.id })),
    };
  }

  private diaryRevision(d: Diary | undefined, r: Rec, me: string, site: string, now: string): Diary {
    const b = r.body;
    if (d && (d.current.id === r.params.revisionId)) return d;
    const at = typeof b.client_saved_at === "string" ? b.client_saved_at : now;
    const revision: Revision = {
      id: r.params.revisionId,
      site_id: site,
      diary_date: r.params.date,
      seq: (d?.revision_count ?? 0) + 1,
      base_revision_id: typeof b.base_revision_id === "string" ? b.base_revision_id : null,
      weather: b.weather as Revision["weather"],
      headcount: Number(b.headcount ?? 0),
      headcount_suggested: d?.headcount_suggested_now ?? Number(b.headcount ?? 0),
      work_done: String(b.work_done ?? ""),
      sections: (b.sections ?? {}) as Revision["sections"],
      evidence_ids: Array.isArray(b.evidence_ids) ? (b.evidence_ids as string[]) : [],
      saved_by: me,
      client_saved_at: at,
      server_received_at: at,
      saved_after_close: false,
      received_after_close: false,
      late_reason: typeof b.late_reason === "string" ? b.late_reason : null,
      device_id: typeof b.device_id === "string" ? b.device_id : null,
    };
    if (d) {
      // The newest save is current; every revision is kept on the server.
      const newer = revision.client_saved_at >= d.current.client_saved_at;
      return { ...d, current: newer ? revision : d.current, revision_count: d.revision_count + 1 };
    }
    const midnight = new Date(`${r.params.date}T00:00:00+02:00`);
    const next = new Date(midnight.getTime() + 24 * 60 * 60 * 1000).toISOString();
    return {
      site_id: site,
      diary_date: r.params.date,
      time_zone: TZ,
      opens_at: midnight.toISOString(),
      closes_at: next,
      grace_ends_at: next,
      closed: false,
      late: false,
      created_by: me,
      created_at: at,
      revision_count: 1,
      conflict_revision_ids: [],
      addendum_count: 0,
      current: revision,
      headcount_suggested_now: revision.headcount,
      addenda: [],
      toolbox_talk_ids: [],
      incident_ids: [],
    };
  }

  // What the endpoint would have answered, as far as the phone can tell.
  private buildAnswer(pattern: string, params: Record<string, string>, path: string, body: Record<string, unknown>, queue: readonly Queued[], ctx: Ctx): unknown {
    const site = params.id;
    const sp = (rest: string) => `/v1/sites/${site}${rest}`;
    const read = (p: string) => {
      const v = this.read(p, queue, ctx);
      return v === NOT_FOUND ? undefined : v;
    };
    switch (pattern) {
      case "/v1/sites/:id/evidence/:evidenceId":
        return {
          id: params.evidenceId,
          site_id: site,
          status: "pending",
          rejected_reason: null,
          ...body,
          lat: body.lat ?? null,
          lng: body.lng ?? null,
          device_id: body.device_id ?? null,
          uploaded_by: this.meta.me?.user_id ?? "",
          created_at: new Date(ctx.now()).toISOString(),
          chain: null,
        };
      case "/v1/sites/:id/inspections/:inspectionId":
      case "/v1/sites/:id/inspections/:inspectionId/complete":
      case "/v1/sites/:id/inspections/:inspectionId/abandon":
        return read(sp(`/inspections/${params.inspectionId}`));
      case "/v1/sites/:id/inspections/:inspectionId/items/:itemKey": {
        const i = read(sp(`/inspections/${params.inspectionId}`)) as Inspection | undefined;
        return i?.items.find((it) => it.key === params.itemKey);
      }
      case "/v1/sites/:id/incidents/:incidentId/versions/:version":
        return read(sp(`/incidents/${params.incidentId}`));
      case "/v1/sites/:id/deadlines/:deadlineId/satisfactions/:satisfactionId":
        return read(sp(`/deadlines/${params.deadlineId}`));
      case "/v1/sites/:id/actions/:actionId/closeouts/:closeoutId":
        return read(sp(`/actions/${params.actionId}`));
      case "/v1/sites/:id/toolbox-talks/:talkId":
      case "/v1/sites/:id/toolbox-talks/:talkId/photos/:evidenceId":
        return read(sp(`/toolbox-talks/${params.talkId}`));
      case "/v1/sites/:id/toolbox-talks/:talkId/attendance/:attendanceId":
      case "/v1/sites/:id/toolbox-talks/:talkId/attendance/:attendanceId/retract": {
        const t = read(sp(`/toolbox-talks/${params.talkId}`)) as Talk | undefined;
        return t?.attendance.find((a) => a.id === params.attendanceId);
      }
      case "/v1/sites/:id/sign-ins/:signInId": {
        const at = typeof body.client_signed_in_at === "string" ? body.client_signed_in_at : new Date(ctx.now()).toISOString();
        const day = read(sp(`/sign-ins?date=${sastDay(at)}`)) as SignInDay | undefined;
        return day?.sign_ins.find((s) => s.id === params.signInId);
      }
      case "/v1/sites/:id/sign-ins/:signInId/sign-out":
      case "/v1/sites/:id/sign-ins/:signInId/retract": {
        const prefix = sp("/sign-ins?date=");
        for (const p of this.paths.keys()) {
          if (!p.startsWith(prefix)) continue;
          const found = (read(p) as SignInDay | undefined)?.sign_ins.find((s) => s.id === params.signInId);
          if (found) return found;
        }
        return undefined;
      }
      case "/v1/sites/:id/sign-in-sheets/:date/:evidenceId": {
        const day = read(sp(`/sign-ins?date=${params.date}`)) as SignInDay | undefined;
        return day?.sheets.find((s) => s.evidence_id === params.evidenceId);
      }
      case "/v1/construction/sites/:id/diary/:date/revisions/:revisionId":
        return read(`/v1/construction/sites/${site}/diary/${params.date}`);
      case "/v1/construction/sites/:id/diary/:date/addenda/:addendumId": {
        const d = read(`/v1/construction/sites/${site}/diary/${params.date}`) as Diary | undefined;
        return d?.addenda.find((a) => a.id === params.addendumId);
      }
      case "/v1/notifications/:notificationId/read": {
        const list = read("/v1/notifications?limit=200") as { notifications: Notification[] } | undefined;
        return list?.notifications.find((n) => n.id === params.notificationId);
      }
      default:
        void path;
        return undefined;
    }
  }
}

type Effect = { path: string; family?: (path: string) => boolean; apply: (base: unknown) => unknown };

function toRec(q: Queued): Rec | null {
  const route = pushRoute(q.method, q.path);
  if (!route) return null;
  return { id: q.id, method: q.method, path: q.path, body: (q.body ?? {}) as Record<string, unknown>, params: route.params, pattern: route.pattern };
}

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Names, firms and clock numbers compared as the API does: case and spacing
// don't count.
const norm = (s: string | null) => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const samePerson = (a: { name: string; firm: string | null; clock_number: string | null }, b: { name: string; firm: string | null; clock_number: string | null }) =>
  norm(a.name) === norm(b.name) && norm(a.firm) === norm(b.firm) && norm(a.clock_number) === norm(b.clock_number);

// The GET path a pulled item answers (sync.md, "What a pull holds").
export function itemPath(scope: string, item: PullItem): string | null {
  const s = `/v1/sites/${scope}`;
  const c = `/v1/construction/sites/${scope}`;
  const id = item.id;
  switch (item.kind) {
    case "location_list":
      return `${s}/locations`;
    case "inspection":
      return `${s}/inspections/${id}`;
    case "finding_list":
      return `${s}/findings?inspection_id=${id}&limit=200`;
    case "action":
      return `${s}/actions/${id}`;
    case "incident":
      return `${s}/incidents/${id}`;
    case "deadline":
      return `${s}/deadlines/${id}`;
    case "toolbox_talk":
      return `${s}/toolbox-talks/${id}`;
    case "sign_in_day":
      return `${s}/sign-ins?date=${id}`;
    case "roster":
      return `${s}/roster?all=true`;
    case "diary_day":
      return `${c}/diary/${id}`;
    case "site_work":
      return `${c}/site-work/${id}`;
    case "appointment_list":
      return `${c}/appointments`;
    case "safety_file_document":
      return `${c}/safety-file/${id}`;
    case "worker":
      return `/v1/workers/${id}`;
    case "vault_document":
      return `/v1/vault/documents/${id}`;
    case "notification_list":
      return "/v1/notifications?limit=200";
    default:
      return null;
  }
}

// For tests: does a path match a push pattern?
export const _matches = matchPattern;
