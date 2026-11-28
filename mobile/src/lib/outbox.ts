// The outbox (SYNC, docs/api/sync-handover.md): every capture the phone
// couldn't send yet, in the order it was made, until the server confirms it.
// sync.ts sends it; the Outbox screen shows it. Confirmed records stay 7 days,
// because after a server restore (a pull's `reset`) they're sent again.
//
// No React Native imports, so the tests run it in Node.

import type { Upload } from "./types";

export type QueueState =
  // To send.
  | "waiting"
  // Waits for a photo still uploading (409 "evidence not verified yet").
  | "photo"
  // Its parent isn't on the server yet (404): sent again after the rest.
  | "later"
  // A 409 a person must look at: the server's version is kept with it.
  | "conflict"
  // Refused as it is (400): shown, never sent again by itself.
  | "failed"
  // Its site is no longer on this phone's list. Kept: it may be a legal record.
  | "no_access"
  // Confirmed (201 or 200). Kept 7 days.
  | "sent"
  // The server already had it another way (409 AlreadySignedIn): nothing to send.
  | "dropped";

// A photo waiting to upload: the declaration is the record; the bytes are in
// the phone's store under `file`.
export type QueuedPhoto = {
  file: string;
  capturedAt: string;
  stage: "declare" | "upload" | "done";
  upload?: Upload;
};

export type Queued = {
  id: string;
  method: "PUT" | "POST";
  path: string;
  body: unknown;
  site: string | null;
  label: string;
  queuedAt: string;
  state: QueueState;
  tries: number;
  // Not before this time (ms): a 503's retry_after.
  notBefore?: number;
  sentAt?: number;
  // The last answer: its status, message and body (a conflict's `current`).
  status?: number;
  error?: string;
  result?: unknown;
  photo?: QueuedPhoto;
};

export const TO_SEND: QueueState[] = ["waiting", "photo", "later"];
export const NEEDS_YOU: QueueState[] = ["conflict", "failed", "no_access"];
export const KEEP_SENT_MS = 7 * 24 * 60 * 60 * 1000;

export class Outbox {
  private items: Queued[] = [];
  private listeners = new Set<() => void>();
  private persist: (items: Queued[]) => Promise<void>;
  private saving: Promise<void> = Promise.resolve();
  // Changes on every change, for useSyncExternalStore.
  version = 0;

  constructor(persist: (items: Queued[]) => Promise<void>) {
    this.persist = persist;
  }

  load(items: Queued[]) {
    this.items = items;
    this.changed();
  }

  all(): readonly Queued[] {
    return this.items;
  }

  get(id: string) {
    return this.items.find((q) => q.id === id);
  }

  async add(record: Queued) {
    this.items.push(record);
    await this.save();
  }

  // Many changes, one write.
  async update(changes: { id: string; patch: Partial<Queued> }[]) {
    if (changes.length === 0) return;
    for (const { id, patch } of changes) {
      const i = this.items.findIndex((q) => q.id === id);
      if (i >= 0) this.items[i] = { ...this.items[i], ...patch };
    }
    await this.save();
  }

  async remove(ids: string[]) {
    const gone = new Set(ids);
    this.items = this.items.filter((q) => !gone.has(q.id));
    await this.save();
  }

  // What to send now, oldest first; records that met a missing parent go
  // after the rest.
  toSend(now: number) {
    const ready = this.items.filter((q) => TO_SEND.includes(q.state) && (q.notBefore ?? 0) <= now);
    return [...ready.filter((q) => q.state !== "later"), ...ready.filter((q) => q.state === "later")];
  }

  // Records still to send: while there are any, new captures queue behind
  // them so the server sees them in the order they were made.
  hasToSend() {
    return this.items.some((q) => TO_SEND.includes(q.state));
  }

  counts() {
    let toSend = 0;
    let needsYou = 0;
    for (const q of this.items) {
      if (TO_SEND.includes(q.state)) toSend++;
      else if (NEEDS_YOU.includes(q.state)) needsYou++;
    }
    return { toSend, needsYou };
  }

  // Drops confirmed records older than 7 days, and the dropped ones.
  async prune(now: number) {
    const keep = this.items.filter((q) => !(q.state === "dropped" || (q.state === "sent" && now - (q.sentAt ?? 0) > KEEP_SENT_MS)));
    if (keep.length === this.items.length) return;
    this.items = keep;
    await this.save();
  }

  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private changed() {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  // Writes one at a time, each the queue as it is when it runs.
  private save() {
    this.changed();
    this.saving = this.saving.then(() => this.persist(this.items.map((q) => ({ ...q })))).catch((e: unknown) => {
      console.error("outbox: couldn't save the queue", e);
    });
    return this.saving;
  }
}
