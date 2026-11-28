// A regime's incident types.
//
// The API serves them in one place only: the sync reference bundle
// (GET /v1/sync/sites/:siteId/reference, part incident_types, docs/api/sync.md),
// fetched once per request. The table below is the copy of the one in
// docs/api/incidents.md, keyed by the regime code from
// GET /v1/sites/:siteId/checklists: used only when that call fails, so a page
// can still label an incident's types.

import "server-only";

import { ApiError } from "./api";
import { getReference } from "./data";
import type { IncidentType } from "./types";

export type IncidentTypeDef = { key: string; label: string; reportable: boolean };

const ZA_CONSTRUCTION_2014: IncidentTypeDef[] = [
  { key: "fatality", label: "Death", reportable: true },
  { key: "unconsciousness", label: "Person became unconscious", reportable: true },
  { key: "loss_of_limb", label: "Loss of a limb or part of a limb", reportable: true },
  { key: "injury_likely_fatal_or_permanent", label: "Injury or illness likely to cause death or a permanent physical defect", reportable: true },
  { key: "injury_14_days_unable_to_work", label: "Injury or illness likely to keep the person off work for at least 14 days", reportable: true },
  { key: "major_incident", label: "Major incident", reportable: true },
  { key: "dangerous_substance_spill", label: "Dangerous substance spilled, endangering health or safety", reportable: true },
  { key: "pressure_release", label: "Uncontrolled release of a substance under pressure, endangering health or safety", reportable: true },
  { key: "machinery_failure_flying_objects", label: "Machinery fractured or failed, causing flying, falling or uncontrolled moving objects", reportable: true },
  { key: "machinery_out_of_control", label: "Machinery ran out of control", reportable: true },
  { key: "medical_treatment", label: "Injury needing medical treatment beyond first aid", reportable: false },
  { key: "first_aid", label: "First aid only", reportable: false },
  { key: "near_miss", label: "Near miss", reportable: false },
  { key: "property_damage", label: "Property or equipment damage only", reportable: false },
];

const BY_REGIME: Record<string, IncidentTypeDef[]> = {
  za_construction_2014: ZA_CONSTRUCTION_2014,
};

// The site's regime's types, from the API. [] for a regime with none and no
// copy here: the form then says so instead of offering another regime's types.
export async function incidentTypes(siteId: string, regimeCode: string | undefined): Promise<IncidentTypeDef[]> {
  try {
    const ref = await getReference(siteId);
    const part = ref === "forbidden" ? undefined : ref.parts.incident_types;
    if (Array.isArray(part)) {
      return (part as IncidentType[]).map(({ key, label, reportable }) => ({ key, label, reportable }));
    }
  } catch (e) {
    // A redirect (signed out) isn't a failed call: let it through.
    if (!(e instanceof ApiError)) throw e;
    console.error("incident types: reference request failed", e);
  }
  return (regimeCode && BY_REGIME[regimeCode]) || [];
}
