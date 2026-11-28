// A regime's incident types.
//
// The API serves them only in the sync reference bundle
// (GET /v1/sync/sites/:siteId/reference, part incident_types,
// docs/api/sync.md), which the sync keeps on the phone for each site's
// regime. Until the first sync has run, the copy below stands in: the table
// in docs/api/incidents.md (also in web/src/lib/regime.ts), keyed by the
// regime code from GET /v1/sites/:siteId/checklists.

import { referencePart } from "./offline";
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

// [] for a regime with none and no copy here: the form then says so instead
// of offering another regime's types.
export function incidentTypes(siteId: string | undefined, regimeCode: string | undefined): IncidentTypeDef[] {
  const held = siteId ? referencePart(siteId, "incident_types") : undefined;
  if (Array.isArray(held)) return (held as IncidentType[]).map(({ key, label, reportable }) => ({ key, label, reportable }));
  return (regimeCode && BY_REGIME[regimeCode]) || [];
}
