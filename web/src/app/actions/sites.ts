"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { ApiError, api } from "@/lib/api";
import type { CreateLocationRequest, Location, LocationKind, Site, UpdateLocationRequest } from "@/lib/types";

import type { FormState } from "./state";

const field = (form: FormData, name: string) =>
  String(form.get(name) ?? "").trim();

const sitePath = (id: string) => `/v1/sites/${encodeURIComponent(id)}`;

// Runs an API call and turns ApiError into form state. Anything else
// (including Next.js redirects) is re-thrown.
async function attempt(
  fn: () => Promise<unknown>,
  values?: Record<string, string>,
): Promise<FormState> {
  try {
    await fn();
    return { ok: true };
  } catch (e) {
    if (e instanceof ApiError) return { error: e.message, values };
    throw e;
  }
}

export async function createSite(_: FormState, form: FormData): Promise<FormState> {
  const name = field(form, "name");
  const address = field(form, "address");

  let site: Site;
  try {
    site = await api<Site>("/v1/sites", {
      method: "POST",
      body: { name, address: address || null },
    });
  } catch (e) {
    if (e instanceof ApiError) return { error: e.message, values: { name, address } };
    throw e;
  }
  revalidatePath("/sites");
  redirect(`/sites/${site.id}`);
}

export async function updateSite(_: FormState, form: FormData): Promise<FormState> {
  const id = field(form, "site_id");
  const name = field(form, "name");
  const address = field(form, "address");

  const result = await attempt(
    () =>
      api<Site>(sitePath(id), {
        method: "PATCH",
        // The API keeps the old value for any field that is left out, so a
        // blank address is sent as "" and stored as an empty address.
        body: { name, address },
      }),
    { name, address },
  );
  if (result?.ok) revalidatePath(`/sites/${id}`);
  return result;
}

export async function archiveSite(_: FormState, form: FormData): Promise<FormState> {
  const id = field(form, "site_id");
  const result = await attempt(() => api<void>(sitePath(id), { method: "DELETE" }));
  if (!result?.ok) return result;
  revalidatePath("/sites");
  redirect("/sites");
}

// A location's place among its siblings (ONBOARD, docs/api/locations.md):
// blank is none; otherwise a whole number, which the API checks is 0-9999.
const BAD_POSITION = "Write the order as a whole number from 0 to 9999, or leave it empty.";
function positionOf(raw: string): number | null | undefined {
  if (raw === "") return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export async function createLocation(
  _: FormState,
  form: FormData,
): Promise<FormState> {
  const siteId = field(form, "site_id");
  const name = field(form, "name");
  const kind = field(form, "kind");
  const parentId = field(form, "parent_id");
  const rawPosition = field(form, "position");
  const values = { name, kind, parent_id: parentId, position: rawPosition };
  const position = positionOf(rawPosition);
  if (position === undefined) return { error: BAD_POSITION, values };

  const body: CreateLocationRequest = { name, kind: kind as LocationKind, parent_id: parentId || null, position };
  const result = await attempt(
    () => api<Location>(`${sitePath(siteId)}/locations`, { method: "POST", body }),
    values,
  );
  if (result?.ok) revalidatePath(`/sites/${siteId}`);
  return result;
}

// Renames and/or reorders a location: the PATCH takes name, position or
// both, and an empty order clears the position.
export async function updateLocation(
  _: FormState,
  form: FormData,
): Promise<FormState> {
  const siteId = field(form, "site_id");
  const locationId = field(form, "location_id");
  const name = field(form, "name");
  const rawPosition = field(form, "position");
  const values = { name, position: rawPosition };
  const position = positionOf(rawPosition);
  if (position === undefined) return { error: BAD_POSITION, values };

  const body: UpdateLocationRequest = { name, position };
  const result = await attempt(
    () =>
      api<Location>(`${sitePath(siteId)}/locations/${encodeURIComponent(locationId)}`, {
        method: "PATCH",
        body,
      }),
    values,
  );
  if (result?.ok) revalidatePath(`/sites/${siteId}`);
  return result;
}

export async function archiveLocation(
  _: FormState,
  form: FormData,
): Promise<FormState> {
  const siteId = field(form, "site_id");
  const locationId = field(form, "location_id");

  const result = await attempt(() =>
    api<void>(`${sitePath(siteId)}/locations/${encodeURIComponent(locationId)}`, {
      method: "DELETE",
    }),
  );
  if (result?.ok) revalidatePath(`/sites/${siteId}`);
  return result;
}

export async function removeSiteMember(
  _: FormState,
  form: FormData,
): Promise<FormState> {
  const siteId = field(form, "site_id");
  const userId = field(form, "user_id");

  const result = await attempt(() =>
    api<void>(`${sitePath(siteId)}/members/${encodeURIComponent(userId)}`, {
      method: "DELETE",
    }),
  );
  if (result?.ok) revalidatePath(`/sites/${siteId}`);
  return result;
}

// Puts someone on a site so a supervisor can see it (owners and SHE officers
// see every site anyway). The person is anyone in the organisation: an
// invitee who hasn't accepted yet already has the membership the API needs.
export async function addSiteMember(
  _: FormState,
  form: FormData,
): Promise<FormState> {
  const siteId = field(form, "site_id");
  const userId = field(form, "user_id");
  if (!userId) return { error: "Choose who to add." };

  const result = await attempt(() =>
    api<void>(`${sitePath(siteId)}/members/${encodeURIComponent(userId)}`, {
      method: "PUT",
    }),
  );
  if (result?.ok) revalidatePath(`/sites/${siteId}`);
  return result;
}
