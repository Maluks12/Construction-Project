// The sync (docs/api/sync.md and sync-handover.md): sends the outbox, uploads
// the photos it holds, and pulls what changed into the phone's copy.
//
//   1. Push the outbox in batches of up to 100 records (and under 1 MiB),
//      oldest first; each record's own answer says what happens to it.
//   2. Upload each queued photo to its signed link and complete it, then
//      push again the records that waited for a photo.
//   3. Pull the organisation, then each site, from their cursors, paging
//      while `has_more`; fetch a site's reference data when its hash changes.
//
// No React Native imports, so the tests run it in Node with a fake API.

import { ApiError } from "./api-error";
import type { LocalCopy } from "./local";
import type { Outbox, Queued, QueuedPhoto } from "./outbox";
import { TO_SEND } from "./outbox";
import { batchable } from "./routes";
import type { Evidence, OrgPull, PushResponse, Reference, SyncPull, Upload } from "./types";

// The batch's limit is 1 MiB, all in; stay well under it.
const MAX_BATCH_CHARS = 900_000;
const MAX_RECORDS = 100;
// A record that keeps meeting a missing parent stops being retried by itself.
const MAX_LATER_TRIES = 5;
const DEFAULT_RETRY_S = 30;
const KEEP_SENT_MS = 7 * 24 * 60 * 60 * 1000;
export const CLOCK_LIMIT_MS = 5 * 60 * 1000;

export type Call = <T>(path: string, init?: { method?: "GET" | "PUT" | "POST"; body?: unknown }) => Promise<T>;

export type SyncDeps = {
  outbox: Outbox;
  copy: LocalCopy;
  // The API without the offline layer. Throws ApiError; status 0 when the
  // server can't be reached.
  call: Call;
  // PUTs a photo's bytes to its signed link: the storage's status. Throws
  // ApiError(0) when storage can't be reached.
  upload: (upload: Upload, bytes: Uint8Array) => Promise<number>;
  photos: { read(file: string): Promise<Uint8Array | undefined>; remove(file: string): Promise<void> };
  now: () => number;
  // Writes the copy's changed parts.
  save: () => Promise<void>;
  // A record's push answered 401: the session is over.
  signedOut: () => void;
  changed: () => void;
};

export type SyncStatus = {
  running: boolean;
  // false: the last try couldn't reach the server; null: not tried yet.
  online: boolean | null;
  lastError: string | null;
  // false: this role doesn't sync (403).
  available: boolean;
};

const statusOf = (e: unknown) => (e instanceof ApiError ? e.status : -1);

export class Sync {
  status: SyncStatus = { running: false, online: null, lastError: null, available: true };
  private d: SyncDeps;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(deps: SyncDeps) {
    this.d = deps;
  }

  // One sync at a time; a call during one runs another straight after it.
  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.cycle();
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async cycle() {
    this.status = { ...this.status, running: true };
    this.d.changed();
    try {
      // Each record goes at most once per sync (one that met a missing
      // parent goes again at the next one); the records that waited for a
      // photo go again once it's sealed.
      const tried = new Set<string>();
      await this.push(tried);
      // A declaration sent again for a fresh link is uploaded in the same
      // sync, and what waited for it goes after.
      for (let i = 0; i < 3; i++) {
        const again = await this.uploadPhotos();
        if (again.length === 0) break;
        for (const id of again) tried.delete(id);
        await this.push(tried);
      }
      await this.pull();
      await this.d.outbox.prune(this.d.now());
      this.status = { ...this.status, online: true, lastError: null };
    } catch (e) {
      if (statusOf(e) === 0) this.status = { ...this.status, online: false };
      else if (statusOf(e) !== 401) this.status = { ...this.status, online: true, lastError: e instanceof Error ? e.message : String(e) };
    } finally {
      await this.d.save().catch((e: unknown) => console.error("sync: couldn't save the phone's copy", e));
      this.status = { ...this.status, running: false };
      this.d.changed();
    }
  }

  private clock(serverTime: string) {
    const t = Date.parse(serverTime);
    if (Number.isFinite(t)) {
      this.d.copy.meta.serverOffsetMs = t - this.d.now();
      this.d.copy.touchMeta();
    }
  }

  // ---- 1. Push ----

  private async push(tried: Set<string>) {
    if (!this.status.available) return;
    let limit = MAX_RECORDS;
    for (let round = 0; round < 50; round++) {
      // Records waiting for a photo go after the photos are up.
      const ready = this.d.outbox.toSend(this.d.now()).filter((q) => q.state !== "photo" && !tried.has(q.id));
      if (ready.length === 0) return;

      // A path the batch can't carry goes to its own endpoint, as does a
      // record too big to share a batch: in its place in the order.
      const first = ready[0];
      if (!this.fits(first)) {
        tried.add(first.id);
        await this.sendDirect(first);
        continue;
      }
      const batch: Queued[] = [];
      let size = 20;
      for (const q of ready) {
        if (!this.fits(q)) break;
        const n = this.json(q).length + 1;
        if (batch.length >= limit || size + n > MAX_BATCH_CHARS) break;
        batch.push(q);
        size += n;
      }

      let res: PushResponse;
      try {
        res = await this.d.call<PushResponse>("/v1/sync/push", {
          method: "POST",
          body: { records: batch.map((q) => ({ ref: q.id, method: q.method, path: q.path, body: q.body ?? null })) },
        });
      } catch (e) {
        const st = statusOf(e);
        if (st === 403) {
          this.status = { ...this.status, available: false };
          return;
        }
        if (st === 400 && e instanceof ApiError) {
          // The batch itself refused: nothing ran.
          const index = e.body.index;
          if (typeof index === "number" && batch[index]) {
            // That record can never be accepted as it is.
            tried.add(batch[index].id);
            await this.d.outbox.update([{ id: batch[index].id, patch: { state: "failed", status: 400, error: e.message, tries: batch[index].tries + 1 } }]);
            continue;
          }
          // Too large, or too many: smaller batches.
          if (batch.length > 1) {
            limit = Math.max(1, Math.floor(batch.length / 2));
            continue;
          }
          tried.add(batch[0].id);
          await this.sendDirect(batch[0]);
          continue;
        }
        throw e;
      }

      this.clock(res.server_time);
      const changes: { id: string; patch: Partial<Queued> }[] = [];
      let stop = false;
      res.results.forEach((r, i) => {
        const q = batch[i];
        if (!q) return;
        tried.add(q.id);
        if (r.status === 401) stop = true;
        changes.push({ id: q.id, patch: this.outcome(q, r.status, r.body, r.retry_after) });
      });
      await this.d.outbox.update(changes);
      if (stop) {
        this.d.signedOut();
        throw new ApiError(401, "Your session ended. Sign in again.");
      }
      // `processed` short of the batch: the rest stay waiting and go in the
      // next round. Nothing processed at all: try again at the next sync.
      if (res.results.length === 0) return;
    }
  }

  private json(q: Queued) {
    return JSON.stringify({ ref: q.id, method: q.method, path: q.path, body: q.body ?? null });
  }

  private fits(q: Queued) {
    return batchable(q.path) && this.json(q).length <= MAX_BATCH_CHARS;
  }

  // One record to its own endpoint (a path a batch can't carry, or one too
  // big to share a batch).
  private async sendDirect(q: Queued) {
    try {
      const body = await this.d.call<unknown>(q.path, { method: q.method, body: q.body ?? undefined });
      await this.d.outbox.update([{ id: q.id, patch: this.outcome(q, 200, body) }]);
    } catch (e) {
      const st = statusOf(e);
      if (st <= 0 || st === 401) throw e;
      const body = e instanceof ApiError ? { ...e.body, error: e.message } : {};
      await this.d.outbox.update([{ id: q.id, patch: this.outcome(q, st, body) }]);
    }
  }

  // What a record's answer means for it (sync-handover.md, "Back online").
  private outcome(q: Queued, status: number, body: unknown, retryAfter?: number): Partial<Queued> {
    const now = this.d.now();
    const b = (body ?? {}) as Record<string, unknown>;
    const error = typeof b.error === "string" ? b.error : undefined;
    const tries = q.tries + 1;
    if (status === 200 || status === 201) {
      const patch: Partial<Queued> = { state: "sent", sentAt: now, status, error: undefined, result: undefined, notBefore: undefined, tries };
      if (q.photo) {
        // A photo's declaration: upload the bytes while it's pending.
        const ev = body as Partial<Evidence>;
        if (ev.status === "verified") patch.photo = { ...q.photo, stage: "done", upload: undefined };
        else if (ev.status === "rejected") return { state: "failed", status, tries, error: "The storage check refused this photo. Take it again." };
        else if (ev.upload) patch.photo = { ...q.photo, stage: "upload", upload: ev.upload };
      }
      return patch;
    }
    if (status === 409) {
      if (error && /not verified yet/.test(error)) return { state: "photo", status, error, tries };
      // Already signed in on that site (another phone did it): nothing to send.
      if (typeof b.sign_in_id === "string") return { state: "dropped", status, error, result: b, tries };
      return { state: "conflict", status, error, result: b, tries };
    }
    if (status === 404) {
      const gone = q.site !== null && this.knowsSites() && !this.siteIds().has(q.site);
      if (gone) return { state: "no_access", status, error, tries };
      if (tries >= MAX_LATER_TRIES) return { state: "failed", status, error: error ?? "Not found on the server.", tries };
      return { state: "later", status, error, tries };
    }
    if (status === 503 || status === 429) {
      return { state: "waiting", status, error, tries, notBefore: now + (retryAfter ?? DEFAULT_RETRY_S) * 1000 };
    }
    if (status === 401) return { state: "waiting", status, error, tries };
    if (status >= 500) return { state: "waiting", status, error, tries, notBefore: now + 60_000 };
    // 400, 403, 413, 415: the record is wrong as it is.
    return { state: "failed", status, error: error ?? `Refused (${status}).`, result: b, tries };
  }

  private knowsSites() {
    return this.d.copy.meta.pulledAt.org !== undefined;
  }

  private siteIds() {
    return new Set(this.d.copy.meta.sites.map((s) => (s.site as { id: string }).id));
  }

  // ---- 2. Photos ----

  // Uploads and completes every photo waiting for it. Returns the records
  // that waited for a photo, now waiting to go again.
  private async uploadPhotos(): Promise<string[]> {
    const changes: { id: string; patch: Partial<Queued> }[] = [];
    try {
      for (const q of this.d.outbox.all()) {
        const photo = q.photo;
        // Sealed already (a declaration sent again found it verified): its
        // bytes needn't stay on the phone.
        if (photo?.stage === "done") {
          await this.d.photos.remove(photo.file);
          continue;
        }
        if (!photo || photo.stage !== "upload" || !photo.upload) continue;
        const done = (p: Partial<QueuedPhoto>) => ({ ...photo, ...p });
        // An expired link: declare it again for a fresh one.
        if (Date.parse(photo.upload.expires_at) <= this.d.now()) {
          changes.push({ id: q.id, patch: { state: "waiting", photo: done({ stage: "declare", upload: undefined }) } });
          continue;
        }
        const bytes = await this.d.photos.read(photo.file);
        if (!bytes) {
          changes.push({ id: q.id, patch: { state: "failed", error: "This photo's file is missing from the phone. Take it again." } });
          continue;
        }
        const st = await this.d.upload(photo.upload, bytes);
        if (st === 403) {
          changes.push({ id: q.id, patch: { state: "waiting", photo: done({ stage: "declare", upload: undefined }) } });
          continue;
        }
        // 412: these bytes are stored already (the link carries If-None-Match: *).
        if ((st < 200 || st >= 300) && st !== 412) {
          changes.push({ id: q.id, patch: { error: `Storage refused the photo (${st}). It's tried again at the next sync.` } });
          continue;
        }
        const ev = await this.d.call<Evidence>(`${q.path}/complete`, { method: "POST" });
        if (ev.status === "verified") {
          await this.d.photos.remove(photo.file);
          changes.push({ id: q.id, patch: { photo: done({ stage: "done", upload: undefined }), error: undefined } });
        } else if (ev.status === "rejected") {
          await this.d.photos.remove(photo.file);
          changes.push({ id: q.id, patch: { state: "failed", photo: done({ stage: "done", upload: undefined }), error: "The storage check refused this photo. Take it again." } });
        }
      }
    } finally {
      await this.d.outbox.update(changes);
    }
    // The records that waited for a photo go again (one still uploading
    // answers 409 again).
    const waiting = this.d.outbox.all().filter((q) => q.state === "photo");
    await this.d.outbox.update(waiting.map((q) => ({ id: q.id, patch: { state: "waiting" as const } })));
    // Declarations to send again for a fresh link go too.
    const redeclare = changes.filter((c) => c.patch.state === "waiting").map((c) => c.id);
    return [...waiting.map((q) => q.id), ...redeclare];
  }

  // ---- 3. Pull ----

  private async pull() {
    const { copy } = this.d;
    const meta = copy.meta;

    // The organisation: who you are, your sites, workers, the vault (owners
    // and SHE officers) and your notifications.
    let cursor: string | undefined = meta.cursors.org;
    for (let page = 0; page < 500; page++) {
      let res: OrgPull;
      try {
        res = await this.d.call<OrgPull>(`/v1/sync${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`);
      } catch (e) {
        if (statusOf(e) === 403) {
          this.status = { ...this.status, available: false };
          return;
        }
        // A cursor the server doesn't take (another scope's): a full pass.
        if (statusOf(e) === 400 && cursor) {
          cursor = undefined;
          delete meta.cursors.org;
          continue;
        }
        throw e;
      }
      const now = this.d.now();
      if (res.reset) await this.reset("org");
      meta.me = res.me as typeof meta.me;
      meta.sites = res.sites;
      for (const item of res.items) copy.pullItem("org", item, now);
      this.clock(res.server_time);
      cursor = res.cursor;
      meta.cursors.org = res.cursor;
      copy.touchMeta();
      if (!res.has_more) break;
    }
    meta.pulledAt.org = this.d.now();
    copy.touchMeta();

    // Sites no longer on the list: what was pulled goes; unsent records stay,
    // shown as "no access" (they may be legal records).
    const ids = this.siteIds();
    const held = new Set([...copy.scopes(), ...Object.keys(meta.cursors), ...Object.keys(meta.pulledAt)].filter((s) => s !== "org"));
    for (const scope of held) if (!ids.has(scope)) await this.lose(scope);

    for (const s of meta.sites) {
      const id = (s.site as { id: string }).id;
      // The reference data is kept by regime: fetched when this regime's hash
      // isn't the one held, whichever of its sites asks.
      if (meta.refSha[s.regime_code] !== s.reference_sha256) {
        try {
          copy.setReference(await this.d.call<Reference>(`/v1/sync/sites/${encodeURIComponent(id)}/reference`));
        } catch (e) {
          if (statusOf(e) === 404) {
            await this.lose(id);
            continue;
          }
          throw e;
        }
      }
      if (meta.siteRegime[id] !== s.regime_code) {
        meta.siteRegime[id] = s.regime_code;
        copy.touchMeta();
      }
      let c: string | undefined = meta.cursors[id];
      let lost = false;
      for (let page = 0; page < 500; page++) {
        let res: SyncPull;
        try {
          res = await this.d.call<SyncPull>(`/v1/sync/sites/${encodeURIComponent(id)}${c ? `?cursor=${encodeURIComponent(c)}` : ""}`);
        } catch (e) {
          if (statusOf(e) === 404) {
            await this.lose(id);
            lost = true;
            break;
          }
          if (statusOf(e) === 400 && c) {
            c = undefined;
            delete meta.cursors[id];
            continue;
          }
          throw e;
        }
        const now = this.d.now();
        if (res.reset) await this.reset(id);
        for (const item of res.items) copy.pullItem(id, item, now);
        this.clock(res.server_time);
        c = res.cursor;
        meta.cursors[id] = res.cursor;
        copy.touchMeta();
        if (!res.has_more) break;
      }
      if (!lost) {
        meta.pulledAt[id] = this.d.now();
        copy.touchMeta();
      }
    }
    meta.lastSyncAt = this.d.now();
    copy.touchMeta();
  }

  // `reset: true`: drop what was pulled for that scope (the pages that follow
  // are the full set) and send again what was sent in the last 7 days: a
  // restore to an earlier point may have lost it.
  private async reset(scope: string) {
    this.d.copy.dropScope(scope, true);
    const since = this.d.now() - KEEP_SENT_MS;
    const site = scope === "org" ? null : scope;
    const again = this.d.outbox.all().filter((q) => q.state === "sent" && (q.sentAt ?? 0) >= since && q.site === site);
    await this.d.outbox.update(again.map((q) => ({ id: q.id, patch: { state: "waiting" as const, sentAt: undefined } })));
  }

  // The phone can no longer see this site.
  private async lose(scope: string) {
    const { copy } = this.d;
    copy.dropScope(scope, true);
    delete copy.meta.cursors[scope];
    delete copy.meta.pulledAt[scope];
    copy.touchMeta();
    const stuck = this.d.outbox.all().filter((q) => q.site === scope && TO_SEND.includes(q.state));
    await this.d.outbox.update(stuck.map((q) => ({ id: q.id, patch: { state: "no_access" as const } })));
  }
}
