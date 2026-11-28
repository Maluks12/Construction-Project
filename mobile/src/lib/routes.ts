// The writes a sync push may carry (docs/api/sync.md, "Push"), exactly as
// construction_db/internal/core/devicesync/routes.go (CorePushRoutes) and
// internal/editions/construction/sync.go list them. Only these can wait in
// the outbox; every other write needs signal.

type Route = { method: "PUT" | "POST"; pattern: string; label: string };

const C = "/v1/construction/sites/:id";

const ROUTES: Route[] = [
  { method: "PUT", pattern: "/v1/sites/:id/evidence/:evidenceId", label: "Photo" },
  { method: "PUT", pattern: "/v1/files/:fileId", label: "File" },
  { method: "PUT", pattern: "/v1/sites/:id/inspections/:inspectionId", label: "Inspection started" },
  { method: "PUT", pattern: "/v1/sites/:id/inspections/:inspectionId/items/:itemKey", label: "Inspection answer" },
  { method: "POST", pattern: "/v1/sites/:id/inspections/:inspectionId/complete", label: "Inspection completed" },
  { method: "POST", pattern: "/v1/sites/:id/inspections/:inspectionId/abandon", label: "Inspection abandoned" },
  { method: "PUT", pattern: "/v1/sites/:id/incidents/:incidentId/versions/:version", label: "Incident report" },
  { method: "PUT", pattern: "/v1/sites/:id/incidents/:incidentId/witness-statements/:statementId", label: "Witness statement" },
  { method: "PUT", pattern: "/v1/sites/:id/deadlines/:deadlineId/satisfactions/:satisfactionId", label: "Deadline met" },
  { method: "POST", pattern: "/v1/sites/:id/deadlines/:deadlineId/satisfactions/:satisfactionId/retract", label: "Deadline entry withdrawn" },
  { method: "PUT", pattern: "/v1/sites/:id/actions/:actionId", label: "Action raised" },
  { method: "PUT", pattern: "/v1/sites/:id/actions/:actionId/events/:eventId", label: "Action change" },
  { method: "PUT", pattern: "/v1/sites/:id/actions/:actionId/closeouts/:closeoutId", label: "Close-out" },
  { method: "PUT", pattern: "/v1/sites/:id/waivers/:waiverId", label: "Waiver" },
  { method: "POST", pattern: "/v1/sites/:id/waivers/:waiverId/retract", label: "Waiver withdrawn" },
  { method: "PUT", pattern: "/v1/sites/:id/toolbox-talks/:talkId", label: "Toolbox talk" },
  { method: "PUT", pattern: "/v1/sites/:id/toolbox-talks/:talkId/photos/:evidenceId", label: "Toolbox talk photo" },
  { method: "PUT", pattern: "/v1/sites/:id/toolbox-talks/:talkId/attendance/:attendanceId", label: "Toolbox signature" },
  { method: "POST", pattern: "/v1/sites/:id/toolbox-talks/:talkId/attendance/:attendanceId/retract", label: "Signature withdrawn" },
  { method: "PUT", pattern: "/v1/sites/:id/sign-ins/:signInId", label: "Site sign-in" },
  { method: "POST", pattern: "/v1/sites/:id/sign-ins/:signInId/sign-out", label: "Site sign-out" },
  { method: "POST", pattern: "/v1/sites/:id/sign-ins/:signInId/retract", label: "Sign-in withdrawn" },
  { method: "PUT", pattern: "/v1/sites/:id/sign-in-sheets/:date/:evidenceId", label: "Paper sign-in sheet" },
  { method: "PUT", pattern: "/v1/sites/:id/roster/:workerId", label: "Roster" },
  { method: "POST", pattern: "/v1/sites/:id/roster/:workerId/remove", label: "Roster removal" },
  { method: "PUT", pattern: "/v1/workers/:workerId", label: "Worker" },
  { method: "PUT", pattern: "/v1/workers/:workerId/competencies/:recordId", label: "Certificate" },
  { method: "POST", pattern: "/v1/workers/:workerId/competencies/:recordId/retract", label: "Certificate withdrawn" },
  { method: "PUT", pattern: "/v1/workers/:workerId/medicals/:recordId", label: "Medical" },
  { method: "POST", pattern: "/v1/workers/:workerId/medicals/:recordId/retract", label: "Medical withdrawn" },
  { method: "PUT", pattern: "/v1/vault/documents/:documentId", label: "Company document" },
  { method: "PUT", pattern: "/v1/vault/documents/:documentId/versions/:version", label: "Company document version" },
  { method: "POST", pattern: "/v1/vault/documents/:documentId/retract", label: "Company document withdrawn" },
  { method: "POST", pattern: "/v1/vault/documents/:documentId/versions/:version/retract", label: "Company document version withdrawn" },
  { method: "POST", pattern: "/v1/notifications/:notificationId/read", label: "Notification read" },
  { method: "PUT", pattern: `${C}/diary/:date/revisions/:revisionId`, label: "Site diary" },
  { method: "PUT", pattern: `${C}/diary/:date/addenda/:addendumId`, label: "Diary addendum" },
  { method: "PUT", pattern: `${C}/site-work/:workId/versions/:version`, label: "Site work" },
  { method: "PUT", pattern: `${C}/appointments/:appointmentId`, label: "Appointment" },
  { method: "POST", pattern: `${C}/appointments/:appointmentId/retract`, label: "Appointment withdrawn" },
  { method: "PUT", pattern: `${C}/safety-file/:documentId`, label: "H&S file document" },
  { method: "PUT", pattern: `${C}/safety-file/:documentId/versions/:version`, label: "H&S file document version" },
  { method: "POST", pattern: `${C}/safety-file/:documentId/retract`, label: "H&S file document withdrawn" },
  { method: "POST", pattern: `${C}/safety-file/:documentId/versions/:version/retract`, label: "H&S file document version withdrawn" },
];

export type Match = { pattern: string; label: string; params: Record<string, string> };

// The Go matcher (devicesync/dispatch.go): the same number of segments, and
// a ":name" segment matches any non-empty one. Params are decoded.
export function matchPattern(pattern: string, path: string): Record<string, string> | null {
  const ps = pattern.split("/");
  const xs = path.split("?")[0].split("/");
  if (ps.length !== xs.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < ps.length; i++) {
    if (ps[i].startsWith(":")) {
      if (xs[i] === "") return null;
      try {
        params[ps[i].slice(1)] = decodeURIComponent(xs[i]);
      } catch {
        params[ps[i].slice(1)] = xs[i];
      }
    } else if (ps[i] !== xs[i]) {
      return null;
    }
  }
  return params;
}

// The push route a write matches, or null: such a write can wait in the
// outbox.
export function pushRoute(method: string, path: string): Match | null {
  for (const r of ROUTES) {
    if (r.method !== method) continue;
    const params = matchPattern(r.pattern, path);
    if (params) return { pattern: r.pattern, label: r.label, params };
  }
  return null;
}

// What the batch accepts in a path (devicesync cleanPath): anything else
// goes to its own endpoint instead, one request.
export function batchable(path: string) {
  if (!path.startsWith("/v1/") || /[%?#\\ ]/.test(path)) return false;
  if (/[\x00-\x1f\x7f]/.test(path)) return false;
  return path
    .slice(1)
    .split("/")
    .every((s) => s !== "" && s !== "." && s !== "..");
}

// The site a path belongs to, if any.
export function siteOf(path: string): string | null {
  const m = /^\/v1\/(?:construction\/)?sites\/([^/?]+)/.exec(path);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}
