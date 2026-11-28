// Tests for local.ts: the phone's copy and the answers built offline. Run with `npm test` (Node 22.18 or later: it runs
// TypeScript by stripping the types).

import { strict as assert } from "node:assert";
import { LocalCopy, NOT_FOUND } from "../src/lib/local.ts";
import type { Queued } from "../src/lib/outbox.ts";

const S = "11111111-1111-4111-8111-111111111111";
const ME = "99999999-9999-4999-8999-999999999999";
let clock = Date.parse("2026-11-28T08:00:00Z");
const ctx = { now: () => clock, photoTime: (id: string) => (id === "photo-1" ? "2026-11-28T07:59:00Z" : undefined) };

const copy = new LocalCopy();
copy.meta.me = { user_id: ME, org_id: "o", session_id: "s", role: "supervisor", full_name: "Thandi", org_name: "Acme", capabilities: [] };
copy.meta.sites = [{ site: { id: S, name: "Site A", status: "active" }, regime_code: "za", reference_sha256: "h" }];
copy.meta.pulledAt.org = clock;
copy.meta.pulledAt[S] = clock;
copy.setReference({
  site_id: S,
  regime_code: "za",
  sha256: "h",
  parts: {
    checklists: {
      regime: { code: "za", name: "CR 2014", version: "1" },
      severities: [],
      checklists: [{ key: "scaffold", version: 2, sha256: "t", title: "Scaffold check", cadence: "daily", source_ref: "reg 16", items: [
        { key: "base", prompt: "Base plates", response_type: "pass_fail_na", source_ref: "16(1)" },
        { key: "rails", prompt: "Guard rails", response_type: "pass_fail_na", source_ref: "16(2)" },
      ] }],
    },
    toolbox_topics: { topics: [{ key: "heat", title: "Working in heat", source_ref: "" }] },
    incident_types: [{ key: "near_miss", label: "Near miss", reportable: false, deadline_rules: [] }, { key: "fatality", label: "Death", reportable: true, deadline_rules: ["r1"] }],
  },
});

// A sign-in day pulled from the server: two people on site.
copy.pullItem(S, { kind: "sign_in_day", id: "2026-11-28", data: {
  site_id: S, date: "2026-11-28", headcount: 2, sheets: [], overlaps: [],
  absent: [{ id: "r1", worker_id: "w-absent", name: "Sipho", firm: null, clock_number: null, active: true, added_via: "manual", added_by: ME, added_at: "x", removed_by: null, removed_at: null, remove_reason: null, last_sign_in_on: null, expected: true }],
  sign_ins: [
    { id: "si-1", site_id: S, worker_id: "w1", name: "Ann", firm: "Acme", clock_number: "7", method: "tap", matched_existing: false, recorded_by: ME, client_signed_in_at: "2026-11-28T06:00:00Z", received_at: "x", sign_in_date: "2026-11-28", time_zone: "Africa/Johannesburg", received_after_close: false, device_id: null, sign_out: null, retraction: null, ends_at: "x", lapsed: false, warnings: [] },
    { id: "si-2", site_id: S, worker_id: "w2", name: "Ben", firm: null, clock_number: null, method: "tap", matched_existing: false, recorded_by: ME, client_signed_in_at: "2026-11-28T06:05:00Z", received_at: "x", sign_in_date: "2026-11-28", time_zone: "Africa/Johannesburg", received_after_close: false, device_id: null, sign_out: null, retraction: null, ends_at: "x", lapsed: false, warnings: [] },
  ],
} }, clock);
copy.pullItem("org", { kind: "worker", id: "w-absent", data: { id: "w-absent", name: "Sipho", firm: null, clock_number: null, trade: null, active: true, created_by: ME, created_at: "x", updated_by: null, updated_at: null, competencies: [], medicals: [] } }, clock);
copy.pullItem("org", { kind: "notification_list", id: ME, data: { notifications: [
  { id: "n1", kind: "k", subject_type: "deadline", subject_id: "d", threshold: "t", site_id: S, title: "One", due_on: null, due_at: null, created_at: "x", read_at: null, subject_state: "open" },
  { id: "n2", kind: "k", subject_type: "deadline", subject_id: "d", threshold: "t", site_id: S, title: "Two", due_on: null, due_at: null, created_at: "x", read_at: "2026-11-27T00:00:00Z", subject_state: "open" },
] } }, clock);

const queue: Queued[] = [];
let n = 0;
function queueIt(method: "PUT" | "POST", path: string, body: unknown) {
  queue.push({ id: `q${++n}`, method, path, body, site: path.includes(S) ? S : null, label: "", queuedAt: "x", state: "waiting", tries: 0 });
  return copy.answer(method, path, body, queue, ctx);
}

// ---- Inspection offline ----
const insp = queueIt("PUT", `/v1/sites/${S}/inspections/i1`, { template_key: "scaffold", template_version: 2, template_sha256: "t", client_started_at: "2026-11-28T07:58:00Z", device_id: "dev" }) as any;
assert.equal(insp.status, "in_progress");
assert.equal(insp.items.length, 2);
assert.equal(insp.template_title, "Scaffold check");
assert.equal(insp.started_by, ME);
assert.ok(copy.isLocal(insp));
const item = queueIt("PUT", `/v1/sites/${S}/inspections/i1/items/base`, { result: "fail", severity: "high", comment: "loose", evidence_ids: ["photo-1"], client_answered_at: "2026-11-28T08:01:00Z" }) as any;
assert.equal(item.key, "base");
assert.equal(item.result, "fail");
assert.equal(item.evidence[0].client_captured_at, "2026-11-28T07:59:00Z");
// An older answer doesn't replace a newer one.
queueIt("PUT", `/v1/sites/${S}/inspections/i1/items/base`, { result: "pass", evidence_ids: [], client_answered_at: "2026-11-28T08:00:30Z" });
let read = copy.read(`/v1/sites/${S}/inspections/i1`, queue, ctx) as any;
assert.equal(read.items[0].result, "fail");
let list = copy.read(`/v1/sites/${S}/inspections?limit=100`, queue, ctx) as any;
assert.equal(list.inspections.length, 1);
assert.equal(list.inspections[0].answered_count, 1);
assert.equal(list.inspections[0].failed_count, 1);
assert.equal(list.inspections[0].items, undefined);
const done = queueIt("POST", `/v1/sites/${S}/inspections/i1/complete`, { client_completed_at: "2026-11-28T08:05:00Z" }) as any;
assert.equal(done.status, "completed");

// ---- Toolbox talk offline: the people on site may sign ----
const talk = queueIt("PUT", `/v1/sites/${S}/toolbox-talks/t1`, { topic_key: "heat", topic: null, presenter_name: "Thandi", started_at: "2026-11-28T07:30:00Z" }) as any;
assert.equal(talk.topic, "Working in heat");
assert.equal(talk.talk_date, "2026-11-28");
assert.deepEqual(talk.not_signed.map((p: any) => p.name), ["Ann", "Ben"]);
const att = queueIt("PUT", `/v1/sites/${S}/toolbox-talks/t1/attendance/a1`, { name: "ann ", firm: "ACME", clock_number: "7", method: "tap", client_signed_at: "2026-11-28T07:35:00Z" }) as any;
assert.equal(att.name, "ann ");
read = copy.read(`/v1/sites/${S}/toolbox-talks/t1`, queue, ctx);
assert.equal(read.signed_count, 1);
assert.deepEqual(read.not_signed.map((p: any) => p.name), ["Ben"]);
let talks = copy.read(`/v1/sites/${S}/toolbox-talks?date=2026-11-28`, queue, ctx) as any;
assert.equal(talks.talks.length, 1);
assert.equal(talks.talks[0].photo_count, 0);
assert.equal(talks.talks[0].attendance, undefined);
queueIt("POST", `/v1/sites/${S}/toolbox-talks/t1/attendance/a1/retract`, { reason: "wrong person", client_retracted_at: "2026-11-28T07:40:00Z" });
read = copy.read(`/v1/sites/${S}/toolbox-talks/t1`, queue, ctx);
assert.equal(read.signed_count, 0);
assert.equal(read.attendance[0].retraction.reason, "wrong person");
queueIt("PUT", `/v1/sites/${S}/toolbox-talks/t1/photos/photo-2`, { kind: "paper_register" });
read = copy.read(`/v1/sites/${S}/toolbox-talks/t1`, queue, ctx);
assert.equal(read.photos[0].kind, "paper_register");

// ---- Sign-ins offline: someone new, and the expected worker ----
const si = queueIt("PUT", `/v1/sites/${S}/sign-ins/si-3`, { worker_id: "w-new", new_worker: { name: "Gërhard", firm: "Bouwerk Mé" }, method: "tap", client_signed_in_at: "2026-11-28T08:10:00Z" }) as any;
assert.equal(si.name, "Gërhard");
queueIt("PUT", `/v1/sites/${S}/sign-ins/si-4`, { worker_id: "w-absent", method: "paper", client_signed_in_at: "2026-11-28T08:11:00Z" });
let day = copy.read(`/v1/sites/${S}/sign-ins?date=2026-11-28`, queue, ctx) as any;
assert.equal(day.headcount, 4);
assert.equal(day.absent.length, 0);
assert.equal(day.sign_ins.find((x: any) => x.id === "si-4").name, "Sipho");
assert.equal(day.sign_ins.find((x: any) => x.id === "si-4").method, "paper");
const workers = copy.read(`/v1/workers?active=true&limit=50&q=gër`, queue, ctx) as any;
assert.deepEqual(workers.workers.map((w: any) => w.name), ["Gërhard"]);
const out = queueIt("POST", `/v1/sites/${S}/sign-ins/si-1/sign-out`, { method: "tap", client_signed_out_at: "2026-11-28T08:20:00Z" }) as any;
assert.equal(out.sign_out.client_signed_out_at, "2026-11-28T08:20:00Z");
const sheet = queueIt("PUT", `/v1/sites/${S}/sign-in-sheets/2026-11-28/photo-3`, null) as any;
assert.equal(sheet.evidence_id, "photo-3");
day = copy.read(`/v1/sites/${S}/sign-ins?date=2026-11-28`, queue, ctx) as any;
assert.equal(day.sheets.length, 1);

// ---- Diary offline, on a day with none yet ----
assert.equal(copy.read(`/v1/construction/sites/${S}/diary/2026-11-28`, queue, ctx), NOT_FOUND);
const diary = queueIt("PUT", `/v1/construction/sites/${S}/diary/2026-11-28/revisions/r1`, { weather: { conditions: ["fine"], note: null }, headcount: 4, work_done: "Slab", client_saved_at: "2026-11-28T15:00:00Z" }) as any;
assert.equal(diary.current.id, "r1");
assert.equal(diary.revision_count, 1);

// ---- Notifications: reading one, then the unread list ----
assert.equal((copy.read("/v1/notifications?unread=true&limit=200", queue, ctx) as any).notifications.length, 1);
queueIt("POST", "/v1/notifications/n1/read", undefined);
assert.equal((copy.read("/v1/notifications?unread=true&limit=200", queue, ctx) as any).notifications.length, 0);
assert.equal((copy.read("/v1/notifications?limit=50", queue, ctx) as any).notifications.length, 2);

// ---- An incident offline: types from the reference, no deadlines yet ----
const inc = queueIt("PUT", `/v1/sites/${S}/incidents/x1/versions/1`, { taxonomy_codes: ["fatality"], occurred_at: "2026-11-28T08:00:00Z", people: [{ name: "Ann", employee_of_org: true, injured: true }], evidence_ids: [], client_submitted_at: "2026-11-28T08:30:00Z" }) as any;
assert.equal(inc.reportable, true);
assert.deepEqual(inc.deadlines, []);
assert.equal(inc.version.types[0].label, "Death");

// ---- What a missing record means ----
assert.equal(copy.read(`/v1/sites/${S}/inspections/nope`, queue, ctx), NOT_FOUND);
assert.deepEqual((copy.read(`/v1/sites/${S}/sign-ins?date=2026-11-01`, queue, ctx) as any).sign_ins, []);
assert.equal(copy.read(`/v1/sites/other/inspections/nope`, queue, ctx), undefined);
assert.equal((copy.read(`/v1/sites/${S}/checklists`, queue, ctx) as any).checklists[0].key, "scaffold");
assert.equal((copy.read("/v1/me", queue, ctx) as any).user_id, ME);
assert.equal((copy.read("/v1/sites", queue, ctx) as any).sites[0].id, S);

// ---- Sent records stop being laid over once their scope is pulled again ----
for (const q of queue) Object.assign(q, { state: "sent", sentAt: clock + 1 });
assert.equal((copy.read(`/v1/sites/${S}/inspections/i1`, queue, ctx) as any).status, "completed");
copy.meta.pulledAt[S] = clock + 2;
assert.equal(copy.read(`/v1/sites/${S}/inspections/i1`, queue, ctx), NOT_FOUND);
// A conflict isn't shown as if it were saved.
queue.push({ id: "c", method: "PUT", path: `/v1/sites/${S}/toolbox-talks/t9`, body: { presenter_name: "x", started_at: "2026-11-28T07:00:00Z" }, site: S, label: "", queuedAt: "x", state: "conflict", tries: 1 });
assert.equal(copy.read(`/v1/sites/${S}/toolbox-talks/t9`, queue, ctx), NOT_FOUND);
console.log("local: ok");
