# Worker register API

For the dashboard and the mobile app: the organisation's workers, their
competencies (certificates, licences, training, registrations) and medical
fitness, the links from toolbox signatures to workers, and the regime type
lists. The backend keeps this file true: `TestAPIDoc` (in
`construction_db/internal/core/workers`) fails if the types below stop
matching the Go code, or if an error text the handlers send isn't quoted
here.

All endpoints need `Authorization: Bearer <access token>`. Errors are
`{"error": "<message>"}`; a problem with one field is `FieldProblem`
(`{"error": "...", "field": "..."}`).

Roles: owner, SHE officer and supervisor; others get 403 `"forbidden"`. The
register belongs to the organisation, not a site, so supervisors see all of
it: they sign people in. Editing a worker, retracting a record and linking a
signature by hand are for owners and SHE officers.

## How the register works

- **A worker** is a name, an optional firm and clock number, a trade and
  `active`. There's no ID number, photo or biometrics (POPIA; Rev 4 asks for
  an encrypted ID number, which SiteProof doesn't store).
- **One person, one entry.** Name, firm and clock number together identify a
  worker: case and spacing don't count, exactly as at a toolbox talk. A
  second worker with the same three is 409 `IdentityClash`, naming the one
  already there. Two people with the same name are told apart by firm or
  clock number.
- **Types come from a regime**, which each record names (`regime_code`):
  `GET /v1/regimes` lists the regimes, and `GET /v1/regimes/:code/types`
  gives their competency, appointment and document types, the medical rule
  and the reminder lead times. Each type says whether it has an expiry
  (`required`, `optional`, `none`). An appointment type with `required:
  true` is expected on every site (M12): the compliance summary shows a
  site without a live appointee, with the type's `required_note` saying when
  it may not apply.
- **Competencies** have a type, an issue date, an expiry as the type says,
  an optional number and issuer, and a certificate: a verified `competency`
  file (files.md). A supervisor can capture one on site.
- **Medical certificates of fitness** hold only the outcome (`fit`,
  `fit_with_restrictions`, `unfit`), the examination and expiry dates, an
  optional practice number and the certificate (a `medical` file).
  - They hold no findings, diagnoses or restrictions.
  - Everyone above sees the outcome and dates.
  - The certificate itself opens only for an owner or SHE officer, and every
    view is logged. A supervisor can capture it but not read it back
    (decided 18 Nov: inspectors and principal contractors ask for the
    certificate itself, so it is kept, behind that rule).
  - The regime proposes an expiry (`default_validity_months`, 12 for
    construction); the date on the certificate wins.
- **Nothing is overwritten.**
  - **A renewal** is a new record with `supersedes_id` set to the old one:
    the same worker (and, for competencies, the same type). The old record
    shows `superseded`. A record has at most one renewal; if a renewal is
    retracted, another can take its place.
  - **A mistake** is retracted by an owner or SHE officer, with a reason. It
    stays, marked `retracted`.
- **State:** `retracted`, `superseded`, then from the expiry date in the
  regime's time zone: `expired`, `expiring` (within the regime's first
  reminder lead time, 30 days for construction) or `valid`.
- **Toolbox signatures** (toolbox.md) show `worker_id`:
  - the worker the signature is linked to; or
  - the register worker with the same name, firm and clock number; or
  - null.

  A signature is linked automatically when it is given with the same three
  as a register worker. An owner or SHE officer can link one by hand, or
  unlink it ("different person"). The signature itself never changes.
- **Ids come from the device**: `PUT` with a UUID; an identical repeat
  answers 200.

## Endpoints

### `GET /v1/regimes` — the loaded regimes

`{"regimes": [RegimeSummary]}`.

### `GET /v1/regimes/:code/types` — a regime's types

`RegimeTypes`. 404 `"regime not found"`.

### `GET /v1/workers?active=&q=&limit=` — the register

`{"workers": [Worker]}`, by name. `active` is `true` or `false`; `q` searches
name, firm and clock number; `limit` 1–500, default 200. 400 `"active filter must be true or false"`, `"limit must be 1-500"`.

### `PUT /v1/workers/:workerId` — add or edit a worker

Body: `WorkerRequest` (`active` defaults to true).

An edit may name the copy it was made from (SYNC conflict rule):
`base_updated_at` is the worker's `updated_at` as last read, or its
`created_at` if `updated_at` was null. If the worker changed since, the edit
is refused with 409 `WorkerChanged` carrying the worker as stored; show both
and let the person edit again. Without `base_updated_at` the last edit wins,
as before. The same body again is still 200, whatever `base_updated_at` says.

| Status | When |
|---|---|
| 201 | Added. `Worker` |
| 200 | Edited, or the same again |
| 400 | `"worker id must be a UUID"`; `FieldProblem` with `"name must be 1-200 characters"`, `"firm must be 1-200 characters"`, `"clock_number must be 1-50 characters"`, `"trade must be 1-100 characters"` |
| 403 | `"only an owner or SHE officer can edit a worker"` |
| 409 | `IdentityClash`: `"a worker with this name, firm and clock number is already on the register"` with `worker_id`; `"id already used with different details"`; `WorkerChanged`: `"worker changed since base_updated_at; get it and edit again"` with `current` |

### `GET /v1/workers/:workerId` — a worker with every record

`WorkerDetail`: competencies and medicals, renewals and retractions
included, oldest first, each with `state`. 404 `"worker not found"`.

### `PUT /v1/workers/:workerId/competencies/:recordId` — record a competency

Body: `CompetencyRequest`. Owner, SHE officer, supervisor.

| Status | When |
|---|---|
| 201 | Recorded. `Competency` |
| 200 | The same again |
| 400 | `"record id must be a UUID"`; `FieldProblem` with `"regime_code is not a loaded regime"`, `"type_key is not a competency type of that regime"`, `"number must be 1-100 characters"`, `"issuer must be 1-200 characters"`, `"issued_on must be YYYY-MM-DD"`, `"expires_on must be YYYY-MM-DD, not before the issue or examination date"`, `"expires_on is required for this type"`, `"this type has no expiry; leave expires_on out"`, `"file_id must be a UUID"`, `"supersedes_id must be a UUID"`, `"client_recorded_at is required"`, `"client_recorded_at is in the future; check the device clock"`, `"device_id must be 1-200 bytes"`; `"supersedes_id must be a live record of the same worker (and type)"`; the file's (files.md) |
| 404 | `"worker not found"` |
| 409 | `"id already used with different details"`; `"that record already has a renewal"`; `"file already attached to another record"`; `"file not verified yet"` |

### `PUT /v1/workers/:workerId/medicals/:recordId` — record a medical

Body: `MedicalRequest`. As competencies, with `FieldProblem`s
`"outcome must be fit, fit_with_restrictions or unfit"`, `"examined_on must be YYYY-MM-DD"` and `"practice_number must be 1-30 letters, digits, spaces, dots, slashes or dashes"`. The response is the `Medical`.

### `POST /v1/workers/:workerId/{competencies|medicals}/:recordId/retract` — retract

Body: `RetractRequest`. Owner or SHE officer. 201 retracted, 200 the same
again; 400 `"reason must be 1-500 characters"`; 403 `"only an owner or SHE officer can retract a record"`; 404 `"record not found"`; 409 `"record already retracted with another reason"`.

### `POST /v1/workers/:workerId/{competencies|medicals}/:recordId/view` — open the certificate

`ViewURL` (files.md), valid 60 seconds, after logging the view. A medical
certificate: owner or SHE officer only (403 `"only an owner or SHE officer
can open a medical certificate"`). 404 `"record not found"`.

### `PUT /v1/sites/:siteId/toolbox-talks/:talkId/attendance/:attendanceId/worker` — link a signature

Body: `LinkRequest`. Owner or SHE officer. 201 linked (`Link`), 200 already
linked to that worker; 403 `"only an owner or SHE officer can link or unlink a signature"`; 404 `"site not found"`, `"attendance not found"`, `"worker not
found"`; 409 `"signature already linked to a worker; unlink it first"`.

### `POST /v1/sites/:siteId/toolbox-talks/:talkId/attendance/:attendanceId/worker/unlink` — unlink

Body: `UnlinkRequest`. Owner or SHE officer. 200 with the `Link`, unlinked;
400 `"reason must be 1-500 characters"`; 409 `"signature is not linked to a worker"`.

## Importing the register from a spreadsheet (ONBOARD)

### `PUT /v1/worker-imports/:importId?dry_run=` — add many workers, all or nothing

For the dashboard's first-run set-up: an owner or SHE officer uploads the
worker register as a CSV file. Either every row becomes a worker, or none
does. Supervisors and other roles get 403 `"forbidden"`.

- **The body is the file itself**, with `Content-Type: text/csv` or
  `application/vnd.ms-excel` (what Windows with Excel reports for a .csv),
  at most 1 MiB (about 10,000 rows; over it, 413 below) and 5,000 workers.
  Any other type is 415 `"send the file as text/csv"`. Set the header
  yourself rather than sending the browser's `File.type`, which is empty or
  another type on some machines. A real Excel workbook (.xls, .xlsx) is
  refused: save it as CSV.
- **The file, as Excel saves it:**
  - "CSV UTF-8" (with or without its byte-order mark), or plain "CSV",
    which South African Excel saves in Windows-1252. That's decoded, so
    names like Gërhard or Bouwerk Mé come through, and the answer's
    `encoding` says which was read. When it says `windows-1252`, show
    "read as Windows-1252: check the names" with the dry run's rows.
  - CRLF or LF line ends.
  - Comma or semicolon between cells (Excel uses a semicolon where the
    decimal separator is a comma): whichever the header line has more of.
    `separator` says which.
  - Cells in double quotes may hold the separator, or `""` for a quote.
- **The header row** names the columns, in any order and any letter case,
  extra spaces and dots ignored:

  | Column | Also accepted |
  |---|---|
  | `name` (required) | full name, names, worker, worker name |
  | `firm` | company, employer, contractor, subcontractor |
  | `clock_number` | clock no, clock num, clock, employee number, employee no, staff number, staff no |
  | `trade` | occupation, job title |

  A column with an empty header is ignored; any other column is refused
  (400 with `column`). No ID numbers (M11).
- **Rows.** Blank rows (Excel's trailing `;;;`) are skipped. A row's
  number is the line it starts on, the header being row 1: the same as
  Excel's row number unless a cell above holds a line break. Each row is
  checked as `PUT /v1/workers/:id` checks a worker, and against the rest of
  the file and the register (the same name, firm and clock number as another
  row, or as a worker already on the register).
- **Dates.** The file has none: certificates and medicals need their
  documents, so they go in through the bulk documents (`onboarding.md`).
  If a date column is ever added, it takes `YYYY-MM-DD` or `DD/MM/YYYY`
  only, never `MM/DD`.
- **`dry_run=true`** checks everything and writes nothing: 200 with the
  rows as read and every problem. Use it to show the file before importing.
- **The import id** is the dashboard's (a UUID v4 per file chosen). Sending
  the same file again under it, after a lost answer, is 200 with the first
  result; another file under it is 409.
- Imports are online only: not in a sync push.

| Status | When |
|---|---|
| 201 | Imported: `ImportResult`, every row with its `worker_id` |
| 200 | A dry run (`ImportResult`, `problems` possibly not empty, no `worker_id`s), or the same file again under the same id |
| 400 | The file has row problems: `ImportResult` with `error` `"the file has problems; nothing was imported"` and every problem in `problems`; nothing is written |
| 400 | The whole file (`ImportFileProblem`): `"the file is empty"`, `"the file has characters that aren't text; save it from Excel as CSV UTF-8"`, `"the header needs a name column"`, `"the header has a column that isn't name, firm, clock_number or trade"` (with `column`), `"the header names a column twice"` (with `column`), `"the file isn't valid CSV: check the quotes in this row"` (with `row`), `"the file has no workers under its header"`, `"at most 5000 workers per import; split the file"` |
| 400 | `"import id must be a UUID"`, `"dry_run must be true or false"` |
| 403 | `"forbidden"` |
| 409 | `"import id already used with a different file"`; `"the register changed while importing; send the file again"` (someone added one of these people at that moment; send it again to see which) |
| 415 | `"send the file as text/csv"` (a type other than `text/csv` or `application/vnd.ms-excel`) |

A row's problems (`problems`, sorted by row) are a `field` (`name`,
`firm`, `clock_number`, `trade`, or `""` for the row as a whole) and the
same texts as `PUT /v1/workers/:id` (above), plus:

- `"same name, firm and clock number as row N"`, N the earlier row;
- `"a worker with this name, firm and clock number is already on the register"`;
- `"this row has more cells than the header has columns"`.

## Across the API

- 400 `"text must not contain NUL characters"`: a NUL character (`\u0000`) anywhere in the JSON body (any value or key, however nested), the query string or the path, on every endpoint, checked before the token (REG4 review). Postgres text can't store one.
- 413 `"request body too large; at most 1 MiB"`: on every endpoint, checked before the token (SYNC review).
- **429 `"too many requests, try again later"`** with a `Retry-After` header
  (seconds), on uploads and file views only (declare, batch, complete and
  every `…/view`): one user may make 1,500 of them in 10 minutes, evidence,
  files, worker records, documents and appointments counted together
  (DEPLOY). Wait that many seconds before sending any of them again.
- **503 `"server busy, try again"`** with a `Retry-After` header (seconds):
  the request ran out of time, or waited over 5 seconds for a record another
  request was changing. Retry after that many seconds.
- 401 `"authorization header required"`, `"invalid authorization header
  format"` or `"unauthorized"`.
- 400 with the JSON decoder's own text: a body that isn't valid JSON.
- 500 `"internal error"`.

## Types for `web/src/lib/types.ts`

Times are RFC 3339 strings in UTC; `_on` fields are dates (`YYYY-MM-DD`).
Ids are UUIDs. In requests, a field typed `| null` may also be left out.

<!-- types -->
```ts
export type RecordState = "valid" | "expiring" | "expired" | "superseded" | "retracted";

export type MedicalOutcome = "fit" | "fit_with_restrictions" | "unfit";

export type SignInWarning = "no_valid_medical" | "medical_unfit" | "competency_expired";

export interface WorkerRequest {
  name: string;
  firm?: string | null;
  clock_number?: string | null;
  trade?: string | null;
  active?: boolean | null;
  base_updated_at?: string | null;
}

export interface WorkerChanged {
  error: string;
  current: Worker;
}

export interface Worker {
  id: string;
  name: string;
  firm: string | null;
  clock_number: string | null;
  trade: string | null;
  active: boolean;
  created_by: string;
  created_at: string;
  updated_by: string | null;
  updated_at: string | null;
}

export interface WorkerList {
  workers: Worker[];
}

export interface WorkerDetail {
  id: string;
  name: string;
  firm: string | null;
  clock_number: string | null;
  trade: string | null;
  active: boolean;
  created_by: string;
  created_at: string;
  updated_by: string | null;
  updated_at: string | null;
  competencies: Competency[];
  medicals: Medical[];
}

export interface CompetencyRequest {
  regime_code: string;
  type_key: string;
  number?: string | null;
  issuer?: string | null;
  issued_on: string;
  expires_on?: string | null;
  file_id: string;
  supersedes_id?: string | null;
  client_recorded_at: string;
  device_id?: string | null;
}

export interface MedicalRequest {
  regime_code: string;
  outcome: MedicalOutcome;
  examined_on: string;
  expires_on: string;
  practice_number?: string | null;
  file_id: string;
  supersedes_id?: string | null;
  client_recorded_at: string;
  device_id?: string | null;
}

export interface Competency {
  id: string;
  worker_id: string;
  regime_code: string;
  file_id: string;
  supersedes_id: string | null;
  superseded_by: string | null;
  recorded_by: string;
  client_recorded_at: string;
  recorded_at: string;
  device_id: string | null;
  retraction: Retraction | null;
  state: RecordState;
  type_key: string;
  number: string | null;
  issuer: string | null;
  issued_on: string;
  expires_on: string | null;
}

export interface Medical {
  id: string;
  worker_id: string;
  regime_code: string;
  file_id: string;
  supersedes_id: string | null;
  superseded_by: string | null;
  recorded_by: string;
  client_recorded_at: string;
  recorded_at: string;
  device_id: string | null;
  retraction: Retraction | null;
  state: RecordState;
  outcome: MedicalOutcome;
  examined_on: string;
  expires_on: string;
  practice_number: string | null;
}

export interface Retraction {
  reason: string;
  retracted_by: string;
  retracted_at: string;
}

export interface RetractRequest {
  reason: string;
}

export interface LinkRequest {
  worker_id: string;
}

export interface UnlinkRequest {
  reason: string;
}

export interface Link {
  id: string;
  attendance_id: string;
  worker_id: string;
  method: "auto" | "manual";
  linked_by: string;
  linked_at: string;
  unlinked_by: string | null;
  unlinked_at: string | null;
  unlink_reason: string | null;
}

export interface RegimeSummary {
  code: string;
  name: string;
  edition: string;
  jurisdiction: string;
}

export interface RegimeList {
  regimes: RegimeSummary[];
}

export interface CompetencyType {
  key: string;
  label: string;
  kind: "certificate" | "licence" | "training" | "registration";
  expiry: "required" | "optional" | "none";
  source_ref: string;
}

export interface AppointmentType {
  key: string;
  label: string;
  expiry: "required" | "optional" | "none";
  required: boolean;
  required_note: string;
  source_ref: string;
}

export interface MedicalRule {
  default_validity_months: number;
  source_ref: string;
}

export interface DocumentType {
  key: string;
  label: string;
  scope: "org" | "site";
  required: boolean;
  expiry: "required" | "optional" | "none";
  issuers: string[];
  source_ref: string;
}

export interface Reminders {
  worker_expiry_days: number[];
  company_document_days: number[];
  deadline_days_before: number[];
  notification_days_before: number[];
  action_escalation_days: number[];
  verification_stalled_days: number;
  roster_lapse_days: number;
  source_ref: string;
}

export interface RegimeTypes {
  regime_code: string;
  competency_types: CompetencyType[];
  appointment_types: AppointmentType[];
  medical: MedicalRule;
  document_types: DocumentType[];
  reminders: Reminders;
}

export interface FieldProblem {
  error: string;
  field: string;
}

export interface IdentityClash {
  error: string;
  worker_id: string;
}

export type ImportEncoding = "utf-8" | "windows-1252";

export interface ImportRow {
  row: number;
  worker_id: string | null;
  name: string;
  firm: string | null;
  clock_number: string | null;
  trade: string | null;
}

export interface RowProblem {
  row: number;
  field: string;
  error: string;
}

export interface ImportResult {
  import_id: string;
  dry_run: boolean;
  encoding: ImportEncoding;
  separator: "," | ";";
  columns: ("name" | "firm" | "clock_number" | "trade")[];
  row_count: number;
  rows: ImportRow[];
  problems: RowProblem[];
  error?: string;
}

export interface ImportFileProblem {
  error: string;
  column: string | null;
  row: number | null;
}
```
