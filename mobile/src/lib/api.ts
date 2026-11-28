// The only place the app talks to the Go API.
//
// Unlike the dashboard, the phone calls the API directly, so it holds the
// tokens itself: in the device's secure storage (Keychain / Keystore), never
// in plain storage. The access token lasts 15 minutes; the refresh token is
// swapped for a new pair when it runs out. The session itself ends 30 days
// after sign-in (refresh_expires_at, SYNC): refreshing never extends it.
//
// Offline (SYNC), the offline layer (offline.ts) plugs in here: a GET that
// can't reach the server is answered from the phone's copy, and a capture
// that can't be sent waits in the outbox and gets an answer built on the
// phone. While captures wait, new ones queue behind them, so the server sees
// them in the order they were made.

import * as SecureStore from "expo-secure-store";

import { ApiError, unreachable } from "./api-error";
import { tokenClaims } from "./bytes";
import type { TokenPair } from "./types";

export { ApiError };

export const API_URL = (process.env.EXPO_PUBLIC_API_URL ?? "http://localhost:8080").replace(/\/$/, "");

const TOKENS_KEY = "sp_tokens";
// Refresh a little before the API would reject the token.
const EARLY_MS = 30_000;
// A request with no answer by then counts as no signal: on a weak signal a
// request can otherwise hang for minutes.
const TIMEOUT_MS = 45_000;

// user and org come from the access token (sub and org): whose offline copy
// to open, even with no signal. refreshUntil is the session's end.
type Stored = { access: string; refresh: string; accessUntil: number; refreshUntil?: number; user?: string; org?: string };

let tokens: Stored | null = null;
let loaded = false;
let onSignedOut: (() => void) | null = null;

export function setSignedOutHandler(fn: (() => void) | null) {
  onSignedOut = fn;
}

function withOwner(t: Stored): Stored {
  if (t.user && t.org) return t;
  const claims = tokenClaims(t.access);
  return {
    ...t,
    user: typeof claims?.sub === "string" ? claims.sub : t.user,
    org: typeof claims?.org === "string" ? claims.org : t.org,
  };
}

async function load() {
  if (!loaded) {
    const raw = await SecureStore.getItemAsync(TOKENS_KEY);
    tokens = raw ? withOwner(JSON.parse(raw) as Stored) : null;
    loaded = true;
  }
  return tokens;
}

export async function saveTokens(pair: TokenPair) {
  const until = Date.parse(pair.refresh_expires_at);
  tokens = withOwner({
    access: pair.access_token,
    refresh: pair.refresh_token,
    accessUntil: Date.now() + pair.expires_in * 1000 - EARLY_MS,
    refreshUntil: Number.isFinite(until) ? until : undefined,
  });
  loaded = true;
  await SecureStore.setItemAsync(TOKENS_KEY, JSON.stringify(tokens));
}

export async function clearTokens() {
  tokens = null;
  loaded = true;
  await SecureStore.deleteItemAsync(TOKENS_KEY);
}

export const hasSession = async () => (await load()) !== null;

// Whose copy the phone opens: the signed-in person in their organisation.
export async function sessionOwner(): Promise<{ org: string; user: string } | null> {
  const t = await load();
  return t?.user && t.org ? { org: t.org, user: t.user } : null;
}

// When the session ends (ms), once the tokens are loaded; null if unknown.
export const sessionEnds = () => tokens?.refreshUntil ?? null;

// The session is over (a record's push answered 401): sign out here too.
export async function endSession() {
  await clearTokens();
  onSignedOut?.();
}

// The API's own messages are written for people; this only tidies them and
// replaces the ones that aren't.
function friendly(status: number, raw: string) {
  if (status === 403 && (raw === "forbidden" || !raw)) return "Your role doesn't allow this.";
  if (status === 503) return "The server is busy. Try again in a moment.";
  if (!raw || raw === "internal error") return "Something went wrong on the server. Try again.";
  if (raw.includes("Field validation")) return "Some details are missing or not valid. Check the form.";
  return raw.charAt(0).toUpperCase() + raw.slice(1) + (raw.endsWith(".") ? "" : ".");
}

async function send(path: string, init: RequestInit) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(`${API_URL}${path}`, { ...init, signal: controller.signal });
  } catch (e) {
    // Shows the address actually used: it's baked in when Expo builds the
    // app, so a wrong or stale EXPO_PUBLIC_API_URL is the usual cause.
    const reason = controller.signal.aborted ? "no answer in time" : e instanceof Error ? e.message : String(e);
    throw new ApiError(0, `Can't reach SiteProof at ${API_URL} (${reason}). Check your signal and try again.`);
  } finally {
    clearTimeout(timer);
  }
}

async function fail(res: Response): Promise<never> {
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // Not JSON (e.g. a proxy error page).
  }
  throw new ApiError(res.status, friendly(res.status, typeof body.error === "string" ? body.error : ""), body);
}

// The API revokes a whole session if a refresh token is used twice, except
// an exact repeat within 5 minutes while its successor is unused (SYNC),
// which gets the same pair back. So every caller that finds the access token
// expired shares one refresh call, and a refresh whose answer was lost keeps
// the old token and sends it again next time.
let refreshing: Promise<boolean> | null = null;

function refresh(): Promise<boolean> {
  refreshing ??= (async () => {
    const current = await load();
    if (!current) return false;
    const res = await send("/v1/auth/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ refresh_token: current.refresh }),
    });
    if (!res.ok) {
      // 400/401: the session is over. Anything else (503...) is temporary.
      if (res.status === 400 || res.status === 401) {
        await clearTokens();
        onSignedOut?.();
        return false;
      }
      await fail(res);
    }
    await saveTokens((await res.json()) as TokenPair);
    return true;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

type Options = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  // false for login and invite accept.
  auth?: boolean;
  // true: straight to the server, never the phone's copy or the outbox (the
  // sync itself, and photo uploads).
  direct?: boolean;
};

async function request<T>(path: string, opts: Options): Promise<T> {
  const { method = "GET", body, auth = true } = opts;

  const call = async () => {
    const headers: Record<string, string> = { Accept: "application/json" };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (auth) {
      let current = await load();
      if (current && current.accessUntil <= Date.now()) {
        if (await refresh()) current = await load();
        else current = null;
      }
      if (!current) throw new ApiError(401, "Your session ended. Sign in again.");
      headers.Authorization = `Bearer ${current.access}`;
    }
    return send(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  let res = await call();
  // The token was rejected early (revoked, or the clock is off): one refresh, one retry.
  if (auth && res.status === 401 && (await refresh())) res = await call();
  if (auth && res.status === 401) {
    await clearTokens();
    onSignedOut?.();
    throw new ApiError(401, "Your session ended. Sign in again.");
  }
  if (!res.ok) await fail(res);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

// What offline.ts plugs in.
export type OfflineLayer = {
  // A GET that couldn't reach the server: the phone's copy, or undefined
  // when the phone doesn't know. Throws ApiError(404) for a record the phone
  // knows isn't there.
  read(path: string): Promise<unknown>;
  // A GET answered online: kept, and handed back with the captures still in
  // the outbox laid over it.
  remember(path: string, body: unknown): unknown;
  // Can this write wait in the outbox (a sync push route)?
  queueable(method: string, path: string): boolean;
  // Captures are still waiting to send: new ones queue behind them.
  queueing(): boolean;
  // Queues the write; the answer built on the phone.
  queue(method: "PUT" | "POST", path: string, body: unknown): Promise<unknown>;
};

let offline: OfflineLayer | null = null;

export function setOfflineLayer(layer: OfflineLayer | null) {
  offline = layer;
}

export async function api<T>(path: string, opts: Options = {}): Promise<T> {
  const { method = "GET", auth = true, direct = false } = opts;
  const layer = auth && !direct ? offline : null;
  if (!layer) return request<T>(path, opts);

  if (method === "GET") {
    try {
      return layer.remember(path, await request<T>(path, opts)) as T;
    } catch (e) {
      if (!unreachable(e)) throw e;
      const local = await layer.read(path);
      if (local === undefined) throw e;
      return local as T;
    }
  }

  if ((method === "PUT" || method === "POST") && layer.queueable(method, path)) {
    if (layer.queueing()) return (await layer.queue(method, path, opts.body)) as T;
    try {
      return await request<T>(path, opts);
    } catch (e) {
      if (!unreachable(e)) throw e;
      return (await layer.queue(method, path, opts.body)) as T;
    }
  }
  return request<T>(path, opts);
}

export const sitePath = (siteId: string, rest: string) => `/v1/sites/${encodeURIComponent(siteId)}${rest}`;
