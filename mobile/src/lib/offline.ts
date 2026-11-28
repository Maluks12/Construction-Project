// Connects the outbox, the phone's copy and the sync (SYNC) to the app:
//
//   - opens the signed-in person's store (store.ts) and loads what it holds;
//   - plugs the offline layer into api.ts: a GET without signal is answered
//     from the phone's copy (local.ts), and a capture without signal waits
//     in the outbox (outbox.ts) with an answer built on the phone;
//   - runs the sync (sync.ts) when the app opens or comes back to the
//     foreground, every minute while it's in use, and soon after anything is
//     queued.

import * as Crypto from "expo-crypto";
import { useSyncExternalStore } from "react";
import { AppState, type NativeEventSubscription } from "react-native";

import { api, endSession, sessionEnds, setOfflineLayer, type OfflineLayer } from "./api";
import { ApiError } from "./api-error";
import { LocalCopy, NOT_FOUND, type Ctx, type Meta } from "./local";
import { NEEDS_YOU, Outbox, TO_SEND, type Queued } from "./outbox";
import { pushRoute, siteOf } from "./routes";
import { Store, type Owner } from "./store";
import { CLOCK_LIMIT_MS, Sync, type SyncStatus } from "./sync";
import type { DeclareRequest, Me, Upload } from "./types";

const EVERY_MS = 60_000;
const KICK_MS = 1_500;
const SAVE_MS = 2_000;

type Running = {
  owner: Owner;
  store: Store;
  outbox: Outbox;
  copy: LocalCopy;
  sync: Sync;
  ctx: Ctx;
  stop: () => void;
};

let current: Running | null = null;
let starting: Promise<void> | null = null;

// ---- Status, for the screens ----

export type OfflineStatus = {
  ready: boolean;
  sync: SyncStatus;
  toSend: number;
  needsYou: number;
  lastSyncAt: number | null;
  // Server time minus this phone's time; null until the first sync.
  clockOffsetMs: number | null;
  clockOff: boolean;
  // When the session ends (ms).
  sessionEndsAt: number | null;
};

const idle: SyncStatus = { running: false, online: null, lastError: null, available: true };
let snapshot: OfflineStatus = {
  ready: false,
  sync: idle,
  toSend: 0,
  needsYou: 0,
  lastSyncAt: null,
  clockOffsetMs: null,
  clockOff: false,
  sessionEndsAt: null,
};
const listeners = new Set<() => void>();

function notify() {
  const r = current;
  const counts = r ? r.outbox.counts() : { toSend: 0, needsYou: 0 };
  const offset = r?.copy.meta.serverOffsetMs ?? null;
  snapshot = {
    ready: r !== null,
    sync: r ? r.sync.status : idle,
    toSend: counts.toSend,
    needsYou: counts.needsYou,
    lastSyncAt: r?.copy.meta.lastSyncAt ?? null,
    clockOffsetMs: offset,
    clockOff: offset !== null && Math.abs(offset) > CLOCK_LIMIT_MS,
    sessionEndsAt: sessionEnds(),
  };
  for (const fn of listeners) fn();
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

export function useOfflineStatus(): OfflineStatus {
  return useSyncExternalStore(subscribe, () => snapshot);
}

// The outbox, for its screen: changes whenever a record does.
let items: readonly Queued[] = [];
export function useOutbox(): readonly Queued[] {
  return useSyncExternalStore(subscribe, () => items);
}

// ---- Starting and stopping ----

export function startOffline(owner: Owner): Promise<void> {
  if (current && current.owner.org === owner.org && current.owner.user === owner.user) return Promise.resolve();
  starting ??= open(owner).finally(() => {
    starting = null;
  });
  return starting;
}

// Signing out: the copy and the outbox stay on the phone, encrypted for this
// person, for when they sign in again.
export function stopOffline() {
  current?.stop();
  current = null;
  items = [];
  setOfflineLayer(null);
  notify();
}

async function open(owner: Owner) {
  stopOffline();
  const store = await Store.open(owner);

  const outbox = new Outbox((all) => store.write("outbox.json", all));
  outbox.load((await store.read<Queued[]>("outbox.json")) ?? []);

  const copy = new LocalCopy();
  const meta = await store.read<Meta>("copy-meta.json");
  if (meta) copy.meta = { ...copy.meta, ...meta };
  for (const scope of (await store.read<string[]>("copy-index.json")) ?? []) {
    const entries = await store.read<Parameters<LocalCopy["loadScope"]>[0]>(`copy-${scope}.json`);
    if (entries) copy.loadScope(entries);
  }
  for (const code of Object.keys(copy.meta.refSha)) {
    const parts = await store.read<Record<string, unknown>>(`ref-${code}.json`);
    if (parts) copy.loadRef(code, parts);
    // A missing part file: fetch the reference again at the next sync.
    else delete copy.meta.refSha[code];
  }

  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    saving = saving.then(async () => {
      const dirty = copy.takeDirty();
      if (dirty.length === 0) return;
      for (const d of dirty) {
        if (d === "meta") await store.write("copy-meta.json", copy.meta);
        else if (d.startsWith("ref:")) await store.write(`ref-${d.slice(4)}.json`, copy.dumpRef(d.slice(4)) ?? {});
        else await store.write(`copy-${d}.json`, copy.dumpScope(d));
      }
      await store.write("copy-index.json", copy.scopes());
    });
    return saving;
  };
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  const saveSoon = () => {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void save().catch((e: unknown) => console.error("offline: couldn't save the phone's copy", e));
    }, SAVE_MS);
  };

  const ctx: Ctx = {
    now: Date.now,
    photoTime: (id) => outbox.all().find((q) => q.photo && q.path.endsWith(`/evidence/${id}`))?.photo?.capturedAt,
  };

  const sync = new Sync({
    outbox,
    copy,
    call: (path, init) => api(path, { ...init, direct: true }),
    upload: uploadToStorage,
    photos: {
      read: (file) => store.readBytes(file),
      remove: async (file) => store.remove(file),
    },
    now: Date.now,
    save,
    signedOut: () => void endSession(),
    changed: notify,
  });

  let kickTimer: ReturnType<typeof setTimeout> | null = null;
  const kick = () => {
    if (kickTimer) clearTimeout(kickTimer);
    kickTimer = setTimeout(() => {
      kickTimer = null;
      void sync.run();
    }, KICK_MS);
  };

  const layer: OfflineLayer = {
    async read(path) {
      const v = copy.read(path, outbox.all(), ctx);
      if (v === NOT_FOUND) throw new ApiError(404, "Not on this phone, and there's no signal to ask the server.");
      return v;
    },
    remember(path, body) {
      copy.put(path, body, false, Date.now());
      if (path === "/v1/me") {
        copy.meta.me = body as Me;
        copy.touchMeta();
      }
      saveSoon();
      return copy.overlay(path, body, outbox.all(), ctx);
    },
    // A role the sync refuses (403) couldn't send them later: no queue.
    queueable: (method, path) => sync.status.available && pushRoute(method, path) !== null,
    queueing: () => outbox.hasToSend(),
    async queue(method, path, body) {
      await outbox.add(record(method, path, body));
      kick();
      return copy.answer(method, path, body, outbox.all(), ctx);
    },
  };

  const unsubscribe = outbox.subscribe(() => {
    items = [...outbox.all()];
    notify();
  });
  const timer = setInterval(() => {
    if (AppState.currentState === "active") void sync.run();
  }, EVERY_MS);
  const foreground: NativeEventSubscription = AppState.addEventListener("change", (state) => {
    if (state === "active") void sync.run();
  });

  current = {
    owner,
    store,
    outbox,
    copy,
    sync,
    ctx,
    stop: () => {
      clearInterval(timer);
      foreground.remove();
      unsubscribe();
      if (kickTimer) clearTimeout(kickTimer);
      if (saveTimer) clearTimeout(saveTimer);
      void save().catch(() => undefined);
    },
  };
  items = [...outbox.all()];
  setOfflineLayer(layer);
  notify();
  void sync.run();
}

function record(method: "PUT" | "POST", path: string, body: unknown): Queued {
  return {
    id: Crypto.randomUUID(),
    method,
    path,
    body: body ?? null,
    site: siteOf(path),
    label: pushRoute(method, path)?.label ?? "Record",
    queuedAt: new Date().toISOString(),
    state: "waiting",
    tries: 0,
  };
}

async function uploadToStorage(upload: Upload, bytes: Uint8Array): Promise<number> {
  const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  try {
    // Every header the API listed, unchanged, and exactly these bytes.
    const res = await fetch(upload.url, { method: upload.method, headers: upload.headers, body });
    return res.status;
  } catch {
    throw new ApiError(0, "Couldn't reach file storage.");
  }
}

// ---- What the rest of the app uses ----

// The offline layer is running for the signed-in person.
export const offlineReady = () => current !== null;

// Captures are waiting to send: a new photo waits behind them.
export const offlineQueueing = () => current?.outbox.hasToSend() ?? false;

// A photo that can't upload now: its bytes are kept encrypted on the phone
// and its declaration waits in the outbox; the sync uploads and seals it.
export async function queuePhoto(siteId: string, evidenceId: string, bytes: Uint8Array, declare: DeclareRequest) {
  const r = current;
  if (!r) throw new ApiError(0, "The photo couldn't be uploaded. Check your signal and take it again.");
  const file = `photo-${evidenceId}.bin`;
  await r.store.writeBytes(file, bytes);
  const q = record("PUT", `/v1/sites/${encodeURIComponent(siteId)}/evidence/${evidenceId}`, declare);
  q.photo = { file, capturedAt: declare.client_captured_at, stage: "declare" };
  await r.outbox.add(q);
  setTimeout(() => void r.sync.run(), KICK_MS);
}

// An answer built on the phone (the capture waits in the outbox).
export const isLocal = (v: unknown) => current?.copy.isLocal(v) ?? false;

// A site's reference part the sync keeps (incident types, say).
export const referencePart = (siteId: string, part: string) => current?.copy.refPart(siteId, part);

export const syncNow = () => current?.sync.run() ?? Promise.resolve();

// The Outbox screen: send a record again, or give it up.
export async function retryRecord(id: string) {
  const r = current;
  if (!r) return;
  await r.outbox.update([{ id, patch: { state: "waiting", tries: 0, notBefore: undefined, error: undefined } }]);
  void r.sync.run();
}

export async function discardRecord(id: string) {
  const r = current;
  if (!r) return;
  const q = r.outbox.get(id);
  if (q?.photo) r.store.remove(q.photo.file);
  await r.outbox.remove([id]);
}

export const STILL_TO_SEND = TO_SEND;
export const NEEDING_YOU = NEEDS_YOU;
