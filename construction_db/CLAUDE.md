# Backend: Go API

Read `../CLAUDE.md` first (shared rules and the API contract with `web/`).
Run everything from `construction_db/`; the Go module lives here, not at the
repo root.

Known risks:
- **Local dev only:** `docker-compose.yml`'s API still connects as the
  `POSTGRES_USER` superuser and drops privilege with `SET ROLE
  siteproof_app`, which SQL could `RESET`. Production and the tests log in
  as `siteproof_app` itself (DEPLOY D2), and production refuses to start
  on a privileged session (`database.CheckUnprivileged`).
- Resolved in DEPLOY: `users` has RLS (000058).

**The database in production is Amazon RDS** (PostgreSQL 16). Its master
user owns the schema and runs the migrations (`cmd/migrate`). It is
`rds_superuser` but NOSUPERUSER and has no BYPASSRLS. So:
- **RLS is enabled, never forced** (000057). The owner bypasses it as owner,
  which is what the SECURITY DEFINER functions rely on. `siteproof_app` owns
  nothing, so RLS binds it. A new table: `ENABLE ROW LEVEL SECURITY`, never
  `FORCE`. `TestRLSCoverage` fails on a forced table.
- **The tests run like RDS:** `dbtest` applies every migration as
  `siteproof_owner` (NOSUPERUSER, CREATEROLE, CREATEDB, pg_monitor;
  `dbtest/initdb.sh`), and the app pool logs in as `siteproof_app`.
- **No superuser-only statements in migrations.** `pg_control_*` and
  `pg_stat_activity` need `pg_monitor` on the owner; `migrate preflight`
  checks it.

Known spec issues:
- Rev 4 §2.1 says the hash chain is per project; everywhere else says per
  site. Use **per site**.
- The chain is ordered by server receipt, so concurrent offline uploads need a
  per-site chain-head lock or the chain forks.
- Rev 4 §2.1's chain formula has four fields and leaves the device timestamp,
  GPS, uploader and device unsealed, although Rev 4 presents dual timestamps
  as integrity evidence. We append a fifth field, `metadata_hash` (decided
  2 Nov 2026). Rev 4's four fields keep their order, so it's an extension,
  not a replacement. Corrections are new records, never edits to sealed
  fields.
- Phase 1 is about 105 features; section 6.D's "if it must shrink" list is the
  realistic scope.
- Rev 4 §1.4 keeps regime content in `regime_*` database tables. We embed
  JSON in the binary instead (`internal/regimes/data/`): it is reviewed in
  git and validated by tests, but a regulatory change needs a redeploy.
- The column lists in Rev 4 §1.4 are shifted down one row (deadline columns
  are printed against `regime_document_types`, and so on). Read correctly:
  deadline rule = `rule_code, period, unit, basis, source_ref`; vocabulary =
  `term_key, label`; incident taxonomy = `code, label, reportable,
  report_rule_code`.
- Four statements in Rev 4 contradict the law (the fourth, the reg 3
  permit threshold, is under Found in REG4). The quotes and sources are in
  `internal/regimes/SOURCES_za_construction_2014.md`:
  - §3.2: Reg 4 is not "for all other work". It applies only to excavation,
    work at height, demolition, explosives, or a single-storey dwelling for
    the client.
  - §3.5: the s24 notice goes on WCL1/WCL2 (GAR 8(1)(a)), not "Annexure 1".
    Annexure 1 is the GAR 9 incident record.
  - §3.5: late COIDA reporting is no longer "an offence". Since 1 Apr 2026,
    s39(6) and (8) impose administrative penalties instead.
- Found in M7 (Nov 2026):
  - **Access log phase.** Rev 3 A.9 makes the evidence access log P2;
    Rev 4 §2.1 and A.2 make it P1. We follow Rev 4.
  - **Records before photos versus photo on fail.** Rev 4 §2.2 sends
    records before photos, while §2.4 makes a photo mandatory on a fail.
    Resolved: answers sync before photos; only completion waits for
    verified photos. The phone keeps "complete" queued until then.
  - **No severity scale.** Rev 4 §2.5 gives corrective actions a severity
    with no scale; Rev 3 put a severity on each template item. We use a
    fixed core scale with one-sentence definitions (Finding severity,
    below). A practitioner has yet to review the wording.
  - **No finding entity.** Rev 4 goes from a failed item straight to "can
    raise a corrective action"; Rev 3 says every fail generates one.
    BUILD_PLAN adds findings in between. M9 decides whether every finding
    needs an action.
  - **Naming.** Rev 4 §5.3 says `checklist_instances` and `responses`;
    BUILD_PLAN says inspections. The tables are `inspection*`, in package
    `internal/core/checklists` (Rev 4 §5.2).
  - **Template versions.** Rev 4 promises a 2027 checklist reproducible in
    2030. Satisfied: versions are append-only in the data and locked by
    hash, and each inspection copies its wording.
  - **Off-instance audit log.** Rev 4 §2.13 wants the audit log shipped
    off-instance. The access log is append-only against every role, but a
    superuser could still drop its trigger. Shipping it off-instance is
    DEPLOY/P2 work, like the chain anchor.
  - **Rev 4 §2.4 items not built in M7** (not in BUILD_PLAN):
    - reference photos per item;
    - scheduling and cadence enforcement;
    - organisation-specific templates and the custom builder (A.5, P1);
    - housekeeping "scored by zone" (§3.3);
    - response types other than pass/fail/N-A.
- Found in M8 (Nov 2026):
  - **Several incident types per version.** Rev 4 §5.3 gives `incidents` one
    `taxonomy_code`. One event can fall under several paragraphs of OHSA
    s24(1), e.g. a pressure release (s24(1)(c)(ii), forthwith notice only)
    that knocks someone unconscious (s24(1)(a), which also needs the 7-day
    written notice). A single type would drop a statutory clock when the
    wrong one is picked. So a version carries `taxonomy_codes` (one or
    more), and its clocks are the union of their rules (decided 15 Nov).
  - **Typed deadline subjects.** Rev 4 §5.3's `deadlines (subject_type,
    subject_id, ...)` can't have a foreign key. `deadlines` has one nullable
    foreign-key column per subject (`incident_id` now; site work and IOD
    claims later) with exactly one set.
  - **Counting days.** No source in the regime says how "within seven days"
    counts. Interpretation Act s4 does, and extends a last day on a Sunday or
    public holiday. We store both: `due` (no extension, used for alerts) and
    `legal_latest` (with s4). See `SOURCES_za_construction_2014.md`.
  - **Reg 4 has no task.** Rev 4's construction pack makes "Regulation 4
    notification" P1, but BUILD_PLAN had no task for it; one is now
    proposed there.
- Found in M9 (Nov 2026):
  - **Every fail: generates, or can raise?** Rev 3 §2.3.2: "Every fail
    generates a corrective action". Rev 4 §2.4: "Every fail can raise a
    corrective action". Resolved by D1: raising is a person's choice, but
    a finding with no action and no waiver is unactioned and counted.
  - **No severity scale for actions.** Rev 4 §2.5 gives an action a
    "severity" with no scale. Actions use the finding severity scale; a
    finding's action takes the finding's, an incident's raiser picks one.
  - **One action per response.** Rev 3 §2.3.1's schema has
    `checklist_responses.corrective_action_id`. We allow several actions per
    finding, each pointing at its source.
  - **"Before and after photographs"** (Rev 4 §2.5): the before photo is
    the source's own (the fail photo or the incident's), not a separate
    upload; a close-out refuses those.
  - **Shifted rows in Rev 4 A.5**, as in §1.4: the "Corrective action
    register" row reads "Versioned". Read correctly: "Owner, due date,
    before/after photos, verification".
  - **Escalation isn't in M9.** Rev 3's "Open-items ageing: visible ageing
    and escalation of overdue actions" and Rev 4 A.4's "Escalation up the
    role hierarchy" are P1. M9 exposes `state=overdue` and
    `awaiting_since`; escalating is M11 worker work (added to its task).
  - **One table in §5.3.** Rev 4 §5.3 has one `corrective_actions` table.
    Append-only history needs events, close-outs and waivers beside it.
  - **Root cause is P2** (Rev 4 A.6 "Investigation workflow"). Incident
    actions don't model it, and an action doesn't satisfy GAR 9(2)'s
    investigation deadline.
  - **No law found for action deadlines.** Nothing in the regime's quoted
    sources sets them, so the severity defaults are a product choice, like
    the severity wording, and need the same practitioner review. Not
    researched beyond `SOURCES_za_construction_2014.md`.
- Found in M10 (Nov 2026):
  - **The diary is edition code.** Rev 4 §5.2 lists `/diary` under
    `/editions/construction`, so its endpoints are the first under
    `/v1/construction` (D4). Toolbox talks are core: both editions have them,
    with talk topics from each regime.
  - **Lock point.** Rev 3 A.8 locks the diary only "once linked to a
    submitted claim", and the Domain Reference agrees: "Once a diary entry is
    linked to a submitted claim, it should become read-only, with amendments
    recorded as separate, dated addenda". We close it at midnight (D6),
    which is stricter.
  - **Signature versus biometrics.** Rev 3 §2.3.4: "attendance by scan or
    signature"; Rev 4 §2.10: "Rule 1 -- no biometrics. Ever." A drawn
    signature captured with its stroke dynamics is behavioural
    characterisation (POPIA s1, quoted in SOURCES), so a signature is a tap
    (D2).
  - **Content library.** Rev 3: "Ships with a content library -- foremen will
    not write safety content"; Rev 4 6.B: "Construction toolbox talk
    content, P1, Activity and season based". M10 ships topic titles with
    sources only; the library is a proposed task (BUILD_PLAN, TALKS).
  - **Shifted rows in Rev 3 A.8**, as in Rev 4 §1.4 and A.5. Read correctly,
    e.g. "Weather with effect: Activities stopped, hours lost, critical path,
    delayed effect"; "Plant working vs standing: Recoverable standing time".
  - **Fields added by D10**, each optional:
    - Rev 4 §3.9: "Weather recorded by effect (activities stopped, hours
      lost, critical path, delayed effect), labour by trade and
      subcontractor, plant working versus standing, materials expected but
      not received";
    - Rev 3 §2.3.4: "Topic, presenter, duration, attendance by scan or
      signature, photograph";
    - Domain Reference §2.5: "Delayed-effect flag: Captures the 'ground was
      still wet on Tuesday from Sunday's rain' case, which is where most
      claims are lost";
    - Domain Reference §2.6: "Standing time on hired plant is a recoverable
      cost";
    - Domain Reference §2.7: "Deliveries expected but not received (a delay
      ground in its own right)".
  - **Not built in M10** (Rev 3 A.8, Domain Reference §2.7):
    - temperature and wind readings;
    - materials delivered with a delivery-note photo;
    - work completed by area;
    - drawings and revisions received;
    - missing-day detection;
    - diary reminders;
    - signature and countersignature;
    - the rainfall baseline;
    - two-tier escalation (phone UI).
  - **Records before photos.** Rev 4 §2.2 sends records before photos. A
    diary revision with photos waits for them, inside the 48-hour grace; if
    that passes, the photos go on an addendum.
  - **Law:** nothing found in Rev 4 on talks or the diary that contradicts
    it. A site diary is a contractual record (JBCC), not a statutory one.
    Not researched beyond the three documents.
- Found in M11 (Nov 2026):
  - **ID numbers.** Rev 4 §2.7 ("Worker register with encrypted ID
    number") and §5.3 (`workers.id_number_enc`) store an ID number; R3
    §2.9.4 too. We store none (M10 D1, M11 brief): a worker is a name,
    optional firm and clock number, and trade.
  - **Medical certificates (decided 18 Nov).** Rev 4 §3.4: "Status only,
    never contents"; §2.12 lets a SHE officer see health documents only
    "with the claims-handler capability". We store the certificate itself,
    readable only by an owner or SHE officer, every view logged; a
    supervisor can capture it but not read it back. Reason: inspectors and
    principal contractors ask for the certificate. Everything else follows
    R3 §2.9.4: outcome, dates and practice number, "Not findings, diagnoses
    or restrictions". The change is also recorded in SOURCES and the M11
    handover.
  - **To check against the law in 11.1, not assumed:** Rev 4 §3.4's
    "Regulation 7(8)" and "valid for one year" for the medical certificate,
    and "tax" in the vault (the spec never names the document; SARS's
    current instrument is to be confirmed).
  - **Where things live.** Rev 4 §5.2 puts `/workers /attendance /vault
    /notifications` in core and `/safetyfile /appointments` under
    `editions/construction`. Rev 4 §5.3's `attendance_events` (direction
    in/out) becomes sign-ins with an optional sign-out (D12); its
    `worker_site_clearance` (induction, clearance) is not built.
  - **"Clock-in block"** (Rev 4 §2.7, P1, "when a required credential,
    medical or induction has lapsed"): a sign-in is never refused, it
    carries warnings (D18). A gate record must be complete.
  - **Expiry alerts.** Rev 4 §2.8 and A.8 give 60, 30 and 7 days for the
    vault only; nothing in the spec sets lead times for competencies,
    medicals or appointments. Ours are product defaults (D25).
  - **Shifted rows** again: Rev 4 A.3–A.5, 6.B (second half) and 6.C; Rev 3
    A.3, A.5 and A.8; the Domain Reference §3.6 and §4.1. Read in order,
    e.g. `regime_document_types (regime_id, doc_type, default_issuer,
    validity_days)`. Rev 4 §5.3 is aligned correctly.
- Found in M12 (Nov 2026):
  - **§6.D is a totals table**, not a list: P1 shared core 85, construction
    20. Counting A.1–A.10 and 6.B's rows in order gives exactly those
    totals; the checkpoint table in BUILD_PLAN (M12) has one row per line.
  - **The evidence export pack is P2** in Rev 4 A.2 ("Hash manifest and
    chain verification"), but A.10's report engine and asynchronous
    large-pack generation are P1, and the chain needs an external record
    (CHAIN.md). M12 builds it.
  - **JBCC and PC are P2 in 6.B** (contract form, delay claims register, PC
    compliance rollup), yet BUILD_PLAN schedules them before v1. Not a cut:
    a point for the next forecast decision.
  - **Health documents:** Rev 4 §2.12 gives them to the claims-handler
    capability alone; M11 (18 Nov) and M12 D8 give medical certificates and
    injury details to owners and SHE officers. Awaits the role matrix.
  - **Inspector order** (Rev 3 §2.3.10) names method statements, s37(2)
    agreements, inductions, the PPE register and emergency procedures,
    which aren't built (gap tasks G3, G5, G15); the pack has every section
    that exists, in that order.
  - **Required appointments:** reg 8(1) binds the principal contractor and
    reg 8(7) the construction manager; neither binds every organisation on a
    site (SOURCES, M12 D4).
- Found in REG4 (Nov 2026):
  - **Reg 4 binds "a contractor"**, not the principal contractor Rev 4 and
    the brief assumed. It also excludes "work contemplated in regulation
    3(1)", and reg 2(2) takes the single-storey dwelling out of reg 3
    (quoted in SOURCES).
  - **Rev 4 §3.2's "above R40m"** was GN 641 of 2015's phase. GN 850 of
    2018 repealed it: 365 days and 3600 person-days, or CIDB grade 7–9. Its
    current status wasn't confirmed against the Gazette.
  - **"At least 7 days before"** is counted in clear days: our reading, no
    court ruling found (D1).
  - **Not modelled:** reg 3(7), no work before the permit is issued.

## Commands

```
docker compose up -d db minio           # start Postgres 16 and MinIO (S3) on :9000
docker compose run --rm storage-init    # once: create the Object Lock evidence bucket
docker compose run --rm migrate up      # apply migrations
docker compose up -d --build api        # build and run the API on :8080
gofmt -l .                              # must print nothing (CI fails otherwise)
go vet ./...
go test ./...                           # needs Docker Desktop running (testcontainers)
go test -p 4 ./...                      # locally on Windows: at most 4 packages at once
SITEPROOF_TEST_SAST=00:30 go test -run "$DATE_TESTS" ./internal/app/   # as if at 00:30 SAST (below)
SITEPROOF_TEST_SAST=23:30 go test -run "$DATE_TESTS" ./internal/app/   # and at 23:30 (M12)
go run ./cmd/migrate preflight          # DATABASE_URL = the owner's: can this server run the schema?
go run ./cmd/migrate up                 # embedded migrations, then siteproof_app's password (APP_DB_PASSWORD)
go run ./cmd/restorecheck               # DATABASE_URL = a restored copy's owner: JSON report, exit 1 on a problem
```

Production deploys and the restore drill are in `deploy/RUNBOOK.md` and
`deploy/RESTORE.md`.

On Windows, run the tests locally with `-p 4`. Several packages each start
their own Postgres (and MinIO) containers. With every package at once,
Docker Desktop intermittently fails to start a container ("rootless Docker
is not supported on Windows", which really means it couldn't connect), or
stalls until requests time out. CI keeps the default. `dbtest.Start` and
`storagetest.Start` also retry a failed container start once, after 2s
(`containertest.StartWithRetry`). A real fault fails twice and reports
both errors.

## Layout

- `cmd/api`: the server.
- `cmd/migrate` (DEPLOY): `preflight`, `up`, `version`, through
  `internal/platform/dbadmin`. The migrations are embedded
  (`migrations/embed.go`), so one image digest pins code and schema.
- `cmd/restorecheck` (DEPLOY, G38): checks a restored database in one
  read-only snapshot as its owner. It reports the version, the row counts,
  every site's chain (`evidence.VerifyChainAsOf`) and every audit-log
  shipment recomputed. The report holds counts and ids only.
- `deploy/` (DEPLOY): `compose.prod.yaml`, `deploy.sh` (run on the EC2
  host through SSM by `.github/workflows/deploy.yml`), `envfiles.py` (SSM
  parameters to `app.env` and `tunnel.env`), `restore-check.sh`, and the
  runbooks `RUNBOOK.md` and `RESTORE.md`. CI checks them with compose
  config, shellcheck and the envfiles tests.
- `internal/platform/ratelimit` (DEPLOY D7): Redis fixed windows (one Lua
  script), failing open. `internal/app/ratelimits.go` holds the rules per
  route; `TestRateLimitTable` holds the numbers. A route belongs there if
  it's anonymous or moves bytes.
- `internal/core/auditship` and `internal/platform/cloudlog` (DEPLOY G37):
  the worker's `audit_ship` job copies the three access logs to CloudWatch
  Logs, one window per (org, table), each recorded in
  `audit_log_shipments` with its sha256 (000059).
- `cmd/worker` (M11): the reminder jobs.
  - **Scheduling:** every 10 s it tries to claim each job in Redis
    (`internal/platform/cache`, `SET NX` for the job's interval); the
    instance that claims it runs it and records `job_runs`.
  - **Jobs:** `reminders` (15 min), `emails` (1 min), `holidays` (6 h),
    `audit_ship` (1 min, DEPLOY; a no-op without `AUDIT_LOG_GROUP`); see
    `notifications.Schedule`.
  - **Audit packs (M12):** a loop of its own runs `exports.Builder.RunOne`:
    each build, and each idle pass (every 15 s), is a run of job `exports`
    (1 min), and a long build records a heartbeat run each time it renews
    its lease, so it never looks stale nor holds up the reminders. Postgres decides who
    builds what (a claim with a lease; see `internal/core/exports`).
  - **Config:** `REDIS_URL` (required), `SMTP_URL` (required unless
    `EMAIL_MODE=log`), `WORKER_DB_MAX_CONNS` (default 5), and the S3
    settings with `S3_EXPORT_BUCKET` (M12: photos and files are read from
    `S3_BUCKET`, packs written to the export bucket).
  - **Deployment:** the same Docker image with entrypoint `/worker`.
- SYNC package: **`internal/core/devicesync`** (not `sync`: the stdlib
  name). A transport over the API: a pulled item is its GET's body and a
  pushed record its endpoint's answer, because both are served by the router
  itself as sub-requests carrying the caller's headers (`dispatch.go`;
  `GuardSubRequests` lets a sub-request reach only the route it was checked
  against). `kinds.go` holds each kind's GET pattern and its deps: SQL
  selecting the roots whose rows changed in the window. The edition adds its
  kinds, reference parts and push routes through `SyncSources()` (a type
  assertion in `app.NewRouter`, like `DeadlineSubjects`). `docs/api/sync.md`;
  `TestSyncAPIDoc` is in `internal/app` (the kinds union names the edition's).
- ONBOARD packages:
  - **`internal/core/members`:** team management (`docs/api/members.md`).
    The rules are 000054's triggers on `org_members` (`org_members_guard`,
    `org_members_changed`); the service checks the same first and maps the
    database's refusals by constraint name. The rule table is
    `auth.memberRules` (`internal/core/auth/members.go`).
  - **`internal/core/onboarding`:** bulk documents (one transaction, a
    savepoint per item, through the records' own `...Tx` functions) and the
    wizard's progress; the edition adds steps through
    `OnboardingContributor` (a type assertion in `app.NewRouter`).
  - **The worker import** is `internal/core/workers` (`csvimport.go`: the
    pure CSV reading; `imports.go`: the all-or-nothing write).
- M12 packages:
  - **`internal/core/reports`:** the compliance summary and rollup. Core
    categories by SQL in one tenant transaction; the vault through
    `documents.Service.Register`; the edition adds the H&S file and
    appointments through `reports.Contributor`
    (`construction.Edition.ReportsContributor`, found by a type assertion in
    `app.NewRouter`, so `edition.Edition` is unchanged). "Now" comes from
    `Service.Clock`.
  - **`internal/core/exports`:** the audit pack. `Service` (API: queue, list,
    get, logged download) and `Builder` (`cmd/worker`: claim, lease,
    `BuildTo`, upload with `Store.PutStream`, record). Sections are SQL
    returning jsonb, read in one REPEATABLE READ snapshot with the session
    in UTC, every value as of the export's `as_of` (D10); the edition adds
    the H&S file, appointments and the diary (`exports.Contributor`,
    `construction.Edition.ExportsContributor`). `pack.go` writes the ZIP
    (stored entries, name order, `as_of` as every entry's time) and re-hashes
    each original against its seal. `CanSeeHealthDetails` is the one D8 rule.
  - **History tables (000037):** `organisation_history`, `site_history`,
    `member_history` (one row per membership, with the user's name),
    `toolbox_talk_history`. Written only by SECURITY DEFINER triggers;
    append-only for every role; the app may only read them.
  - **`evidence.VerifyChainAsOf`:** the chain walk in a caller's
    transaction, as of a time, handing each entry's hash inputs to the pack.
  - **`auth.Capabilities`:** the display hints on `/v1/me`;
    `TestCapabilitiesMatchRoutes` holds them to the real guards.
- M11 packages:
  - **`internal/core/files`:** sealed document files. As evidence (declare,
    presigned PUT, complete re-hashes the stored version) with no chain, and
    `purpose` pins what a file attaches to. Only `files/access.go` and
    `files/complete.go` reach bytes besides evidence's (`TestEvidenceBytesGuard`).
    `LogView` logs a view in the caller's transaction and enforces the
    medical rule; `Presign` signs it afterwards.
  - **`internal/core/workers`:** the register, competencies, medicals,
    signature links, the regime types endpoint, and the validators ONBOARD
    reuses (`ValidateWorker`, `ValidateCompetency`, `CheckRows`).
  - **`internal/core/attendance`:** sign-ins, sheets, roster, the day.
  - **`internal/core/documents`:** versioned documents. Mounted by
    `internal/core/vault` (org scope) and
    `internal/editions/construction/safetyfile` (site scope).
  - **`internal/core/notifications`:** inbox, the worker's jobs,
    `/healthz/jobs`.
  - **`internal/editions/construction/appointments`:** site appointments.
  - **Edition routes:** they reach core through `edition.Deps`, which gained
    `Files`, `Documents` and `Regimes`.
  - **`site_headcount(site, day)`** (000026) is the diary's suggestion now;
    `toolbox_headcount` stays for its tests.
  - **`attendance.OpenWindow`** mirrors `site_sign_in_window()`
    (`TestSignInWindowMatchesDatabase`).
- `internal/core/{auth,sites,invites}`: features. Each has model.go, repo.go,
  service.go, handler.go, routes.go.
- `internal/core/evidence`: the evidence feature (model, repo, service,
  handler, routes; see Evidence engine for the endpoints), plus the chain
  encoding (`chain.go`: `MetadataHash`, `ChainHash`, `GenesisHash`) and its
  specification `CHAIN.md`. Site scoping goes through
  `sites.Service.GetInTx`, the same rule as `GET /v1/sites/:id`.
  `internal/core/evidence/evidencetest` reads `CHAIN.md` for any test:
  `Block(marker)` and `Recompute(ctx, db, siteID)`, which runs the
  published verification SQL.
  `chain_test.go` reads the test vectors and the SQL verification query
  from `CHAIN.md`, so the document can't drift from the code. Hash inputs
  must be read back from Postgres: the encoder refuses a time with
  sub-microsecond digits.
- `internal/platform/{config,database,dbtest,health}`.
- `internal/platform/storage`: the `Store` interface for evidence objects and
  its S3 implementation (also used against MinIO). Presigned PUTs sign the
  SHA-256, the length, the declared `Content-Type` and `If-None-Match: *`,
  so S3 refuses other bytes, any other size, any other type, and a second
  upload to the key. Without the length, a client
  could declare a small size with a huge file's hash and park that file
  under Object Lock. `Content-Length` and `Host` are signed but not returned
  in the headers: HTTP clients set them. `CheckObjectLock` runs at startup: the API exits
  unless the bucket's default retention is in `EVIDENCE_LOCK_MODE`.
  `storagetest.Start` runs MinIO (testcontainers) with a locked bucket.
- MinIO no longer publishes images. Dev and tests use Chainguard's build,
  pinned by digest in both `docker-compose.yml` and `storagetest.Image`; bump
  them together.
- `internal/archtest`: layer rules checked against the real import graph
  (core must not depend on editions; editions not on each other).
- `internal/core/edition`: the `Edition` interface, the only thing core and
  app know about an edition. `internal/editions/construction` implements it;
  core never imports `internal/editions`.
- `internal/regimes`: regime data sets embedded from
  `data/<regime code>/{regime,checklists,deadlines,taxonomies,vocabulary}.json`.
  `Load()` validates them; `CheckDatabase` runs at startup and the API exits
  if a `regulatory_regimes` row has no data set with the same version and
  edition. `testdata/shipped.json` locks shipped keys: a test fails if one
  disappears. Add new keys to it when they ship. **Checklist template
  versions are append-only.**
  - Never edit or remove a shipped version.
  - To change wording, copy the latest entry in `checklists.json`, edit it,
    give it the next `version`, and leave the old one in place. A key's
    versions sit together, oldest first.
  - `shipped.json` locks every shipped version's content hash, and
    `TestChecklistVersionsLocked` prints the entry to paste.
  - A change of meaning still needs a new key.
  - `DataSet.Latest()` is what the catalogue offers;
    `DataSet.Checklist(key, version)` finds any shipped version for the
    inspection engine.
- `internal/core/deadlines`: the deadline engine (Rev 4 §2.3). Pure Go
  rule selection and planning (`engine.go`), storage (`repo.go`). Due
  dates are computed only by Postgres's `deadline_due` (000015), from the
  `public_holidays` table. Tests here start their own Postgres.
  Since REG4 it also serves the site deadline endpoints for every subject
  (`service.go`, `docs/api/deadlines.md`); a subject's package registers
  `SubjectHooks` (the lock its new versions take; clocks added after a
  satisfaction). Incidents register in `app.NewRouter`, editions through
  `DeadlineSubjects` (a type assertion, like `ReportsContributor`).
  `Weakens` is the Go twin of `deadlines_weakening_check`.
- `internal/core/incidents`: the incident register and witness statements
  (`docs/api/incidents.md`).
- `internal/editions/construction/reg4` (REG4): site work, its versions and
  the form's catalogue (`docs/api/site-work.md`), under `/v1/construction`.
  Which rules apply is regime data (`site_work.json`, `SiteWork.RulesFor`).
- `internal/core/actions`: the corrective action register (Rev 4 §2.5):
  raise, events (reassign, move due, verify, reject, reopen, cancel),
  close-outs, waivers, and the registers (`docs/api/actions.md`). Every
  date rule calls the migration's SQL (`action_local_date`,
  `action_default_due_days`); `DefaultDueDays` mirrors it for the
  reference, and `TestActionRulesMatchDatabase` compares them. Finding
  coverage is `finding_coverage` (000019), which the findings list reads.
- `internal/core/toolbox`: toolbox talks, their photos and signatures
  (`docs/api/toolbox.md`). Topics come from the site regime
  (`toolbox_topics.json`, `DataSet.Topic`). `toolbox_headcount(site, day)`
  (000020) is the diary's suggested headcount.
- `internal/editions/construction/diary`: the site diary
  (`docs/api/diary.md`), the edition's first routes, mounted by
  `construction.Edition.RegisterRoutes` under `/v1/construction`. Every
  handler resolves the site through `sites.Service.RegimeInTx` and answers
  404 unless its regime's edition is construction. `GraceAfterClose`
  mirrors `site_diary_grace()` (000021); `TestDiaryGraceMatchesDatabase`
  compares them. The current revision and conflict are only ever
  `site_diary_replay`'s result (000021).
- `internal/core/checklists`: the checklist engine (Rev 4 §2.4).
  `GET /v1/sites/:id/checklists` returns the site regime's templates
  (through `sites.Service.Regime`, never hardcoded) and the severity scale.
  `sites.Service.RegimeInTx` resolves a site's regime, with its
  `regulatory_regimes.id`, inside the caller's transaction.
  Inspections live here too (`inspections.go`, `repo.go`); their endpoints
  are in `docs/api/inspections.md`.
- `internal/platform/apidoctest`: checks a `docs/api/*.md` reference's
  TypeScript against the Go types (`Load`, `CheckStruct`, `CheckFields`,
  `CheckUnion`). Each feature's `TestAPIDoc` uses it. It reads fields by
  `encoding/json`'s rules: an untagged embedded struct is flattened, and
  an untagged exported field counts under its Go name
  (`TestFieldsMatchEncodingJSON`).
- `internal/app/router.go` wires everything; `internal/app/*_test.go` are the
  HTTP integration tests (testcontainers Postgres, migrations applied
  automatically).
- `migrations/`: golang-migrate files, `00000N_name.up.sql` / `.down.sql`.
- CI (`.github/workflows/ci.yml`): gofmt, vet, `go test -race -timeout 15m`,
  build, Docker image to GHCR. Every `go test` names its `-timeout` and every
  job its `timeout-minutes` (archtest `TestCITimeouts`).

When showing a `routes.go`, always show the full file.

## Evidence engine (M6, done Mon 9 Nov)

The frontend's reference is `docs/api/evidence.md`: the upload flow, every
endpoint with its exact status codes and error texts, and the TypeScript
types. `TestAPIDoc` checks its types against the Go structs and constants,
so when an evidence endpoint changes, update the reference in the same
commit.

The client compresses to a 2048px long edge, hashes with SHA-256, and PUTs
the bytes straight to S3 with a presigned URL. The server then re-hashes the
exact stored version. Dual timestamps. Per-site chain:

`chain_hash = SHA256(content_sha256 || server_received_at || site_id || prev_chain_hash || metadata_hash)`

`metadata_hash` seals `evidence_id`, `client_captured_at`, `lat`/`lng`,
`uploaded_by` and `device_id` (see Known spec issues). The exact byte
encoding and test vectors are in `internal/core/evidence/CHAIN.md`.

- Endpoints (owner, SHE officer, supervisor on their own sites; others 403):
  - `PUT /v1/sites/:id/evidence/:evidenceId` declares evidence. 201 with an
    `upload` block (`method`, `url`, `headers` to send unchanged,
    `expires_at`, 15 min). The URL signs the length: the body must be
    exactly `size_bytes`, or S3 refuses it and stores nothing. Repeating the identical declaration is 200
    (pending: fresh URL; verified: no `upload`). 409 if the id was used with
    different details (any sealed field, including uploader and site) or was
    rejected. 400 for a malformed id or invalid fields.
  - `GET /v1/sites/:id/evidence?status=&limit=` lists newest first
    (`{"evidence": [...]}`, limit 1–200, default 50).
  - `GET /v1/sites/:id/evidence/:evidenceId`. `chain` is null until verified.
  - `POST /v1/sites/:id/evidence/:evidenceId/complete` (uploader only;
    anyone else 404). Re-checks the version S3 stored and, if it passes,
    seals it into the site's chain: 201 with `chain`. Already verified: 200
    (idempotent). No object yet: 409 `"file not uploaded yet"` (stays
    pending). A failed check is 400 and the evidence becomes `rejected`
    for good, with `rejected_reason` one of `size_mismatch`,
    `hash_mismatch`, `not_an_image`, `wrong_type`, `too_large_dimensions`.
    The 400 body carries the code too:
    `{"error": "...; declare a new evidence id", "rejected_reason": "..."}`.
    An object without Object Lock retention is a 500 (bucket fault; stays
    pending).
  - `POST /v1/sites/:id/evidence/:evidenceId/view` (M7) returns a
    60-second presigned GET of the sealed version, served as the verified
    `content_type`. The `view_bytes` row commits before the URL is signed.
    It is 409 `"evidence not verified"` for pending or rejected evidence.
    Only `evidence/access.go` may call `Store.PresignGet`, and only
    `complete.go` may call `Store.ReadVersion`; `internal/archtest`
    (`TestEvidenceBytesGuard`) enforces it.
  - `GET /v1/sites/:id/chain` (owner and SHE officer only; others 403)
    walks the site's chain as stored and returns `{site_id, intact, length,
    head_seq, head_hash, first_break, checked_at}`. `first_break` is null
    or `{seq, evidence_id, reason}`, with the reasons checked in this
    order: `seq_gap`, `prev_mismatch`, `metadata_changed`,
    `chain_hash_mismatch`, `entry_without_verified_evidence` (per entry;
    the last means the freeze trigger was switched off), then
    `head_mismatch`, then `verified_without_entry` (seq null). Walking a
    long chain can exceed `REQUEST_TIMEOUT`; the M12 audit pack may need to
    run it in `cmd/worker`. `intact` means no break found,
    never "tamper-proof": a consistent rewrite or a full truncation still
    verifies (`CHAIN.md`), so `head_hash` and `length` are what to record
    outside the database (M12 audit pack).
- `verify.go`: the walk reads one snapshot (`database.WithTenantSnapshot`)
  and streams entries through `chainWalker`, so memory doesn't grow with the
  chain. `afterHeadRead` is a test hook (no-op in production) that proves
  the snapshot (`TestVerifyChainReadsOneSnapshot`).
- Complete reads the stored file as one stream in constant memory
  (`complete.go` `inspect`): `LimitReader(10 MiB + 1)` → `TeeReader` into
  `MultiWriter(sha256, counter)` → `bufio.Reader`. `image.DecodeConfig`
  reads the header from that stream, however much EXIF/ICC metadata comes
  first, then the rest is drained, so every byte is hashed exactly once.
  Checks run size, hash, then the decode result. A read error, even one
  the decoder swallowed, is a 500 and the evidence stays pending; it is
  never turned into a rejection that would burn the id.
- Complete reads exactly the version `Stat` saw: a version written in
  between can't swap what is checked and sealed
  (`TestEvidenceCompleteReadsTheStatVersion`).
- The chain append (`appendToChain`) runs after the S3 reads, in one short
  transaction: ensure and lock the site's head row (`FOR UPDATE`), lock the
  evidence row, take `clock_timestamp()`, compute the hashes from the rows
  as read from Postgres, insert the entry, advance the head, mark
  verified. Lock order is always head, then evidence.
- An evidence id is single-use. Its storage key is fixed and the upload URL
  allows one PUT, so after a rejection the client must declare a **new**
  evidence id; the rejected response says so.
- Migration 000010: `evidence` (declared metadata and status), append-only
  `evidence_chain`, and `site_chain_heads` (locked FOR UPDATE to serialise
  appends per site). The app role can update only an evidence row's outcome
  columns. The `evidence_freeze` trigger freezes verified and rejected rows
  for every role, except that `retain_until` may be extended (legal hold or
  claim), never shortened or cleared.
- Evidence rows pin their site and uploader's membership (foreign keys), so
  a future "remove member" must deactivate, not delete.
- Testing uploads from a real phone: set `S3_PUBLIC_ENDPOINT` to this
  machine's LAN address (e.g. `http://192.168.1.20:9000`). It is part of
  the presigned URL's signature and the phone can't reach `localhost`. Allow
  inbound TCP 9000 in Windows Firewall and keep the phone on the same Wi-Fi.

## Two levels of rigour (decided Sun 15 Nov)

Pick the level when planning a step, and say which in the plan.

**Full rigour** is for anything that seals, freezes or proves: evidence,
inspections, findings, incidents, deadlines, corrective actions, and the
audit pack. These records end up in front of an inspector or a court, so
a bug can't be fixed after the fact.
- The database enforces the rules (constraints, triggers, grants), not just
  the API.
- Mutation checks: break each rule on purpose, show a test fails, then
  restore it.
- Race tests wherever two requests can meet. Prefer a forced, deterministic
  collision (hold a transaction open) over firing requests and hoping.
- The API doc is checked by `TestAPIDoc`, including every error text.
- Full status notes in Status.

**Light rigour** is for ordinary CRUD: the worker register, toolbox talks,
the site diary, settings.
- Tests cover the happy path, scoping and RLS, and validation.
- The API doc is updated and checked by `TestAPIDoc`.
- No mutation checks unless something is subtle; say so in the plan when
  one is.
- Short status notes: what was added and any contract change.

**Dates in tests (CI run #84, Fri 20 Nov).** Every day in the product is a
site's (or record's) regime date, Africa/Johannesburg for construction; CI
runs in UTC. Tests take dates and times from `sastClock`
(`internal/app/sastclock_test.go`): `Today()`, `Day(n)`, `Earlier(d)` (at
most an hour back, never before 00:00 SAST: squeezed in the first hour of
the day), `At(day, "23:35")` for past wall times. Day views pass
`?date=` explicitly. Database tests use
`action_local_date(now(), 'Africa/Johannesburg')`, never `current_date`.

To run the app tests as if at a given SAST time, set
`SITEPROOF_TEST_SAST=HH:MM`: TestMain picks the latest past HH:MM in
Johannesburg, starts Postgres with its clock moved by the same offset
(`dbtest.StartAt`: postgres:16-alpine plus libfaketime, built once from
`internal/platform/dbtest/faketime`, needs network the first time), and gives
the router and the tests the same clock (`HTTPOptions.Clock`,
`notifications.Jobs.Clock`). Only tests that take every time from the clock
are meaningful in that mode: the attendance, toolbox not_signed, reminders,
workers, documents, appointments and actions tests. Their names are
`DATE_TESTS` in `.github/workflows/ci.yml`, whose "Test dates as if at 00:30
and 23:30 SAST" step runs them after the normal tests, once at each time (about a minute; the faketime
image builds in about 6 s, so it isn't cached). A new date-sensitive test
goes in that list. Production can't reach any of this:
`TestProductionUsesTheRealClock` (archtest) fails if non-test code names
SITEPROOF_TEST_SAST, moves the clock, imports a test helper or sets a Clock
under cmd/.

## Conventions (learned the hard way)

- **Tenant transactions (RLS):** every query on a tenant table runs inside
  `database.WithTenant(ctx, s.pool, database.Tenant{OrgID, UserID}, func(tx)
  …)`, with `tx` passed to every repo call. No single statements on the pool
  touch tenant tables: under RLS they see nothing. Inside `fn`, `s.pool` must
  not appear. Change the tenant mid-transaction with `database.SetTenant`
  (login, signup, invite accept). Only the token lookups
  (`RefreshTokenTenant`, `InvitationOrg`) run on the pool, before the tenant
  is known. Edition code follows the same rule; `Deps.Pool` alone sees
  nothing.
- `WithTenant` commits only if `fn` returns nil. To persist a write and still
  report an error (refresh reuse revokes the session), return nil from `fn`
  and return the error after it.
- Sentinels sent with `err.Error()` must reach the handler unwrapped; wrap
  only other errors (`invites.wrap` does this).
- Test fixtures that write raw SQL use `execAsTenant` (tenant tables) or
  `testAdmin` (`regulatory_regimes`, which the app role can only read) and
  assert the rows changed. Under RLS a mis-scoped write changes 0 rows
  silently.
- Repo functions take `db DBTX` so they work with the pool or a tx.
- `Scan` takes pointers (`&x.ID`), in exactly the same order as the SELECT
  list. `go vet` does not catch a missing `&`.
- Nullable columns scan into pointers (`*string`, `*time.Time`).
- List functions start from `items := []T{}` so JSON is `[]`, not `null`.
- Wrap errors with `fmt.Errorf("prefix: %w", err)`; one prefix per function.
- Service errors are sentinel `ErrX` values in model.go; each handler package
  has a `writeError` switch mapping them to status codes. Its default branch
  calls `httpapi.WriteUnexpected(c, "request failed", err)`, and so does any
  middleware with an unexpected error. Never write a 500 by hand:
  - out of time (`errors.Is(err, context.DeadlineExceeded)`, which includes
    waiting for a pool connection), or a lock wait past `lock_timeout`
    (SQLSTATE 55P03), is **503** `"server busy, try again"` with
    `Retry-After: 2`, logged at warn (a lock timeout with `waited_on`,
    Postgres's `Where`);
  - the client went away (`context.Canceled`) is 499 with no body, logged
    at info: not a server error, and nobody receives it;
  - anything else is 500 `"internal error"`, logged at error (never send
    err.Error() for a 500).
- **Reads that must agree** (a head row and the entries it summarises) run
  in `database.WithTenantSnapshot`: read-only REPEATABLE READ, so commits
  made by others mid-way are invisible. Plain `WithTenant` reads can see a
  commit between two queries.
- **One deadline per request:** `httpapi.Deadline(REQUEST_TIMEOUT)`, set in
  `NewRouter` right after Recovery. Pass `c.Request.Context()` down; don't
  add your own timeouts. A future long-running endpoint (e.g. the M12 audit
  pack export) needs its own, longer deadline.
- **Lock waits are bounded per pool** (`database.Bounds`, set as
  connection parameters, never on the role: the API's role is reached by
  `SET ROLE`, and migrations must keep the defaults):
  - API (`APIBounds`): `lock_timeout` 5 s, `idle_in_transaction_session_timeout`
    60 s, so a leaked transaction can't hold locks for long.
  - Worker (`WorkerBounds`): `lock_timeout` 1 min, no idle limit (the export
    builder's snapshot stays open while it streams a pack to S3).
  - Tests (`dbtest.Bounds`): `lock_timeout` 10 s, so a stuck test fails in
    seconds naming the lock, not at the package timeout. No idle limit,
    and no limits at all under libfaketime (`StartAt` with an offset):
    there Postgres's timers fired early, an idle limit ending pooled
    connections that weren't in a transaction (25P03) and the 10 s
    `lock_timeout` firing after about 1 s (55P03; CI on PR #17's first
    run). **Open:** why libfaketime causes that is unexplained.
  - `lock_timeout` bounds each wait, not the statement: a request queued
    behind another waiter on a row waits for its turn, then for the row, so
    up to 10 s in the API (`TestLockWaitIs503`).
  - Locks the API waits on: the site chain head (`site_chain_heads FOR
    UPDATE`, evidence complete), the evidence row; `FOR NO KEY UPDATE` on
    incident, site work (REG4), action and toolbox talk headers; inspections, invitations and
    site diaries `FOR UPDATE`; and the deadline triggers' `FOR SHARE` on a
    deadline. There is no advisory lock.
- **bcrypt cost:** `auth.PasswordCost`, the default in production
  (`cmd/api` checks it at startup with `auth.CheckPasswordCost`); the app
  tests set `bcrypt.MinCost` in TestMain. archtest refuses it set under cmd/.
- **Pool size:** `DB_MAX_CONNS` (default 20) per API instance. Keep the sum
  across instances below Postgres's `max_connections` (100 by default) minus
  headroom for `migrate`, psql and admin tools. `main.go` logs it at
  startup. Tests use `dbtest.MaxConns` (10).
- `isNotFound(err)` treats `pgx.ErrNoRows` and SQLSTATE `22P02` (malformed
  UUID) as not found. `isUniqueViolation(err, "constraint_name")` checks
  `23505`.
- "Did it change a row" updates return `(bool, error)` via
  `tag.RowsAffected() == 1`.
- An edition route that takes a site must confirm the site's regime belongs
  to that edition (via `sites.Service.Regime`) and return 404 if not.
  Mounting under `/v1/construction` doesn't guarantee that by itself.
- Org, user and role always come from the token (`auth.OrgID(c)` etc.), never
  the body.
- **Evidence reads are logged.** These count as a view of evidence, and
  each writes an `evidence_access_log` row (`evidence.InsertAccess`) in the
  same transaction as the read, so a failed log write fails the read:
  - **the bytes:** `POST …/evidence/:evidenceId/view`, a `view_bytes` row;
  - **the full evidence record:** `GET …/evidence/:evidenceId`, a
    `view_record` row;
  - **a list:** `GET …/evidence`, one `list` row per request;
  - later, exports and shares (M12).

  **Not a view** (decided 15 Nov): an inspection showing an attached
  photo's `evidence_id`, `client_captured_at` and `captured_before_start`
  (`checklists.ListAttached`). The photo itself still goes through the
  logged `view`. Any new code that returns more of an evidence record than
  those three fields counts as a view and must log it.

  Take the client from `evidence.ClientOf(c)`, in every package
  (`TestAccessLogClientFromClientOf`). `c.ClientIP()` believes the
  client IP header only from `TRUSTED_PROXIES` (default none; Gin's own
  default trusts every proxy). In production the header is
  `CLIENT_IP_HEADER=CF-Connecting-IP`, trusted from cloudflared's fixed
  address only, and `X-Forwarded-For` is ignored (DEPLOY D8). Sync
  sub-requests forward that header (`devicesync/dispatch.go`).
- Emails compare with `lower()`.
- `.gitattributes` forces LF for Go files; gofmt in CI depends on it.
- **Sync (SYNC):** every tenant table is either watched by a sync kind or
  server-only, with a reason (`TestSyncCoverage`, `syncServerOnly`). A
  watched table has `sync_xid xid8 NOT NULL DEFAULT pg_current_xact_id()`,
  the `zz_sync_stamp` trigger (`sync_stamp()`, named to fire after every
  guard) and an index on (scope, `sync_xid`), all added in its migration; a
  watched table the code deletes from needs `sync_deleted` (000049). A new
  record type adds a kind whose deps cover every table its GET reads (M12
  D14). A new write route is pushable (`CorePushRoutes` or the edition's) or
  online-only with a reason (`TestPushRoutes`, `syncOnlineOnly`). Never
  compare a pull cursor with a time: `sync_xid` against the snapshot's xmin
  is the only bound that can't pass a slow commit.
- **Memberships (ONBOARD):** every writer of `org_members` calls
  `database.LockOrganisation` first (one lock order, D3), and a change of an
  active or suspended membership sets `database.SetMemberChange` (the
  reason; a new supervisor's sites) before its UPDATE: the 000054 guard
  refuses it otherwise. Never DELETE a membership (refused); remove it. A
  test fixture changes a member through `PATCH /v1/members/:userId`
  (`changeMember`), not raw SQL.
  A membership is created only as the first owner or as an invitation
  (000056): database fixtures add members with `seedMember`.
- **Edited-in-place records** (workers, talks) take `base_updated_at`; an
  edit locks the row before comparing it.
- **Sync kinds list what their GET reads** (SYNC review 3): every table is a
  dep, a context read (`syncContextReads`) or in the kind's `AsOf` with a
  reason; `TestSyncDepsCoverWhatGETsRead` measures the GET's reads
  (`pg_stat_force_next_flush` on a one-connection pool) and fails
  otherwise. A GET that starts reading a new table needs one of the three.
- **Request bodies** are read by `httpapi.RejectNUL`, at most 1 MiB (413
  above), before auth. Only the sync push reads its own: its records each
  pass the guard as sub-requests, so one bad record gets its own 400. **The
  per-route override** is that same list (`RejectNUL(ownBody...)` in
  `app.NewRouter`): a route that needs more than 1 MiB is named there and
  must then bound its body and refuse NUL itself, as the push does
  (`MaxBytesReader`; each record's sub-request). ONBOARD's CSV import stays
  within 1 MiB (5,000 rows; D9), so no route besides the push overrides it;
  its body isn't JSON, so it refuses NUL itself (`workers.ParseCSV`).
- **Known flake (until R2's own PR):** `TestSiteWorkPackSpans` failed once
  in a full local run and passed alone. Suspected cause: Docker Desktop's
  VM clock drifting from the host. The pack reads as of the test's clock,
  while the cancelling version is stamped by Postgres's `now()`, so the
  cancellation can land just after `as_of`. The fix is to take `as_of` from
  the database's clock in that test. Not seen on CI.
- **Refresh grace, the accepted risk** (SYNC review 5): a stolen refresh token
  presented within `auth.RefreshGrace` (5 minutes), before the phone uses its
  successor, gets the same pair and can shadow the session in lockstep until
  one side refreshes and the other replays; reuse outside the grace still
  revokes at once. The same trade-off as Auth0's refresh token reuse
  interval, taken so a lost response doesn't sign a supervisor out mid-shift.
  Don't lengthen the grace without revisiting this.
- **No long write transactions** (SYNC review 4): every pull waits behind the
  oldest open write on the server. `/healthz/jobs` reports it
  (`sync_oldest_write_age()`, 000052) and is 503 `sync_pull` past
  `notifications.PullLagLimit` (5 minutes). The function reads
  `pg_stat_activity` as the migration owner: without a superuser owner it
  needs `pg_read_all_stats` (`pg_monitor`), or it sees no other session's
  write and always passes. So does `sync_epoch()`, for `pg_control_*`. The
  test owner has `pg_monitor`, as the RDS master does (RUNBOOK). `migrate
  preflight` refuses an owner without it.
- **Rate-limited routes** answer 429 `"too many requests, try again later"`
  with `Retry-After` (`ratelimit.Text`). A new anonymous route, or one
  that issues upload or view URLs, gets a rule in `app.RateLimits` and a
  line in its `docs/api` page. If Redis is down the limiter lets the
  request through and logs at error.
- **New tables** enable RLS and never force it (000057). An append-only
  log that should leave the instance joins `audit_ship_tables()` and
  `auditship.Tables` (`TestAuditShipTablesMatchDatabase`), and gets a
  `ship_xid` column (000059).

## Status

- Full plan: `docs/BUILD_PLAN.md`. Tick tasks there as they're done. When a
  step changes the plan or a decision, update this section.
- Foundation (M4, M5) due Sun 1 Nov. Safety core (M6–M12) due Sun 22 Nov,
  which is the checkpoint.
- **Forecast:** the one source is `docs/BUILD_PLAN.md` ("Forecast"): the
  dates, the reasons and the risks.
- **Done:** migrations 000001–000007; auth (email and mobile login, refresh
  rotation with reuse detection, sessions); sites, site members, supervisor
  scoping, locations; invites (send, list, revoke, preview, accept);
  integration tests use real invites.
- **Milestone 5, Regimes and the edition boundary** (due Sun 1 Nov): **done**.
  - 5a (Wed 28 Oct), **done**: `internal/regimes` package (see Layout).
    Added `vocabulary.json` as a fifth file, and the keys-only lock in
    `testdata/shipped.json`. Rule: a shipped key never changes meaning.
  - 5b (Thu 29), **done**: `za_construction_2014` has 7 deadline rules, 14
    incident types, 5 checklists and 10 vocabulary terms, each quoted in
    `internal/regimes/SOURCES_za_construction_2014.md`. No scaffolding
    checklist yet (see Gaps there).
  - 5c (Thu 29), **done**: `sites.Service.Regime` is the only way to get a
    site's regime data (via `sites.regime_id`, same scoping as `GET
    /v1/sites/:id`). The default edition and regime for new orgs and sites
    come from the edition (see 5d). At startup, `Registry.CheckDefault`
    checks the data set and edition, and `regimes.CheckDefaultRow` checks the
    `regulatory_regimes` row.
  - 5d (Fri 30), **done**: `core/edition.Edition` (name, default regime,
    route hook) is implemented by `editions/construction` and passed in by
    `cmd/api/main.go`. Edition routes mount under an authenticated
    `/v1/<edition>` group and get `edition.Deps` (the pool and
    `*sites.Service`); construction registers none yet.
  - 5e (Fri 30), **done**: `internal/archtest` fails if anything outside
    `cmd/`, `internal/app` and `internal/editions` depends on an edition
    (transitively, test code included), or one edition depends on another.
    Runs in `go test ./...` and as its own CI step.
  - 5f (Sat 31), **done**: migration 000008 (`siteproof_app` role,
    `app_org_id()`/`app_user_id()`, SECURITY DEFINER token lookups) and
    000009 (RLS forced on organisations, org_members, sessions,
    refresh_tokens, sites, site_members, site_locations, invitations). Tenant
    set per transaction by `database.WithTenant` with `set_config(..., true)`.
  - 5g (Sun 1 Nov), **done**: `internal/platform/database/rls_test.go`
    runs unfiltered SELECT/INSERT/UPDATE/DELETE on all 8 RLS tables and
    checks that only the tenant's rows are reached. `TestRLSCoverage` fails
    the build if a table with `org_id`, or any public table not on its
    allowlist, lacks forced RLS and a policy. A new tenant table needs a
    policy in a migration, or an allowlist entry with a reason.
- **Milestone 6, Evidence engine** (due Fri 6 Nov). Plan approved Mon 2 Nov:
  presigned direct-to-S3 PUT; the server re-hashes the exact stored version;
  per-site chain appended under a `site_chain_heads` row lock;
  `metadata_hash` as a fifth chain field. Production lock mode and retention
  are decided at DEPLOY.
  - 6.1 (Mon 2 Nov), **done**: `internal/platform/storage` and `storagetest`
    (see Layout), MinIO in compose, S3 config, startup lock check. Tested on
    MinIO: other bytes → 400 and nothing stored; a missing signed header →
    4xx (AWS answers 403); a second PUT → 412. New env vars: `S3_BUCKET`,
    `EVIDENCE_LOCK_MODE` (both required), `S3_REGION` (default
    `af-south-1`), `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_ACCESS_KEY_ID`,
    `S3_SECRET_ACCESS_KEY`. All listed in `.env.example`.
  - 6.2 (Mon 2 Nov), **done**: migration 000010 (see Evidence engine), RLS
    on the three tables, and tests (`rls_test.go` now states each table's
    expected UPDATE and DELETE outcome; `TestEvidenceIsAppendOnly`). MinIO
    healthcheck in compose. `storage.Open` (now `ReadVersion`, 7.2b) omits an empty version id.
  - 6.3 (Mon 2 Nov), **done**: chain encoding pinned in
    `internal/core/evidence/CHAIN.md` (see Layout). The three vectors were
    computed by Postgres, spot-checked with `sha256sum`, and reproduced by
    the Go encoder. `TestRecomputeSQL` runs the doc's SQL on the real schema
    and shows it catches a 1 µs edit and a deleted entry, even with the
    freeze trigger off.
  - 6.4 (Mon 2 Nov), **done**: declare, list and get evidence (see Evidence
    engine). `NewRouter` now takes a `storage.Store`; `internal/app` tests
    start MinIO too (`testStore`). First contract change of M6.
  - Interposed (Mon 2 Nov), **done**: busy is 503, not 500 (see
    Conventions). `RequireAuth`'s own 2s timeout is gone; one request
    deadline (`REQUEST_TIMEOUT`, default 10s) covers everything. Pool size
    from `DB_MAX_CONNS`. Found by commit 4's concurrency test: a burst larger
    than the pool made auth answer 500 after 2s. Contract change: 503.
  - 6.5 (Fri 6 Nov), **done**: complete endpoint (see Evidence engine):
    stream-check the stored bytes, then append to the site chain under the
    head-row lock.
  - 6.6 (Mon 9 Nov), **done**: `TestParallelUploadsGiveOneChain` fires 20
    completes on one site and 5 on another at once (a barrier after the
    uploads makes them contend for the lock) and checks each chain in Go
    and with `CHAIN.md`'s SQL. Without `FOR UPDATE` on the head, about 16
    of 20 fail with 500 on the unique constraints, and no fork is stored.
    `TestForkFailsLoudly` names the constraint that stops each kind of
    fork. The constraints don't catch a seq gap; the verify endpoint must.
  - 6.7 (Mon 9 Nov), **done**: `GET /v1/sites/:id/chain` (see Evidence
    engine). Every check is mutation-tested; `CHAIN.md` now documents the
    consistent-rewrite limit alongside truncation.
  - 6.8 (Mon 9 Nov), **done**: `docs/api/evidence.md` for the frontend,
    guarded by `TestAPIDoc`. **M6 is done**, three days after its Fri 6 Nov
    due date. M7 starts with the evidence access log (it was due Mon 9 Nov)
    and runs about three days behind; decide any cuts at the Sun 22 Nov
    checkpoint.
- **Milestone 7, Inspections and checklists** (due Tue 10 Nov): **done Sun
  15 Nov**, five days late.
  - **What it delivers:**
    - the evidence access log and logged photo viewing;
    - checklist templates from the site's regime, versioned append-only and
      locked by hash;
    - inspections that can be started, answered (photos attached),
      completed, corrected (once, on the same checklist) and abandoned;
    - findings with a severity, one per failed item, raised by the
      database at completion.
  - **The database enforces every rule.** Completed and abandoned
    inspections never change for any role. Mutation checks and forced race
    tests cover each step.
  - **End-to-end walk** on the real API, Postgres and MinIO passed twice
    (sign up → photo → inspection → refused completion → late resend
    refused → completion with a finding → photo view → abandon). The
    script is not in the repo; repeat it by hand as in the plan.
  - **Frontend handover:** `docs/api/m7-handover.md`.
  - Plan approved Mon 9 Nov. Decisions:
  - Access log rows for byte views, single-record reads, and one row per
    list request.
  - Fixed core severity list with one-sentence definitions.
  - Photo-on-fail enforced at completion.
  - Only verified, same-site evidence can be attached (foreign keys);
    old photos are flagged, not blocked.
  - Natural keys for responses; 403 for "not your inspection".
  - 7.1 (Mon 9 Nov), **done**: migration 000011 `evidence_access_log`.
    The app may only INSERT and SELECT. A trigger blocks UPDATE, DELETE
    and TRUNCATE for every role, superusers included. Foreign keys pin a
    row's evidence to its site and its user to the org. Nothing writes it
    yet; 7.2 does.
  - 7.2a (Mon 9 Nov), **done**: `GET` evidence writes a `view_record`
    row, and the list writes one `list` row per request (filters and
    count). Refused reads write nothing.
    - New env `TRUSTED_PROXIES` (default none), passed to
      `router.SetTrustedProxies`.
    - `NewRouter` now takes `app.HTTPOptions{RequestTimeout,
      TrustedProxies}`.
    - The user agent is cleaned to what Postgres accepts (valid UTF-8, no
      NUL, at most 512 bytes).
    - The IP is normalised: IPv4-mapped addresses are unmapped and IPv6
      zones dropped.
  - 7.2b (Tue 10 Nov), **done**: `POST …/evidence/:evidenceId/view` (see
    Evidence engine). **The access-log task is complete.**
    - `Store.Open` is renamed `ReadVersion`, and `Store.PresignGet` is new.
    - The presign forces `response-content-type`. The upload's
      `Content-Type` wasn't signed, so without the override a file stored
      as `text/html` was served as HTML (the mutation test showed it on
      MinIO).
    - The upload now signs `Content-Type` too: `PresignPut` takes the
      declared type, so S3 refuses any other and new objects carry the
      verified type. The override stays for objects uploaded before this
      change.
    - `TestEvidenceBytesGuard` is a name-based tripwire. It also fails on a
      new `Store` method or an S3 import outside `storage`.
    - `TestAccessLogFailureFailsTheRead`: with the log's INSERT revoked,
      get, list and view all answer 500 with nothing else.
    - Two new DEPLOY tasks in BUILD_PLAN: S3 access logs, and
      `TRUSTED_PROXIES`.
  - 7.3a (Tue 10 Nov), **done**: `internal/platform/apidoctest` extracted
    from evidence's `TestAPIDoc`, with the same rules (pulled forward from
    7.8). Removing a field, changing a union value or editing a rejection
    row in `evidence.md` still fails the test.
  - 7.3b (Tue 10 Nov), **done**: `GET /v1/sites/:id/checklists`,
    `sites.Service.RegimeInTx`, the severity scale (below), and
    `docs/api/inspections.md`. `regimes.Cadences` is exported for the API
    doc. A test fails if a shipped template uses a response type other than
    `pass_fail_na`.
  - 7.3c (Tue 10 Nov), **done**: template version lock in `shipped.json`
    (`checklist_versions`).
    - The hash covers what an inspector reads (key, title, cadence,
      source ref, items) through its own struct, so adding a field to
      `ChecklistTemplate` doesn't change every hash.
    - It fails on a content change without a version bump, a bump without
      a lock update, a version going down, or a template missing from the
      lock. Each message says what to do.
  - 7.3d (Tue 10 Nov), **done**: template versions are append-only (see
    Layout, `internal/regimes`).
    - A wording fix used to replace v1 with v2, so a stored v1 inspection
      could no longer be checked and an offline v1 start couldn't be
      validated.
    - The hash moved to `regimes.ChecklistTemplate.ContentHash`.
    - The catalogue offers only the latest version of each key, with its
      `sha256`.
    - `checklists.resolveTemplate(ds, key, version, sha256)` accepts any
      shipped version, but only with that version's hash: 400 `"unknown
      checklist template version"` or `"checklist template does not
      match"`. Start (7.5) uses it.
    - **Contract change:** `ChecklistTemplate.sha256`.
    - **7.3 is done.**
- **Decisions for inspections (10 Nov 2026):**
  - **Template hash.** Start sends `template_sha256` from the catalogue,
    and the server checks it against its own hash for (key, version). The
    inspection stores key, version and hash, and responses are created
    from that version's items.
  - **Site status.**
    - An **archived** site refuses new inspections with 409 `"site is
      archived"` (checked on `Site.Status`; `GetSite` doesn't filter
      archived sites).
    - An inspection already in progress when its site is archived can
      still be answered and completed.
    - Reads (list, get, findings) stay allowed on archived sites.
    - A **completed** site accepts new inspections (defects period).
  - 7.4 (Tue 10 Nov), **done**: migration 000012. It has four tables:
    `inspections`, `inspection_responses`, `inspection_response_evidence`
    and `inspection_findings`. It also adds `UNIQUE (org_id, site_id, id,
    status)` on `evidence`.
    - **The guards are triggers that apply to every role**, owner and
      superuser included:
      - a new inspection starts in progress;
      - a correction must point at a completed inspection on the same
        site;
      - a completed inspection changes in no way;
      - an inspection in progress changes only by being completed;
      - the copied item text never changes;
      - findings never change;
      - TRUNCATE is refused.
    - **Completion requires** every item answered, exactly `item_count`
      responses, and a photo on every fail. On completion,
      `inspections_raise_findings` inserts one finding per fail, copying
      its severity.
    - **Photos:** only verified evidence from the inspection's site can be
      attached, enforced by two FKs sharing `site_id`. One of them targets
      `evidence (…, status)` through the constant `evidence_status =
      'verified'`.
    - **Findings** have an FK to the response's `(…, result, severity)`,
      so a finding is always a fail with the same severity.
    - **Answers versus completion:** the response and photo guards lock
      the inspection `FOR SHARE`. A completion therefore waits for open
      answers, and a later answer fails.
      `TestAnswerWaitsForCompletion` and `TestCompletionWaitsForAnswer`
      prove it, and both fail without the lock.
      `TestAnswersRacingCompletion` runs 20 answers against one
      completion: no deadlock, and only successful answers stored.
    - **Grants:** the app can update only the completion columns of
      `inspections` and the answer columns of responses. It can delete
      photo links while in progress. No other UPDATE or DELETE.
    - **RLS:** `rls_test.go` has a new `deleteFrozen` rule. Org C in
      `inspections_test.go` holds the committed fixtures the
      two-transaction tests need.
  - 7.5a (Sat 14 Nov), **done**: start and get an inspection.
    - `PUT /v1/sites/:id/inspections/:inspectionId` starts one under an
      id the device chose. 201 when created; 200 for an identical repeat;
      409 for the id with different details.
    - **Order of checks in start:** site scope, then the existing id,
      then the archived site (409), then the template version and hash
      (400), then `corrects_id` (400). The id check comes before the
      archived check so a retry after archiving still answers 200.
    - It stores the server's own hash for the version, after checking the
      client's equals it, and one response per item of that version.
    - **Lost race:** an insert that hits the primary key retries once and
      answers as a repeat (`errIDTaken`, as in evidence).
      `TestInspectionStartLosesTheRace` forces it with an uncommitted
      identical start; firing concurrent requests alone rarely hits the
      window.
    - `GET /v1/sites/:id/inspections/:inspectionId` returns it with its
      items. It works on archived sites.
    - `sites.StatusArchived` is new. `checklists.NewService` now takes the
      pool.
    - `TestAPIDoc` also checks that the reference quotes every error text.
    - **Contract change:** two new endpoints.
  - 7.5b (Sun 15 Nov), **done**: `GET /v1/sites/:id/inspections?status=&limit=`.
    - Newest first; each summary has `answered_count` and `failed_count`,
      counted in one query. Works on archived sites. The query is
      validated before the site lookup, as evidence's list is.
    - `InspectionHeader` holds the fields `Inspection` and
      `InspectionSummary` share. It's embedded untagged in both, and its
      JSON is unchanged (7.5a's tests compare whole bodies).
    - **Doc-checker gap fixed.** `apidoctest.CheckStruct` used to skip
      every field without a `json` tag. So it would have skipped the
      embedded header, and also an exported field with a forgotten tag,
      which `encoding/json` sends under its Go name. It now follows
      `encoding/json`'s rules, and has its first unit tests.
    - **Contract change:** one new endpoint.
  - **Corrections tightened (Sun 15 Nov):** migration 000013.
    - **One correction per inspection:** `UNIQUE (corrects_id)`.
    - **Same checklist:** `template_key` joins the correction's foreign key
      (`inspections_corrects_fkey`), with a new
      `UNIQUE (org_id, site_id, id, template_key)` as its target.
    - The API checks both first: 400 `"inspection already has a
      correction"` and `"a correction must use the same checklist as the
      inspection it corrects"`. A lost race on the unique key gets the same
      400 (`TestInspectionCorrectionLosesTheRace`, forced with an
      uncommitted correction).
    - **Trade-off:** a correction started by mistake holds the place until
      it's completed, because in-progress inspections can't be abandoned
      yet.
    - Mutation checks: dropping either constraint, or either API check,
      fails a test.
    - **Contract change:** two new 400 texts on start.
  - **Evidence declare race test (Sun 15 Nov):**
    `TestEvidenceDeclareLosesTheRace` forces the lost race with an
    uncommitted identical declaration, as 7.5a does for inspections.
    - It's a test for existing code; no change to declare itself.
    - Removing declare's retry now fails it with 409. The existing
      concurrent-declare test still passed without the retry, so until now
      nothing covered it.
  - 7.6 (Sun 15 Nov), **done**: answer an item,
    `PUT …/inspections/:inspectionId/items/:itemKey`.
    - Only the starter may answer (403), while the inspection is in
      progress (409). An archived site doesn't stop it.
    - The request is the whole answer and replaces the photos. The
      inspection row is locked `FOR UPDATE` first, so answers and
      completion take turns.
    - **Newest answer wins** by `client_answered_at`:
      - older → 409 `"a newer answer is already stored"`;
      - same time, different content → 409 `"a different answer is
        already stored for this time"`;
      - both 409 bodies carry `stored`;
      - an exact repeat → 200, with nothing rewritten.
    - **Device clock:** a `client_answered_at` more than 5 minutes ahead of
      the server is 400 `"client_answered_at is in the future; check the
      device clock"`. Otherwise one phone with a fast clock would block
      every later correction of that item, since the newest answer wins.
    - **Photos** must be verified and on the site. The errors carry
      `evidence_ids`: unknown or another site's → 400, rejected → 400,
      pending → 409.
    - Items show `evidence: [{evidence_id, client_captured_at,
      captured_before_start, attached_at}]`, not access-logged (see
      Conventions).
    - Mutation checks: the starter check, the stale check, the photo check
      and the row lock are each caught.
    - **Contract change:** a new endpoint, `InspectionItem.evidence`, and
      the `AnswerRequest`, `AttachedEvidence`, `EvidenceProblem` and
      `StaleAnswer` types.
  - 7.7 (Sun 15 Nov), **done**: complete an inspection, and see findings.
    - `POST …/inspections/:inspectionId/complete`: only the starter. 201
      when completed, 200 if it already was.
    - Under the row lock it checks every item is answered and every fail
      has a photo. Otherwise 409 with `item_keys`, in template order. The
      000012 trigger checks the same and raises the findings.
    - `Inspection.findings` lists them in template order, `[]` until
      completed.
    - `GET /v1/sites/:id/findings?severity=&limit=`: newest first, each with
      its template and prompt. Works on archived sites.
    - Mutation checks: the completeness pre-check (without it the trigger
      gives a 500), the starter check, and the severity filter are each
      caught. A second completion waits on the lock, then answers 200.
    - **Contract change:** two new endpoints, `Inspection.findings`, and the
      `CompleteRequest`, `InspectionFinding`, `IncompleteInspection`,
      `Finding` and `FindingList` types.
  - 7.8 (Sun 15 Nov), **done**: abandon an inspection, migration 000014.
    - **Status `abandoned`:** final like completed, with
      `abandoned_at`/`abandoned_by`/`abandon_reason` (all set together;
      the reason is 1–500 characters). Answers are kept, no findings are
      raised, and it stays in lists and on get.
    - **Corrections:** `inspections_corrects_once` is now a partial unique
      index (`WHERE status <> 'abandoned'`), so abandoning a correction
      frees its place. An abandoned inspection can't be corrected.
    - **Who:** the starter, an owner or a SHE officer. With a fail, only an
      owner or a SHE officer. `inspections_guard` enforces the fail rule
      too, by reading the abandoner's role in `org_members`.
    - `POST …/abandon`: 201 when abandoned, 200 if it already was, 409 if
      completed. Answer and complete answer 409 `"inspection is
      abandoned"`.
    - Mutation checks: the partial index, the frozen guard, the trigger's
      fail rule, and the API's who-may and fail checks are each caught.
      `TestAPIDoc` caught an error text the doc had wrapped across two
      lines.
    - **Contract change:** a new endpoint; `abandoned` in
      `InspectionStatus` and the list filter (its bad-status text changed);
      `abandoned_at`, `abandoned_by` and `abandon_reason` on `Inspection`
      and `InspectionSummary`; the `AbandonRequest` type.
- **Milestone 8, Incidents and the deadline engine** (due Fri 13 Nov):
  **done Sun 15 Nov**, two days late against the due date, six days
  ahead of the forecast. Full rigour. Plan approved Sun 15 Nov.
  - **Decisions (15 Nov):**
    - **Counting:** "within N days" excludes the basis's local date and is
      due by the end of the last day in the regime's `time_zone`. `due` is
      never extended; `legal_latest` applies Interpretation Act s4 (a last
      day on a Sunday or public holiday moves on). Alerts use `due`. Sources
      in `SOURCES_za_construction_2014.md`. Whether s4 also excludes every
      Sunday and holiday inside the period is open (only commentary found,
      reading it our way); `legal_latest` is shown as "at least until".
    - **COIDA s39** attaches to any injured or dead employee of the
      organisation, first aid included, from `employer_aware_at`. IOD reuses
      that deadline.
    - **GAR 8(3) and s24(3)** are not modelled: clocks always start, with a
      caveat on the GAR 8(1) deadlines.
    - **Several types per version**, clocks are the union (Known spec issues).
    - **Who:** owners, SHE officers and supervisors on their sites submit,
      amend, take statements and record satisfactions; others 403.
    - **Weakening a clock** (withdrawing an open report deadline, or moving
      a report deadline later, satisfied or not) needs an owner or SHE
      officer and a reason; the deadline records who, when and why.
    - **A satisfaction belongs to the duty**, not the row: a basis change
      supersedes the deadline and the satisfaction carries over, judged
      against the corrected date. An owner or SHE officer can retract a
      satisfaction with a reason (append-only), which reopens the duty.
    - **No drafts on the server.** The phone keeps the draft; the server
      holds submitted versions only. Amending restates the whole version.
    - **New holidays** arrive by migration with the proclamation and Gazette
      number. A test fails when the calendar's coverage ends less than two
      years ahead.
    - **Archived sites** accept a new incident only if it occurred before
      the site was archived.
    - **A death** must be classified with at least one reportable type.
  - 8.0 (Sun 15 Nov), **done**: sources and regime data.
    - SOURCES quotes the Public Holidays Act (s2(1), Schedule 1), the two
      proclaimed days in range (29 May 2024, 4 Nov 2026) and Interpretation
      Act s4 and s1.
    - `regime.json` has `time_zone` (validated with `time.LoadLocation`;
      `time/tzdata` is embedded so the container image doesn't matter).
    - `DeadlineRule` has `applies_when` (`incident_type`,
      `employee_injured`, `person_died_after_notice`, `site_work`), each
      with one fixed basis; `after_satisfied` (the notices a later death
      follows) and `caveat`. An incident type may only list `incident_type`
      rules, so reg 3 and reg 4 can never attach to an incident.
    - Mutation checks: dropping the basis check or the taxonomy check each
      fails a test.
  - 8.1 (Sun 15 Nov), **done**: migration 000015, the holiday calendar.
    - `public_holidays` holds one row per day off from 2024 to 2030: 84
      statutory, 8 Sunday substitutes, 2 proclaimed. `kind` and
      `source_ref` say why. A substitute must be a Monday (CHECK).
      `holiday_calendar_coverage` says which dates are complete.
    - Both are read-only to the app and on the RLS allowlist (no `org_id`).
    - `deadline_due(basis_at, period, unit, direction, time_zone,
      jurisdiction)` is the engine's only date arithmetic. It returns
      `due_at`, `due_on`, `excluded_days`, `legal_latest_on` and
      `legal_latest_at`. A day outside the coverage raises `22000`, never
      "no holiday", with one message for a day before it (an old incident:
      the API answers 400) and another for a day after it (the calendar
      needs extending: 500). An unknown zone raises `22023`.
    - Tests in `internal/core/deadlines/calendar_test.go`:
      - 15 worked examples covering each unit and direction, the local
        date, Christmas, a Saturday, a Sunday, the proclaimed 4 Nov 2026,
        a Sunday holiday with its Monday, Easter, and both reg 3/4
        parameter sets.
      - `TestHolidayCalendarFollowsTheAct` regenerates Schedule 1, Easter
        and the Sunday rule in Go, and compares them with the table.
      - `TestHolidayCalendarCoverageAhead` fails when coverage ends less
        than two years from now.
    - Mutation checks: each of 10 is caught (first-day exclusion, Sunday,
      Saturday, holiday extension, coverage, working days, local date, a
      missing substitute row, the grant, the Monday CHECK). Up, down and
      up again verified on a throwaway Postgres.
  - 8.2a (Sun 15 Nov), **done**: migration 000016, incidents.
    - `incidents` (header: never changes except `latest_version`),
      `incident_versions`, `incident_people`, `incident_version_evidence`,
      `witness_statements`. All append-only for every role; TRUNCATE
      refused; RLS forced.
    - **Version order:** the version's AFTER INSERT trigger advances
      `incidents.latest_version` with `UPDATE … WHERE latest_version =
      version - 1`. A gap or a stale number fails. Two submissions of
      the same number queue on the primary key and the second gets 23505.
      A v3 while v2 is open fails at once: Postgres skips the row (its
      committed `latest_version` doesn't match) without waiting.
    - **Frozen at commit:** deferred constraint triggers check
      `people_count`, `evidence_count`, `employer_aware_at` for an
      injured employee, and that a new incident has a version. A row
      added to a committed version breaks its count.
    - Also enforced: `taxonomy_codes` 1+ distinct keys; `amend_reason`
      exactly when version > 1; times not ahead of the server by more
      than 5 minutes; `died_at` not before the incident; a death is an
      injury; no incident on an archived site dated after it was
      archived; photos verified and on the site (FKs); one correction per
      statement, on the same incident. `submitted_at`, `recorded_at`,
      `created_at` are the server's.
    - Tests: `internal/platform/database/incidents_test.go`, including
      forced races. **`SET CONSTRAINTS ALL IMMEDIATE` outlives a savepoint
      rollback**: the test helper resets it.
    - Mutation checks: all 21 caught, including each layer of a guard on its own
      (the advance trigger disabled inside a rolled-back test) and each
      table's truncate trigger with its neighbours' off.
  - 8.2b (Sun 15 Nov), **done**: migration 000017, deadlines.
    - `deadline_duties` (one per incident and rule, for life; holds the
      current `satisfaction_id`), `deadlines` (each computation),
      `deadline_satisfactions`, `deadline_satisfaction_retractions`.
    - **Due values come only from `deadline_due`**, set by the insert
      trigger; the client's are overwritten. A row must be computed in
      the incident's latest version, and starts live. One live row per
      duty (partial unique index).
    - **Closing** (superseded or withdrawn) happens once, only by the
      incident's latest version, later than the computing one. The
      trigger copies who, when and why from that version.
      `superseded_by` is a deferred FK to a row of the same duty.
    - **Weakening** (deferred, so the replacement exists): withdrawing an
      unsatisfied report deadline, or replacing a report deadline with a
      later due time, satisfied or not, needs the version's submitter to
      be an owner or SHE officer (`org_members`). The replacement must be
      computed by the closing version.
    - **Satisfactions:** against the live row, locked `FOR SHARE` so a
      concurrent close is seen. Not in the future, not before the basis.
      One unretracted per duty, held twice: the take trigger's guarded
      UPDATE, and the duty guard. Retraction: owner or SHE officer
      (checked after insert, so RLS answers first), the duty's current
      satisfaction only; it reopens the duty, and the satisfaction stays.
    - `added_by_satisfaction_id`: set on a row that recording a satisfaction
      added (GAR 8(2)); the insert trigger requires a satisfaction of the
      same incident recorded in the same transaction.
    - `deadlines_affected_by_day(jurisdiction, day)` lists live day-based
      deadlines whose window includes a day: what a new holiday could
      move (for the M11 worker).
    - Mutation checks: all 27 caught. Forced races: two satisfactions of one
      duty; a satisfaction against a row being withdrawn.
  - 8.3 (Sun 15 Nov), **done**: `internal/core/deadlines`.
    - `Applicable(ds, facts, duties)` reads `applies_when` (union of the
      types' rules; COIDA for an injured or dead employee, from
      `employer_aware_at`; GAR 8(2) for a death later than a met GAR 8(1)
      notice, from the earliest such death; never `site_work`).
    - `Plan(clocks, duties)`: carry (same basis at microseconds),
      supersede (new basis), withdraw, add (a new duty, or one withdrawn
      before, which keeps its satisfaction).
    - `State(...)`: open, due_now, overdue, satisfied, satisfied_late,
      superseded, withdrawn. A forthwith duty is met by any satisfaction.
    - `repo.go` stores plans (`Apply`) and reads rows with the duty's
      current satisfaction.
  - 8.4–8.6 (Sun 15 Nov), **done**: `internal/core/incidents`, endpoints
    in `docs/api/incidents.md`.
    - **Submit** `PUT …/incidents/:id/versions/:n`. Order of checks: site
      scope, then an identical repeat (200, before anything else, so a
      retry always succeeds), then not-found / not-next / regime, then
      archived, types, photos, then the plan. A non-lead's weakening plan
      is refused before writing (403), with `deadline_due` used to compare
      due times. An amendment locks the incident row (`FOR NO KEY UPDATE`,
      the lock a version insert takes) before reading its deadlines, and
      so does a satisfaction, so the two queue. A version 1 that loses the
      race on the incident's primary key retries once (repeat or 409).
    - **Get, register** (`?type=&reportable=&open_deadlines=&limit=`),
      **witness statements**, **site deadlines** (`?state=`), **deadline
      detail**, **satisfy** (any row of the duty; recorded against the
      live one; re-evaluates the latest version and adds new clocks, i.e.
      GAR 8(2) when the call is recorded after the death; an identical
      repeat answers with the duty's live row), **retract**. A satisfaction
      shows `recorded_after_due` when it was in time but recorded after
      the due time (an offline phone); it isn't refused.
    - Deadline endpoints live in the incidents package for now: every
      deadline's facts come from an incident. `internal/core/deadlines`
      stays regime-agnostic.
    - Tests: `internal/app/incidents_test.go`, 14 tests, including your
      change 1 (a call on day 6, `occurred_at` corrected 2 days earlier:
      satisfied late), a downgrade refused for a supervisor and allowed for
      an owner, GAR 8(2) both ways, and a forced lost race (repeat and
      conflict). Mutation checks on the API's own checks are caught.
    - **Contract change:** eight new endpoints and their types (see
      `docs/api/m8-handover.md`).
  - 8.7 (Sun 15 Nov), **done**: `docs/api/incidents.md` with `TestAPIDoc`
    (every error text, every state, and the incident-type table against
    the regime data); `docs/api/m8-handover.md` for the frontend.
    - **End-to-end walk** on the real API, Postgres and MinIO (a separate
      compose project, `-p siteproof-m8walk`, removed afterwards): sign
      up and invite a supervisor → photo to MinIO and sealed → near miss
      (retry 200) → injury 9 days ago (COIDA and investigation overdue
      when computed) → reclassified to 14 days off (written notice added)
      → loss of a limb today (due end of Sun 22 Nov, legal latest Mon 23
      Nov) → forthwith call recorded → death after the call (GAR 8(2)
      added) → supervisor's downgrade 403 → owner's downgrade withdraws 4,
      kept with who, when and why → statement with the photo → register
      and overdue list → logged photo view. The script is not in the repo.
    - Making `time_zone` required meant adding it to the in-memory test
      regimes in `internal/app/regime_test.go`.
    - One API check is deliberately redundant: refusing a second
      correction of a witness statement. Without it the unique constraint
      gives the same 409 (its mutation survives; the constraint's is
      caught in 8.2a). Likewise the weakening and archived-site checks
      have database twins that answer the same.
  - Review fixes (Sun 15 Nov), each in the step it belongs to:
    - **Satisfy against Submit race** (a 500): both lock the incident; two
      forced tests (`TestSatisfactionAndAmendmentQueue`,
      `TestAmendmentWaitsForSatisfaction`) stop one request with a held
      lock while the other arrives.
    - **Incident before the calendar** (a 500): 400 with its own text,
      checked against `holiday_calendar_coverage`.
    - `recorded_after_due`; a repeated satisfaction answers with the live
      row; rows added by a satisfaction aren't in a version's `changes`.
    - Docs: retracting a GAR 8(1) satisfaction means the next amendment
      withdraws GAR 8(2) and needs a lead (also tested); the s4 open
      question in SOURCES; the forecast recomputed (v1 Mon 14 Dec).
    - Mutation checks: 5 of 5 caught (each lock, the 400 mapping, the
      distinct SQL message, the before-calendar check).

- **Milestone 9, Corrective actions** (due Sun 15 Nov): **done Sun 15
  Nov**, on its due date. Full rigour. Plan approved Sun 15 Nov.
  - **Decisions (15 Nov):**
    - **D1 Every finding is addressed, nothing automatic.** A person raises
      an action; a finding with neither an action nor a waiver is
      *unactioned* (the findings list shows `coverage` and filters on it).
      A lead may waive a **low or medium** finding with a reason
      (append-only; retracted once, by a lead, with a reason). Critical and
      high can't be waived: a fix on the spot is an action closed out with a
      photo. A cancelled action leaves its finding unactioned unless
      something else covers it. Several actions per finding.
    - **D2 Due dates.** A local date (`due_on`), default by severity: critical
      the day raised, high the next day, medium 7 days, low 14 (calendar days
      from the local date of `client_raised_at`). Later than the default
      needs a lead and a reason; afterwards the raiser, the owner or a lead
      move it earlier, only a lead later (with a reason).
    - **D3 Owner:** an active owner or SHE officer, or a supervisor added to
      the site (database, at raise and every reassignment), plus an optional
      free-text `responsible_party`. Reassigning: the raiser or a lead.
    - **D4 Statuses:** open → awaiting_verification (close-out by the owner
      or a lead) → closed (verified by a lead); reject → open; a lead may
      reopen a closed action or cancel one that isn't closed, with a
      reason. A lead verifying their own close-out is allowed and recorded
      `self_verified`.
    - **D5 Close-out photos:** verified, on the site, at least one; refused
      if taken more than 5 minutes before the source time or if one of the
      source's own photos; taken before the raise is accepted and flagged
      `captured_before_raised`.
    - **D6 Incident actions** link to the version they were raised against,
      which must be the latest then; later versions never touch them.
    - **D7 Corrections:** a finding is superseded once its inspection has a
      completed correction (`corrected_by`). New actions and waivers only on
      findings that aren't superseded. Old actions are kept and cover the
      correction's finding for the same item only if its severity is the
      same or lower; otherwise it is unactioned, a waiver never carries over,
      and the old action shows `review: severity_raised` (or
      `item_not_failed` if the correction passes the item).
    - **D8 Overdue:** the M8 rule without the s4 extension: due by the end of
      `due_on` in the regime's `time_zone`; open and past `due_at` is
      overdue; awaiting verification never is (`awaiting_since` says how
      long it has waited). Closed with the close-out submitted (device time)
      at or after `due_at` is `closed_late`.
    - **Defaults not put to a decision:** an archived site refuses new
      actions and waivers (409); events, close-outs and reads still work.
      Reassigning and moving a due date work while awaiting verification.
      An action's severity never changes.
  - 9.1 (Sun 15 Nov), **done**: `Finding.corrected_by` on `GET …/findings`:
    the completed correction's id, null while there's none or it's in
    progress or abandoned. **Contract change.**
  - 9.2a (Sun 15 Nov), **done**: migration 000018.
    - `corrective_actions` (source, severity, raiser, time zone; never
      change) with a copy of the current state, and `corrective_action_events`
      (append-only; each records who, when, why, and the state after it).
      The header's state can only become its next event's (the
      `incidents.latest_version` pattern: the advance trigger's
      `UPDATE … WHERE event_count = seq - 1`, under the row lock that
      serialises an action's events).
    - Functions: `severity_rank`, `action_default_due_days`,
      `action_local_date`, `action_due_at`, `action_site_member`,
      `action_lead`. Every check of D2, D3, D4 (open/cancel part) and D6 is
      a trigger, for every role; a raise takes `FOR SHARE` on the finding's
      correction and on the incident, so it queues against a completing
      correction or an amendment.
    - Tests: `internal/platform/database/actions_test.go`, with forced
      races (two events; a raise against a correction completing, both
      orders; a raise against an amendment, both orders).
    - Mutation checks: 48 of 50 caught on the first run. The two truncate
      mutations were wrong (an AFTER TRUNCATE trigger still refuses);
      dropping the triggers instead is caught. `action_lead`'s active check
      is redundant for events (the actor must be an active site member
      first) and is caught by the waiver test. A `due_at` computed only by
      the raise event was caught after adding a test of the header alone.
  - 9.2b (Sun 15 Nov), **done**: migration 000019.
    - `corrective_action_closeouts` and their photos (append-only; photo
      count and the closeout_submitted event checked at commit), the
      close-out event kinds, `pending_closeout_id` and `awaiting_since` on
      the header, `finding_waivers` (one live per finding; retraction a
      one-way change), `finding_coverage` (the only implementation of D1/D7
      coverage) and `action_review`.
    - The event trigger now takes `FOR NO KEY UPDATE` (as an amendment
      does), so a close-out row's foreign-key check doesn't wait on it.
    - The RLS fixtures' finding is medium (so it can be waived); its action
      has a close-out, so `corrective_action_events` has two rows per org
      (`rlsRows`).
    - Mutation checks: 61 on 000019 plus three re-runs for 000018 (the
      truncate triggers dropped, `action_lead`'s active check); 63 of 64
      caught. The survivor was the `corrective_actions_awaiting` CHECK,
      which the guard covers; it is now caught by
      `TestAwaitingCheckOnItsOwn` (guard off), so 64 of 64. Run in a scratch
      copy of `construction_db`, so other tests could run meanwhile.
    - Forced races: two close-outs; verify against cancel; two waivers; a
      waiver against a correction completing.
    - Up, down 2 and up again verified on a throwaway Postgres.
  - 9.3–9.5 (Sun 15 Nov), **done**: `internal/core/actions` and the
    findings list's `coverage`, `covered_by`, `waiver_id` and `?coverage=`.
    - Endpoints in `docs/api/actions.md`; every write is a `PUT` under a
      device id (a raise's event id is the action's, a close-out's event id
      the close-out's), and an identical repeat answers 200 before any
      other check.
    - `GET /v1/actions` is the first list across sites, scoped like
      `GET /v1/sites` (supervisors: their sites).
    - Tests: `internal/app/actions_test.go`, with forced races through the
      API (two close-outs; a close-out against a reassignment; a close-out
      while a correction completes, which share no lock; a raise losing the
      race on the primary key).
    - Mutation checks on the API's own checks: 31, plus the raced-raise
      retry and three on `TestAPIDoc`. All caught except two by design: the
      superseded-finding and archived-site checks on raise have database
      twins that answer the same 409 (the raise retries once and keeps the
      database's reason), as M8's weakening and archived checks do. The
      first run showed a test gap (no supervisor who was neither raiser nor
      owner moving a due date earlier), now covered.
    - A raise that loses a race to a correction, an amendment or an
      archiving is retried once, so the answer names it (with
      `latest_version` for an amendment): `TestRaiseRacesAmendment`,
      `TestRaiseRacesCorrection`.
    - **Contract change:** eight new endpoints, a changed findings list
      (see `docs/api/m9-handover.md`).
  - 9.6 (Sun 15 Nov), **done**: `docs/api/actions.md` with `TestAPIDoc`
    (types, every error text, every state and review flag, the default due
    table against `DefaultDueDays`), `docs/api/m9-handover.md`, and the
    end-to-end walk.
    - **End-to-end walk** on the real API, Postgres and MinIO (a separate
      compose project, `-p siteproof-m9walk`, removed afterwards), 31 steps,
      each with the expected status: sign up and invite a supervisor →
      five photos to MinIO and sealed → an inspection failing one item
      (high) with its photo → the finding unactioned → an action raised and
      assigned (repeat 200; a supervisor's later due date 403) → close-outs
      refused with no photo, with the fail's own photo and with a two-day-old
      photo → a close-out with a new photo (awaiting, `awaiting_since`) → the
      supervisor's verification 403, the owner's 201 (closed) → an action
      dated three days ago on the site's and the supervisor's overdue lists →
      a low finding waived, a high one refused → an incident action on v1,
      the incident amended to v2 (the action untouched, showing v1 against
      v2; a new raise on v1 is 409 with `latest_version`) → a correction at
      critical: the original superseded, the correction's finding
      unactioned, the old action flagged `severity_raised`, a raise on the
      superseded finding 409, one on the correction's 201 → no unactioned
      findings left → a logged photo view (`view_bytes` row). The script is
      not in the repo.
    - The walk's fail photo was taken before the item was answered, so step
      10 met the age rule first ("taken before the action's source"); the
      source-photo rule is tested in `internal/app`.
  - Review fixes (Sun 15 Nov), each in the step it belongs to:
    - **Action ids in another case.** Event and close-out read the action id
      from the URL as a UUID (malformed: 404 `"action not found"`) and use
      its canonical form, so a retry with an upper-case id is still a repeat
      (200), not 409. Tested for both; the mutation (raw id back) is caught.
    - **A supervisor taken off a site** can't record events or close-outs on
      its actions (404 `"site not found"`) and no longer sees them in
      `GET /v1/actions`; an action they owned stays theirs until a lead
      reassigns it (not back to them: they're no longer eligible).
      `TestRemovedSupervisor`.
    - **Docs:** `severity_raised` now says plainly that the correction's
      finding needs its own action (the old one doesn't cover it, even if
      re-dated), and that re-dating or cancelling the old one is separate.
    - **BUILD_PLAN:** the default due days join the severity wording in the
      practitioner review.
    - **Known flake, unexplained:** `TestIncidentSubmitAndGet` (M8) failed
      once in a full `go test -p 4 ./...` on Sun 15 Nov; its error text was
      lost (the command filtered it out). It then passed 96 times: 50 alone,
      40 alongside the evidence, storage and database packages, and 6 full
      `-p 4` runs. It sends one request at a time, so a race in the code is
      unlikely; the suspect is a MinIO or Docker Desktop stall under load
      (its photo upload fails on anything but 200, and Docker Desktop
      refused container starts twice that evening). `putUpload` now reports
      MinIO's status, headers, body and the elapsed time, so the next
      occurrence names its cause. Keep whole logs when hunting it.
    - **`go test -count=N` (N > 1)** failed from the second run in the
      database, storage and evidence packages: committed fixtures used fixed
      ids. Fixed in 10.0.

- **Milestone 10, Toolbox talks and site diary** (due Tue 17 Nov): **done
  Mon 16 Nov**, a day early, not yet reviewed. Plan
  approved Mon 16 Nov. Rigour: full for signed attendance, the paper rule,
  the diary's closing, conflicts and addenda; light for the rest.
  - **Decisions (16 Nov):**
    - **D1 Attendee identity:** a name as written at the talk (required),
      optional firm and clock number, no ID number. M11 links attendance to
      a worker through its own append-only table; the signed row never
      changes.
    - **D2 Signature:** a tap on the logged-in presenter's or supervisor's
      phone (`tap`), recording device time, server time, device and account.
      It proves the account recorded the name as present then, not identity.
      `paper`: names from a photographed signed register; a talk with any
      paper attendance needs a `paper_register` photo (database-enforced).
    - **D3 Topics:** `toolbox_topics` in the regime data (8–10, each with a
      CR 2014 `source_ref` quoted in SOURCES, locked in `shipped.json`); a
      talk has an optional `topic_key` and a required, editable title. No
      content library.
    - **D4 Diary home:** `internal/editions/construction/diary`, under
      `/v1/construction/sites/:id/diary`; another regime's site is 404.
      Toolbox talks are core (`internal/core/toolbox`).
    - **D5 Writers and conflicts:** owners, SHE officers and supervisors on
      the site. Each save restates the diary as an append-only revision; the
      newest by device time is current (5-minute future guard). A revision
      not based on the current one opens or extends a conflict (its ids
      shown); only a revision based on the newest of them clears it.
    - **D6 Midnight:** saved on the device before local midnight and
      received within 48 hours: part of the original, flagged
      `received_after_close`. Otherwise 409, add an addendum. A diary with no
      revision yet may get one saved after midnight (a late diary, with a
      reason), sealed on arrival. An on-time revision arriving in the grace
      is still accepted after a late one (a conflict that can no longer be
      cleared, left visible).
    - **D7 Addenda:** by diary writers, on a closed diary only, with a
      reason (1–500 characters), optional sections and photos; append-only.
    - **D8 Delays and instructions:** structured rows with stable
      device-chosen ids; JBCC links to them later by a person's choice.
      Nothing becomes a contract instruction automatically.
    - **D9 Labour:** `{id, firm, own_team, trade?, headcount}` rows, free-text
      firms; a read of the site's firm names for autocomplete.
    - **D10:** critical-path and delayed-effect flags on weather,
      `expected_not_received` deliveries, plant hours working and standing,
      a talk's end time; all optional.
    - **Defaults not put to a decision:** a talk's header (topic, notes,
      start) can change until its first signature, then only `ended_at` may
      be set, once, and photos added. A signature counts from the start to
      the end, or 12 hours after the start while there's none (000023,
      review). The same name, firm and clock number twice on one talk is
      409, with a hint (000023, review). A retraction: once, by the recorder or a lead, with a
      reason. Archived sites take talks and diaries only for days before
      the archive date; signatures, addenda and reads still work. Headcount
      suggestion: distinct signed, unretracted names (with clock number) in
      the day's talks, stored on each revision and shown live.
  - 10.0 (Mon 16 Nov), **done**: fresh fixture ids. Committed fixtures in
    the forced race tests take `fresh()` (a new UUID); org C's raise event
    takes the action's id (`raiseSeq` parsed a UUID's tail as a number).
    The chain vectors (`TestRecomputeSQL`) fix their ids, so they're seeded
    once per process; storage test objects and buckets get a per-run suffix.
    `go test -count=3` passes on the database, storage and evidence
    packages (the second run failed 15, 3 and 1 tests before).
  - 10.1 (Mon 16 Nov), **done**: the plan, D1–D10 and the Known spec
    issues (above); BUILD_PLAN's M10 items restated with the full rules.
  - 10.2 (Mon 16 Nov), **done**: `toolbox_topics.json`, a sixth regime
    file: 9 topics, each quoting its CR 2014 regulation in SOURCES (reg 10,
    13, 16, 23, 24, 25, 27, 28, 29; PPE and induction left out, with
    reasons), plus POPIA s1's "biometrics". Keys locked in `shipped.json`;
    `TestToolboxTopicsQuotedInSources` ties each key to its SOURCES row.
    Mutation checks: 3 of 3 caught.
  - 10.3 (Mon 16 Nov), **done**: migration 000020 (see Layout,
    `internal/core/toolbox`).
    - `toolbox_talks` (editable until the first signature, then only
      `ended_at`, once; `talk_date` from the copied zone),
      `toolbox_talk_evidence` (`photo` or `paper_register`, verified and
      same site by FK), `toolbox_attendance` (a stored `identity_key` makes
      the same name and clock number unique per talk),
      `toolbox_attendance_retractions` (one per signature: the recorder or a
      lead on the site). All append-only and untruncatable for every role.
    - Paper attendance needs a register photo, checked at commit.
    - **Who may write is checked AFTER the insert** (the M9 pattern): RLS's
      `WITH CHECK` runs after BEFORE triggers, and another org's members
      are invisible, so a BEFORE check would answer a cross-tenant row with
      the wrong error.
    - Forced races: two signatures of one name; a signature against a
      header edit, both orders (the signature holds the talk `FOR SHARE`);
      two retractions.
    - Mutation checks: 34 of 34 caught. The first run found one survivor
      (the retractor's site membership: every off-site retractor in the
      tests was also neither recorder nor lead), now covered by a recorder
      taken off the site. One mutation was invalid at first (a foreign key
      with no matching unique key, so the migration failed) and was redone.
  - 10.4 (Mon 16 Nov), **done**: `internal/core/toolbox`, endpoints in
    `docs/api/toolbox.md` (seven). An edit locks the talk row first, so it
    and a signature queue. A signature that loses its insert race (on
    either unique key) retries once and answers as a repeat.
    `TestToolboxSignLosesTheRace` forces it. **Contract change:** seven new
    endpoints.
  - 10.5 (Mon 16 Nov), **done**: migration 000021.
    - `site_diaries` (one per site and local day; `opens_at`, `closes_at`
      from the copied zone), `site_diary_revisions` (append-only, numbered
      by arrival), `site_diary_revision_evidence`.
    - **One definition of the current diary:** `site_diary_replay` replays
      the revisions in arrival order (D5: a revision based on the head and
      newer than it clears the conflict; anything else joins it, and the
      newest by device time is the head). The header guard refuses any
      state that isn't exactly the replay, moved on by one revision.
    - D6 in the revision trigger, under the diary row's lock: future and
      before-the-day times, the 48-hour grace (`site_diary_grace()`), and a
      save after midnight only as a diary's first revision, with a reason.
    - Forced races: two revisions on one base, both orders; two phones
      creating the day; a late diary against an on-time save, both orders.
      A second phone's `INSERT … ON CONFLICT` on the diary waits on the
      first's uncommitted update, before the revision's own lock.
    - Mutation checks: 37 of 37 caught. The first run left the guard's
      head, conflict, late and count comparisons uncaught: every test
      broke the count first. `TestSiteDiaryHeaderGuard` now holds the row
      back one revision and tries each wrong part on its own, and a
      two-revision jump.
  - 10.6 (Mon 16 Nov), **done**: migration 000022, addenda (only once the
    server's clock is past `closes_at`; reason required; must add a note,
    sections or photos; photo count frozen at commit; append-only).
    Mutation checks: 10 of 10 caught. Up, down 2, up verified on a
    throwaway Postgres for 000020–000022.
  - 10.7–10.8 (Mon 16 Nov), **done**: `internal/editions/construction/diary`
    (see Layout), endpoints in `docs/api/diary.md` (six). Section problems
    answer 400 with `section`, `row` and `field`. A revision that loses its
    insert race retries once (`TestDiaryRevisionLosesTheRace`);
    `TestDiaryOnlyOnConstructionSites` builds a registry with a mining test
    regime and checks its site is 404. **Contract change:** six new
    endpoints, the first under `/v1/construction`.
  - **API mutation checks** (10.4, 10.7, 10.8): toolbox 8 of 11, diary
    service 13 of 16, section validation 8 of 8 caught. The six survivors
    are by design: pre-checks with database twins (paper register photo,
    signing window, editing a signed talk, a closed diary, the grace, an
    addendum on an open diary) that answer the same through `mapRule`, as
    M8's and M9's twins do. Nine mutations first failed to compile (a
    condition replaced by `false` left a variable unused) and were redone
    as `false && …`; a run's results are now checked for build failures.
  - 10.9 (Mon 16 Nov), **done**: `docs/api/toolbox.md`, `docs/api/diary.md`
    (both under `TestAPIDoc`), `docs/api/m10-handover.md`, BUILD_PLAN ticked
    and the forecast recomputed (v1 Thu 10 Dec).
    - **End-to-end walk** on the real API, Postgres and MinIO (a separate
      compose project, `-p siteproof-m10walk`, removed afterwards), 45
      steps, each with its expected status: sign up and invite a supervisor
      → a talk on a regime topic with a sealed group photo → three people
      tap to sign, the phone's retry 200, the same person under a new id 409
      → a paper name before the register photo 409, after it 201 → a topic
      change after signatures 409, the end time 200 (4 signed, 2 photos) →
      today's diary with only the minimum, then every optional section and
      a photo → headcount 12 entered beside 4 suggested, the talk linked →
      an edit before midnight 201, an addendum on the open diary 409 →
      yesterday's diary saved 23:50 and received today 201
      (`received_after_close`) → an edit after midnight 409 → an addendum
      201, the original untouched → the supervisor on site B 404 (diary and
      talk) → the registers, revisions, firms → a logged photo view (one
      `view_bytes` row). The script (Node) is not in the repo.
    - `go test -p 4 ./...` passes; `go test -count=3` on the database
      package passes with the M10 tests.
  - **Review fixes (Mon 16 Nov), migration 000023:**
    - **Same-name workers.** `identity_key` is name|firm|clock number, each
      through `toolbox_norm` (whitespace runs to one space, trimmed,
      lowered). `toolbox.IdentityKey` is the same in Go, and
      `TestIdentityKeyMatchesDatabase` compares it with the generated column
      (case, tabs and newlines, a missing firm or clock number, accents). A
      second signature of the same person is 409 with a `hint` to add a firm
      or clock number. `toolbox_norm` lowers by the database's collation;
      the test database is en_US.utf8, and production must be a UTF-8 one
      too, or accented names would compare differently in Go.
    - **Night shifts.** A signature counts from `started_at` to `ended_at`,
      or to `started_at` + 12 hours (`toolbox_signing_window()`, mirrored by
      `toolbox.SigningWindow`) while there's no end, across midnight. An end
      time is at least the start, at most 12 hours after it, and not before
      a signature that stands. Each bound has its own message. The diary
      still counts a talk on `talk_date`. `TestSigningWindowAgrees` runs the
      same cases through the Go check, a direct insert (the trigger) and the
      API. Forced races: two identical signatures through the API (one 201,
      one 409, one row); an end time against a later signature, both
      orders.
    - 000023 supersedes 000020's signing-day rule, its key and its
      `ended_at > started_at` check; those mutation results of 000020 now
      describe the replaced code.
    - Not done: an addendum resolving a conflict (BUILD_PLAN, M10 open
      item); it would need addenda in `site_diary_replay` and the header
      guard.
    - Mutation checks: 000023 12 of 12 caught; Go 9 of 10 (the end-time
      pre-check survives by design: its database twin answers the same).
    - **Near-midnight flake fixed:** "the day hasn't begun" was tested with
      tomorrow, which falls inside the 5-minute clock leeway in the last 5
      minutes of a day (it failed at 23:57). Both tests now use the day
      after tomorrow. Other diary tests compute "today" and "yesterday" at
      call time, so a run that straddles midnight can still flake.

- **Milestone 11, People and documents** (due Fri 20 Nov; forecast Thu 19
  Nov). Plan approved Wed 18 Nov. Rigour: light for the worker register,
  vault, safety file and appointments; full for the file seal, the sign-in
  rules (one open sign-in, distinct counting, double taps, the identity-key
  match), reminders (once only, restart, two workers) and the holiday
  recompute.
  - **Decisions (18 Nov):**
    - **D1 Org-level types.** Competencies, medicals and company documents
      belong to the org, but a regime belongs to a site. Each record stores
      the `regime_code` it was typed against, validated against that data
      set (`GET /v1/regimes/:code/types`). Site-level records use the
      site's regime.
    - **D2 Homes** (Rev 4 §5.2): core `files`, `workers`, `attendance`,
      `vault`, `notifications`; edition `safetyfile`
      (`/v1/construction/sites/:id/safety-file`) and `appointments`
      (`/v1/construction/sites/:id/appointments`; CR 2014 reg 8
      appointments are per site). Versioned documents are core mechanics
      used by vault and safetyfile.
    - **D3 Rigour** as above.
    - **D4 Document versions have their own hash, not the evidence
      chain.** A `files` primitive copies evidence's flow (device id,
      presigned PUT signing hash, length and type, server re-hash of the
      stored S3 version, frozen, Object Lock, logged view). Org documents
      have no site (the chain is per site), documents are PDFs, and order
      comes from append-only version numbers; M12's pack lists the hashes.
      `application/pdf`, `image/jpeg`, `image/png`, at most 20 MiB.
    - **D5 Worker identity:** `identity_key` as M10's (`toolbox_norm` of
      name, firm, clock number), unique per org, active or not. Leads edit;
      supervisors create. No history table, no ID numbers, no photo.
    - **D6 Medicals:** outcome (`fit`, `fit_with_restrictions`, `unfit`),
      `examined_on`, `expires_on`, optional practice number, the document.
      No restriction text, findings or diagnoses. The document: owner and
      SHE officer only, every view logged (Known spec issues).
    - **D7 Signature links:** an append-only link table; automatic at
      signing when the identity key matches a worker, manual by a lead,
      unlinked by a row with a reason. No bulk backfill.
    - **D8 Diary labour rows:** optional `worker_ids` in new revisions
      (each once, at most `headcount`); the headcount is unchanged.
    - **D9 Competencies:** regime type, `issued_on`, `expires_on` as the
      type says, optional number and issuer, a required document. Renewal
      is a new record superseding the old (one successor, same worker and
      type); a mistake is retracted by a lead with a reason.
    - **D10 Validation** for ONBOARD's CSV: pure `ValidateWorker` and
      `ValidateCompetency` returning field problems, and `CheckRows` for
      identity-key clashes in the caller's transaction.
    - **D11 Every sign-in is a register worker.** A tap sends `worker_id`;
      on the spot sends a new worker, created in the same transaction, or,
      if its identity key exists, that worker is signed in with
      `matched_existing: true` and the worker shown. "Different person":
      retract that sign-in and sign in a new worker with a clock number. A
      retracted sign-in counts nowhere.
    - **D12 Sign-out is optional.**
    - **D13 Nothing happens at midnight.** A sign-in counts on the local day
      it began; a sign-out can be recorded up to 16 hours after it. One open
      sign-in per worker per site (no sign-out, not retracted, within 16
      hours), checked under the worker row's lock; a double tap is 409 with
      the open sign-in's id.
    - **D14 Two sites at once: allowed** and flagged. The gate's phone is
      often offline, so refusing on sync would throw away a presence record.
    - **D15 Late arrivals:** the phone's time decides the day and the order
      (5-minute future guard); accepted whenever they arrive, flagged
      `received_after_close` after the diary's 48-hour grace. No sign-in
      inside another recorded interval of the worker on the site.
    - **D16 Expected:** a site roster (a first sign-in adds the worker;
      leads and the site's supervisors add or remove, append-only).
    - **D17 Toolbox `not_signed`:** read only; workers signed in on the site
      that day before the talk ended and not linked to a signature of it.
    - **D18 Never refuse a sign-in;** carry warnings (no valid medical, a
      required competency expired).
    - **Headcount:** `site_headcount(site, day)`, distinct people among the
      day's sign-ins and talk signatures (unretracted); a person is the
      linked worker where there is one, else the identity key.
    - **D19 Documents:** (org [, site], type, title), several per type;
      append-only numbered versions with file, issuer, reference,
      `issued_on`, `expires_on`. The H&S file read shows each required type
      `present`, `missing` or `expired`.
    - **D20 Who:** vault, owner and SHE officer; safety file, leads write and
      supervisors read their sites. BILL's gate goes on the vault route
      group; the PC cross-org read is a later RLS policy. Neither is built.
    - **D21 Appointments** per site: a register worker, a type from the site
      regime, `appointed_on`, optional `expires_on`, a required document,
      supersede and retract as D9. No letters, no gap detection.
    - **D22 Channels:** in-app (the `notifications` row) and email (SMTP
      from `SMTP_URL`, Mailpit locally, log-only without it) behind one
      interface. SMS, WhatsApp and push are BUILD_PLAN tasks.
    - **D23 Recipients** (both channels):
      - incident deadlines: the version's submitter, owners, SHE officers,
        the site's supervisors;
      - overdue actions: the action's owner and raiser, then SHE officers
        at +1 day and owners at +3;
      - stalled verifications (more than 2 days): owners and SHE officers;
      - competency and medical expiries: owners, SHE officers and the
        supervisors of sites where the worker is on the roster;
      - appointment and H&S file expiries: owners, SHE officers and the
        site's supervisors;
      - company documents: owners and SHE officers;
      - a job that didn't complete: logged at error and `/health` reports
        `jobs: stale`, not a tenant notification.
    - **D24 Redis decides when, Postgres decides whether.** Redis holds the
      schedule, a per-job lock with a token and a heartbeat (go-redis).
      Notifications are unique on (recipient, kind, subject, threshold).
      The worker runs per org under RLS (`worker_org_ids()`, SECURITY
      DEFINER). Every run writes `job_runs`; a job with no success for 2×
      its interval is stale. The holiday recompute adds a `recomputed`
      close kind to `deadlines` (no incident version; why = the holiday's
      `source_ref`), once per org per holiday.
    - **D25 Lead times** (`reminders.json`, product defaults):
      - competencies, medicals, appointments and H&S file documents: 30, 14
        and 7 days before and on the day;
      - company documents: 60, 30 and 7 days before and on the day (Rev 4
        §2.8);
      - incident deadlines: 2 days before, on the due day and overdue
        (forthwith at once);
      - actions: escalation at 0, 1 and 3 days overdue; a verification
        stalls after 2 days.

      Per-org settings aren't built.
    - **D26 Once only.** A restart or a second worker inserts nothing new
      (`ON CONFLICT DO NOTHING`). An email outbox row goes pending →
      `sending` (claimed `FOR UPDATE SKIP LOCKED`, committed) → sent or
      failed; one left in `sending` is marked `unknown` and never resent
      (at most once). A superseded or retracted item leaves the due-item
      functions, its pending emails are cancelled, and its notifications
      show `subject_state: "superseded"`.
  - **Steps:**
    - 11.0 plan;
    - 11.1 regime data (`workforce.json`, `documents.json`,
      `reminders.json`) with SOURCES;
    - 11.2 files (000024);
    - 11.3 workers migration (000025);
    - 11.4 workers API;
    - 11.5 sign-in migration (000026);
    - 11.6 sign-in API, with the toolbox and diary changes;
    - 11.7 documents, vault and safety file (000027);
    - 11.8 appointments (000028);
    - 11.9 notifications migration and the holiday recompute (000029);
    - 11.10 `cmd/worker`, Redis, email;
    - 11.11 notifications API;
    - 11.12 handover, BUILD_PLAN and the end-to-end walk.

    If 11.9–11.10 run late, the holiday recompute is the piece to move
    after M12.
  - 11.0 (Wed 18 Nov), **done**: this plan, the Known spec issues, and
    BUILD_PLAN's M11 items restated.
  - 11.1 (Wed 18 Nov), **done**: `workforce.json` (7 competency types, 16
    appointment types, the medical rule), `documents.json` (7 site, 6 org
    types), `reminders.json`; loader and validation; keys locked in
    `shipped.json`; SOURCES quotes the CR 2014 text read from the PDF.
    - **Findings:** Rev 4's "reg 7(8)" is right; "valid for one year" is not
      in the law (Annexure 3 has one date), so it is a product default.
      Annexure 3 has an ID number field we don't store.
    - **Gaps:** the LGS, CIDB and SARS texts were not readable (SOURCES,
      Gaps M11).
    - `TestWorkforceTypesQuotedInSources` ties each key to its row (2 of 2
      mutations caught).
  - 11.2, **done**: migration 000024 and `internal/core/files`.
    - The freeze and append-only log hold for every role.
    - `complete` checks size, hash, then type (PDF `%PDF-`, images decode),
      max 20 MiB.
    - The archtest bytes guard now allows a list of files per method.
    - `evidence.Client` exports `LogIP` and `LogUserAgent`.
  - 11.3–11.4, **done**: migration 000025 and `internal/core/workers`.
    - **Records:** retraction is set-once columns, with a lead check in the
      guard. One live successor is a partial unique index, so a retracted
      renewal frees its place.
    - **`toolbox_attendance_person(attendance)`** is the one definition of
      who a signature is: its live link, else the same-key worker unless
      unlinked from them, else its key.
    - **Toolbox:** `Sign` auto-links in its transaction, and `Attendance`
      gains `worker_id`.
  - 11.5–11.6, **done**: migration 000026 and `internal/core/attendance`.
    - **One rule:** no sign-in at a time inside another of the worker's
      standing intervals on the site (open = 16 h without a sign-out),
      checked under the worker row's lock.
    - **Sign-outs:** after the sign-in, within 16 h, not after the next
      sign-in.
    - **Roster:** a sign-in adds the worker; `absent` ignores entries made
      only by retracted sign-ins (a "different person" mistake).
    - **Toolbox `not_signed`;** diary labour `worker_ids`, checked against
      the register.
    - **Forced races:** a double tap held open (DB and API); two phones
      adding the same person on the spot (the second matches the first).
  - 11.7, **done**: migration 000027, `internal/core/documents`, vault and
    safety file.
    - **Versions** use the `latest_version` advance pattern, and a document
      is saved with version 1 (checked at commit).
    - **Files** must be of the document's scope and site (two FKs, MATCH
      SIMPLE for the site one).
    - **Forced race:** two version-2 saves.
    - **Edition routes** check the site's edition in `construction.onSite`.
  - 11.8, **done**: migration 000028 and the edition's `appointments`,
    reusing 000025's record triggers.
  - 11.9–11.11, **done**: migration 000029, `internal/core/notifications`,
    `internal/platform/cache`, `internal/platform/mail` and `cmd/worker`.
    - **The reminder query:** `notifications_due(p_now, regime, zone, lead
      times…)` is the one definition of what is due, testable at any
      `p_now`. It only sees current subjects, so a renewal stops reminders.
    - **The recompute:** `deadlines_recompute` closes live, unsatisfied
      rows as `recomputed`. The guard allows that only under its setting,
      never for a satisfied duty; the replacement keeps the rule's inputs.
    - **Recompute records:** `holiday_recomputations`, one per org and
      holiday.
    - **System table:** `job_runs` is on the RLS allowlist.
    - **Email claim:** `SKIP LOCKED`, plus `status = 'pending'` re-checked
      outside the subquery.
    - **Versions:** go-redis is pinned to v9.22.0 (v9.23 needs Go 1.26), and
      the testcontainers redis module is v0.44.0.
  - **Mutation checks** (a scratch runner: exact-string mutation, the named
    tests, restore): **36 of 37 caught.**
    - **Caught, by area:** sign-in 8 (the covering check, the worker lock,
      retracted sign-ins standing, the window, sign-out after the next
      sign-in, the paper rule, the API pre-check, the on-the-spot retry);
      distinct counting 4; the identity-key match 4 (firm in the key, the
      auto-link key check, `MatchOrCreate`, toolbox's auto-link join); once
      only 6 of 7; the holiday guard 6; the file seal 7.
    - **First run:** `SKIP LOCKED` survived, a real gap. Without it, a second
      sender waited, then re-claimed a 'sending' row and sent it again. Fixed
      by the outer status re-check plus `TestEmailClaimSkipsLockedRows`
      (forced), and now caught.
    - **Survivor by design:** removing that outer re-check, which only
      matters without `SKIP LOCKED`.
    - Two mutations first failed to compile and were redone.
  - 11.12, **done**: docs and the end-to-end walk.
    - **Docs:** `docs/api/{files,workers,attendance,documents,appointments,notifications}.md`
      (each under `TestAPIDoc`); toolbox.md and diary.md updated;
      `docs/api/m11-handover.md`.
    - **Migrations:** up, down 6 and up again on a throwaway Postgres.
    - **End-to-end walk** on the real API, worker, Postgres, MinIO, Redis and
      Mailpit (compose project `-p siteproof-m11walk`, removed afterwards),
      49 steps:
      - a worker, a licence and a medical (PDFs to MinIO, sealed);
      - a sign-in, a double tap 409 naming the first, someone new on the
        spot with a warning, a sign-out, the day's headcount;
      - the vault's LGS, the H&S file's plan (present), an appointment;
      - Redis claims dropped to run the jobs now: two reminders and two
        emails in Mailpit, a second run adding nothing;
      - a renewal turning the old reminder superseded;
      - `/healthz/jobs` 200, then 503 `stale: ["emails"]` two minutes after
        the worker stopped.
    - **Found by the walk:** the worker ran its jobs in map order, so a new
      reminder's email could wait a minute. Now holidays, reminders, then
      emails, in one tick.
    - The script (Node) is not in the repo.
    - `go test -p 4 ./...` passes.

  - **Review fixes (Thu 19 Nov), migrations 000030-000035**, each its own
    commit after step 11.12:
    - **Email never recorded sent when it wasn't** (000033; full).
      - Without SMTP_URL the worker refuses to start unless EMAIL_MODE=log.
      - Log mode records 'logged', never 'sent' (sending -> logged in the
        guard).
    - **Reminders say who and what** (000034).
      - notifications_due takes p_labels (the regime's labels), and titles
        name the worker, type and site.
      - Emails are one plain sentence (`notifications.Render`): no codes,
        no medical outcome.
    - **The day register for past days** (000032).
      - `worker_history` (append-only, by trigger) and
        `site_absent(site, day, zone, lapse)`: the roster as it stood
        that day, the worker's state then.
      - Sign-in-added entries lapse after reminders.json's
        `roster_lapse_days` (14).
    - **One sign-in at a time, any arrival order** (000031; full).
      `site_sign_in_ends_at` is the earliest of the sign-out, 16 h or the
      next sign-in, and `SignIn.ends_at` shows it.
    - **Documents and their current version can be retracted** (000035).
      - `document_current_version` is the highest standing version.
      - Readiness and reminders ignore retracted documents.
    - **Holiday recompute** (000030).
      - The replacement row's dates were already recomputed by
        `deadlines_insert` (000017); the function now passes r's values,
        and the test compares them with deadline_due.
      - The closed row is unchanged, satisfied duties are untouched, and a
        second run changes nothing.
    - **Smaller:** not_signed skips sign-ins that ended before the talk; an
      on-the-spot worker_id with other details is 409.
    - **Verification:**
      - `go test -p 4 ./...` passes; the database package with `-count=3`.
      - Migrations 000030-000035 go up, down 6 and up again on a throwaway
        Postgres; the schema after down 6 matches a fresh up 29.
      - The round trip found 000032's down dropping `workers_history()`
        before its trigger; fixed.
      - **Mutation runs:** 30 mutations, 27 caught.
        - The first run caught 22 of 29.
        - Four survivors were real gaps: a sign-in on another site ending
          this one; a later sign-in, or a roster entry added later,
          changing a past day; and the medical title.
        - The medical title mutation had hit 000034, but 000035 re-issues
          `notifications_due`. It was redone on 000035, alongside a new
          competency-label mutation.
        - Tests were added for each gap, and all are now caught.
      - **The three survivors can't be caught by any test:**
        - E2: allowing `sending` -> `sending`; the guard returns early on an
          unchanged status.
        - E8: accepting a misspelt mode; unknown modes are already refused.
        - H7: the recompute passing the old dates; deadlines_insert
          recomputes them anyway.

- **CI dates fix (Fri 20 Nov, branch fix/ci-sast-dates).** CI run #84 failed
  at 23:35 UTC (01:35 SAST): three M11 tests mixed UTC and SAST dates.
  - Tests take every date and time from `sastClock` (Commands, above).
  - **Injected clock:** `internal/platform/clock`. Attendance, workers,
    documents, appointments, actions, `/healthz/jobs` and the worker's emails
    read now from it (nil is the real time). A sign-in's `lapsed` is now
    computed in SQL with the database's now().
  - **Product bug fixed:** reminder emails told dates in the first loaded
    regime's zone; now each email's own regime (`notification_regime`,
    000036: the site's regime, else the record's). Days in emails are counted
    by date, not 24-hour spans (a DST change made them one short).
  - **Decided (not_signed, night shifts):** a talk's `not_signed` includes a
    worker whose sign-in on the site was still standing at the talk's start
    (not signed out, not ended by a later sign-in, not retracted), even one
    made the previous date, as well as that day's sign-ins made before the
    talk ended. The day register, absent list and headcount stay by sign-in
    date. Test: `TestNotSignedNightShift` (23:35, then a 00:35 talk).

- **CI app timeout fix (Sat 21 Nov, branch fix/ci-app-hang).** CI run #90
  (main after M12) stopped internal/app at 618 s: the race step had no
  `-timeout`, so Go's default 10 minutes ended the package mid-test (the
  stack showed whichever test was running, in invite accept).
  - **Cause:** the package's own length under `-race`, not a deadlock.
    Locally on main with `-race` it took 1462 s and 1897 s; 130 of 147 tests
    took over 5 s. bcrypt at its default cost in every fixture's signup and
    login was most of it. Every request has a 60 s test deadline and pgx
    honours it, so no single request could wait 10 minutes.
  - **Fixed:** `auth.PasswordCost` (tests `bcrypt.MinCost`; the API refuses
    to start below the default); `-timeout` on every `go test` in CI and
    `timeout-minutes` on both jobs (`TestCITimeouts`).
  - **Fail fast next time:** lock waits bounded per pool and a lock timeout
    answered 503 (Conventions). `TestLockWaitIs503` holds a site's chain
    head while a burst of uploads completes: each 503 with Retry-After in
    5–10 s, the log naming `site_chain_heads`, and the retries seal one
    unbroken chain.

- **M12 answers (Thu 19 Nov), for the site compliance summary:**
  - **Expiring** means each record's own state (its reminder window).
  - **Counts against a site:**
    - missing or expired required H&S file documents;
    - expired required vault documents (shown on every site of the
      organisation);
    - unactioned findings;
    - overdue actions, with their escalation step;
    - stalled verifications;
    - today's sign-ins with warnings (no valid medical, unfit, an expired
      competency).
  - **Shown, not counted:** absent roster workers.
  - **Not shown:** reminders.

- **Milestone 12, Reports and audit pack** (due Sun 22 Nov; estimated at 4
  days, **done Fri 20 Nov**, reviewed Fri 20 Nov: approved with fixes,
  below). Plan approved Fri 20 Nov.
  Rigour: full.
  - **Decisions (Fri 20 Nov):**
    - **D1 Status:** counts per category, each with its items (record ids)
      and red/amber/green; the site's status is its worst colour; no score.
      The rule is written in `docs/api/compliance.md`.
    - **D2 Today:** the site regime's `time_zone`; no `?date=`.
    - **D3 Rollup order:** status, red items, amber items, name. Org-level
      items once, at the top.
    - **D4 Required appointments:** `construction_manager` (reg 8(1)) and
      `construction_supervisor` (reg 8(7)) are `required` in workforce.json.
      A missing appointee is amber, with a caveat: whether they apply
      depends on the organisation's role on the site. PC makes a principal
      contractor's red and a subcontractor's uncounted.
    - **D5 Pack format:** a ZIP whose entries are stored (no compression),
      in sorted order, with a fixed mtime: `manifest.json`, `index.html`
      (self-contained, Rev 3 §2.3.10's inspector order), `README.txt`,
      `files/`.
    - **D6 Evidence:** bytes for evidence in range or attached to an
      included record, re-hashed as written (a mismatch fails the build).
      The manifest lists the whole chain to the cut-off with every hash
      input.
    - **D7 Storage:** `S3_EXPORT_BUCKET`, no Object Lock, 7-day lifecycle
      rule; download links last 5 minutes.
    - **D8 Injury details:** in a pack only when an owner or SHE officer
      exports (`canSeeHealthDetails`), and the pack says so.
    - **D9 Exports:** owners and SHE officers only (Rev 4 §2.12).
    - **D10 As of the queue time:** a pack is a pure function of its export
      record and the data recorded by `as_of`. Columns edited in place are
      read as of `as_of` from append-only history (new for sites,
      organisations, members and talk headers), set-once columns by their
      own time, derived state by replay. A build starts at least 2 minutes
      after `as_of`.
    - **D11/D16 /v1/me:** `role`, `full_name`, `org_name`, `capabilities`.
      Capabilities are display hints from one table encoding today's route
      guards; no handler reads them. For a supervisor they mean "on your own
      sites". Computed per request from the live membership. The table and
      the guards change together when the role matrix is approved.
    - **D12 Checkpoint:** every P1 row of Rev 4 6.A and 6.B, the P2 rows
      built, the keep/defer list.
    - **D13 REG4:** straight after M12, before SYNC.
    - **D14 Gaps:** new milestones after PC, before V1; each new record type
      includes its sync adapter.
  - **Depends on the unapproved role matrix:** supervisors' summary scope;
    expired vault items on supervisors' sites; D8 and D9 (Rev 4 §2.12 gives
    health documents to the claims handler); org-level pending files for
    leads only; the capability table; the other three roles get nothing.
  - **Steps (Fri 20 Nov), each with its tests:**
    - 12.0 plan and decisions; 12.1 `/v1/me` with capabilities
      (`docs/api/me.md`); 12.2 required appointment types (workforce.json,
      SOURCES, `shipped.json`'s `required_appointment_types`).
    - 12.3 migration 000037, the history tables (see Layout).
    - 12.4 migration 000038: `action_escalation_step` (tested against
      `notifications_due`) and `site_diary_replay_as_of`
      (`site_diary_replay` is now the as-of replay at 'infinity').
    - 12.5–12.6 `internal/core/reports` and `docs/api/compliance.md`.
    - 12.7 migration 000039, the exports (below).
    - 12.8 `Store.PutStream` (multipart, one 8 MiB part in memory), the
      export bucket (`S3_EXPORT_BUCKET`, versioned, no lock, 7-day
      lifecycle), config for the API and the worker, compose, archtest.
    - 12.9 `evidence.VerifyChainAsOf`.
    - 12.10–12.12 `internal/core/exports`, the edition's sections, the
      worker loop and `docs/api/exports.md`.
    - 12.13 CI's date step at 00:30 and 23:30; 12.14
      `docs/api/m12-handover.md`; 12.15 BUILD_PLAN's checkpoint and forecast.
  - **Migration 000039:**
    - `audit_exports` (append-only; `as_of` set by the database; the
      requester's role checked against the live membership AFTER the insert,
      as M9 learned);
    - `audit_export_attempts` (only the lease moves, forward and while live;
      the finish is set once; a lapsed outcome only after the lease ended;
      ready only with a result);
    - `audit_export_results` (only from the newest attempt while its lease
      is live, which it then finishes);
    - `audit_export_evidence` and `audit_export_files` (exactly the result's
      counts at commit, by deferred constraint triggers);
    - `audit_export_downloads`;
    - `export_id` on both access logs, with `(action = 'export') =
      (export_id IS NOT NULL)`.

    Every check runs under the export row's lock, which needs an UPDATE
    privilege: the app may update `audit_exports.id` only, and the
    append-only trigger refuses that too. The settle window is
    `audit_export_settle()`: 2 minutes unless the claiming transaction sets
    `siteproof.export_settle` (tests do).
  - **Mutation checks: 60 of 61 caught** (the scratch runner: exact-string
    mutation, the named tests, restore).
    - **Capabilities 5 of 5, the me.md table 2 of 2:** any row of the table,
      the per-request role, the doc's ticks.
    - **Required appointments 3 of 3:** the lock, and the note rule
      (survived first: no test; the two `TestLoadFSRejects` cases added).
    - **000037 6 of 6:** the definer on the name trigger, every membership
      reached, a role change recorded, no-op edits, TRUNCATE, the app's
      INSERT.
    - **000038 2 of 2.**
    - **Summary 15 of 15:**
      - colours and filters: severity, coverage, overdue, stalled, today,
        retracted sign-ins, due soon, the roster, the 24 hours;
      - leads-only org files, the vault's missing types, worst-of, the
        ranking, a required type's live appointee.

      The first run left S8 (expired records listed as expiring) uncaught: a
      gap, fixed by an expired licence on the roster.
    - **Exports 27 of 28:**
      - each as-of filter: worker, site and member history, sign-ins, the
        talk header, vault versions, the action's last event, inspection
        status, diary revisions, the chain prefix;
      - the seal re-hash (hash and size apart);
      - the ZIP's stored entries and fixed time;
      - the claim: the settle window, the live lease, the attempt count;
      - the fencing, the lease's direction, the "holds the lease" refusal;
      - the contents count at commit;
      - the requester's role;
      - the health rule, injury details;
      - the download's log rows;
      - the failed status;
      - the route's roles.

      Three mutations first failed to build or match and were redone.
    - **The survivor, by design:** X5, the received-photos section's own
      `as_of` filter. `packFiles` applies the same cut-off to every photo, so
      removing either one alone changes nothing.
  - **Verification (Fri 20 Nov):**
    - `go test -p 4 ./...` passes.
      - The first run failed one M7 test: `TestAccessLogIsAppendOnly`
        inserted an `export` row with no export.
      - It now names the seeded export, and adds three cases: an export row
        with no export, a view naming one, and one naming an export never
        built.
    - The date tests (CI's `DATE_TESTS`, with `TestCompliance` and
      `TestExport`) pass as if at 00:30 and at 23:30 SAST; no existing test
      needed a fix for 23:30.
    - **Migrations** up, down 3 and up again: the schema dumps match.
  - **End-to-end walk** on the real API, worker, Postgres, MinIO, Redis and
    Mailpit (`-p siteproof-m12walk`, ports moved by an override, removed
    afterwards). 28 steps:
    1. `/v1/me` for an owner and a supervisor.
    2. An inspection with a failed item and its photo; someone new signing
       in; a talk; a diary; an incident with an injured person; 25 more
       photos.
    3. The summary (red, 6 red items, 2 amber), and the supervisor's rollup.
    4. A supervisor's export refused (403); the owner's queued (201); a
       download before it was ready refused (409).
    5. **The worker killed the moment it claimed:** no result. Restarted,
       it built the pack on attempt 2, and the first attempt shows `lapsed`.
    6. The download (18 MB) has the recorded SHA-256, and wrote the pack row
       plus 26 `export` rows.
    7. The entries are stored, in order, every file matching its seal.
    8. The chain, recomputed in Node from the manifest alone with CHAIN.md's
       encoding, matches the recorded head and length.
    9. The index shows the worker, the injury and inspector order.
    10. After a site rename the same pack downloads byte-identical.
    11. `/healthz/jobs` 200.

    The script (Node) is not in the repo. The local `.env` needs
    `S3_EXPORT_BUCKET` (`.env.example` has it).
  - **Found while building:** a pack built from `to_jsonb` of whole rows
    would change when a later migration adds a column, so sections name
    their columns; `pack_format` is bumped when what a pack holds changes.
    Postgres can't type a parameter a section doesn't use, so `RunSection`
    types all seven once.
  - **Review fixes (Fri 20 Nov), migrations 000040–000043**, each its own
    commit after the M12 steps:
    1. **Backoff** (000040): a second attempt 1 minute after the first
       ended, the third 5 minutes after the second (a lapsed attempt ended
       when its lease ran out). `audit_export_retry_at` is the one
       definition, used by the claim and the attempts guard.
    2. **A seal mismatch is an integrity alarm** (000041): outcome
       `integrity`, failed for good, logged at error with the export, site
       and object, and an `integrity_alarm` notification (subject `export`)
       to active owners and SHE officers, in-app and by email.
    3. **The pack carries CHAIN.md** (`evidence.ChainSpec`: the repo file
       minus its `repo-only` blocks); the health note names the role in
       words. Still `pack_format` 1: nothing has shipped.
    4. **One roster** (000042): `site_roster_on(site, day, zone, lapse)`,
       used by `site_absent`, the summary's worker records and the reminder
       recipients (`notifications_due` gains `p_lapse_days`).
    5. **Pack size** (000043): the builder estimates the pack (an upper
       bound) and `storage.PartSizeFor` grows the part size to fit 10,000
       parts; above one object's limit (5 TiB) the export is `refused` for
       good. A pack over 4 GiB (ZIP64) is byte-identical across builds.
    6. **The rollup reads the vault once** per regime; an organisation with
       no active site reads it by the edition's default regime. 25 sites:
       459 ms on a dev laptop.
    7. **`TestProductionUsesTheRealClock`** also refuses `Settle`, `Lease`,
       `Backoff` and `OnlyOrgs` set under cmd/.
    8. **`/healthz/jobs`:** each build and each idle pass is its own
       `exports` run (1 min), and a long build records a heartbeat run each
       time it renews its lease (`Builder.RunOne`, `Builder.Heartbeat`).
    9. **`evidence.ClientOf`** in every handler that logs access
       (`TestAccessLogClientFromClientOf`).
    10. **BUILD_PLAN:** headings' forecast dates match the table; the
        checkpoint is a review point.

    **Mutation checks:** fix 1 4 of 4, fix 2 6 of 6, fix 4 5 of 5, fix 7 6
    of 6, fix 8 1 of 1 (the heartbeat call), fix 9 2 of 2 (a hand-built
    client, a spoofed forwarded IP).
  - **Planned, awaiting confirmation (Fri 20 Nov): `include_health` opt-in.**
    Today a pack always holds injury details, because only owners and SHE
    officers export (D8, D9). The plan:
    - `ExportRequest` gains `include_health` (boolean, default false);
      `true` is allowed only for owners and SHE officers
      (`CanSeeHealthDetails`), anyone else 403.
    - The flag is part of the export record (an identical repeat compares
      it; different is 409), so a rebuild stays deterministic;
      `includes_health` on `Export` reports it.
    - The pack's note says whether injury details were included, and why
      not when they weren't ("not requested").
    - Contract change: `exports.md` and `m12-handover.md` are updated in the
      same commit; the dashboard adds a checkbox for leads.
    - Not built until confirmed.

- **SYNC answers (Fri 20 Nov),** for the SYNC milestone:
  - **REG4's records** are in pull and push like every other record type.
  - **Capabilities may be cached offline.** The phone refreshes them on
    reconnect and after any 403, and signs out on a 401.
  - **Batch push** carries declarations (evidence and files) and returns
    fresh upload URLs for the pending ones; the upload itself and
    `complete` stay one request per file.
  - **Server-only:** the history tables (000032, 000037) and exports are
    never pulled or pushed.
  - **Settled in SYNC D1 (Thu 26 Nov):** the REG4 review's open cursor
    question. A row's server time is taken before commit, so the cursor is
    the writing transaction's id (`sync_xid`), read up to the snapshot's
    xmin (below).

- **SYNC, offline sync API** (Thu 26 Nov; full rigour). Plan approved Thu
  26 Nov with decision batch 1 (D1–D7). Batch 2 was taken on the
  recommendations made with batch 1, without an answer, because the user
  asked for the milestone to be finished in one go: **review batch 2
  first** (marked below).
  - **D1 Cursor:** every synced table has `sync_xid xid8`, stamped by
    `zz_sync_stamp` (last among BEFORE triggers; a no-op update keeps it). A
    pull page reads, in one REPEATABLE READ snapshot, the roots whose rows
    have `lo <= sync_xid < hi`, `hi` being the snapshot's xmin: every
    transaction below it has finished, so a slow writer delays a pull and is
    never passed (`TestSyncWindowWaitsForSlowCommit`,
    `TestSyncPullsASlowCommit`). `pg_current_snapshot()` in that transaction
    is its own snapshot (`TestSyncSnapshotIsTheTransactions`). Read-only
    transactions take no xid, so the export builder doesn't hold pulls
    back. Deletions go to `sync_deletions` (only
    `inspection_response_evidence` deletes).
  - **D2 Restore:** `sync_epoch()` hashes `system_identifier`,
    `timeline_id` and `sync_generation`; a cursor from another epoch, or
    from the future, is `reset: true` (a full pass). The restore runbook
    (G38) runs `sync_new_generation()`. Full passes have no upper bound.
  - **D3 Items:** an item is its GET's body for the caller's role, rendered
    by a sub-request (`TestPullMatchesGet`); re-sent when any table its GET
    reads changes (`TestSyncDeltaFollowsEveryChange`). Clock-derived fields
    are as of `server_time`. Narrowed while building: `absent` and
    `not_signed` (roster-derived) are as of `server_time` too, not
    re-sent on a roster change.
  - **D4 Endpoints:** `GET /v1/sync`, `GET /v1/sync/sites/:id`,
    `GET /v1/sync/sites/:id/reference`; 1–500 items, 1 MiB, 5 s a page.
    Added while building: the reference bundle carries the incident
    taxonomy and vocabulary, which no endpoint served; findings gained an
    `inspection_id` filter (the `finding_list` item).
  - **D5 Access loss:** the org pull lists every site the caller can open,
    archived ones too (`sites.Service.Visible`); a lost site is 404; the
    cursor carries the role and user, a change resets.
  - **D6 Push:** `POST /v1/sync/push`, an in-process replay through the
    router; allow-listed routes only; in order; stops with less than 2 s
    left (`processed`); 100 records, 1 MiB.
  - **D7:** roster removal repeat 200 (409 with another reason); a
    satisfaction's `device_id` (000050); worker links online-only.
  - **Batch 2, on the recommendations (to review):**
    - **Evidence and files are not pulled** (changed from the lean of
      "the caller's own uploads, status only"): `complete` is idempotent and
      answers the status, so the phone's queue is the record and the
      access-log convention is untouched.
    - **Conflicts:** workers and talks take `base_updated_at`; stale is 409
      `WorkerChanged`/`TalkChanged` with `current`; worker edits now lock
      the row.
    - **Refresh grace (A.3, 000051):** an exact retry within
      `auth.RefreshGrace` (5 min), while the successor is unused and the
      session active, returns the same pair, sealed (AES-GCM) under a key
      derived from the old token by HKDF. Real reuse still revokes.
      `TokenPair.refresh_expires_at`. Lifetimes unchanged (15 min, 30 days
      absolute).
    - **Clocks:** inspection start and completion get the 5-minute check;
      `server_time` in pulls and pushes; evidence capture times unchecked.
  - **`include_health`** (REG4 R3): not built; not in this branch.
  - **Migrations:** 000049 the cursor, tombstones and epoch; 000050
    `deadline_satisfactions.device_id`; 000051 `refresh_tokens.replaced_by`
    and `replay`.
  - **Contract changes:** `docs/api/sync-handover.md`.
  - **Tests:** the forced races (a slow commit against a pull at SQL and
    HTTP level; two batches pushing one incident; two worker edits from one
    base; a concurrent double refresh; records pushed between pages of a
    pull), `TestSyncCoverage` (with probes) and `TestPushRoutes`, the
    pull-equals-GET check for owner and supervisor, a delta per dependency,
    and the auth grace inside, at and after the window. Date-sensitive ones
    are in `DATE_TESTS` and pass as if at 00:30 and 23:30 SAST.
  - **Mutation checks: 41 of 45 caught** (the scratch runner, as in M12).
    Four were first caught for the wrong reason (a build failure, an
    untyped parameter, a hang) and were redone; one survived for real
    (another person's cursor: the test used another role, so the role
    check masked it) and the test now uses a second supervisor. The four
    survivors are masked by a second guard, by design:
    - the lead-only kind filter (the GET answers 403, which a pull skips);
    - the supervisor's visible-sites query (each site's GET answers 404);
    - the sub-request route guard (the batch's allowlist runs first);
    - the lock on the refresh successor (a nicety; the mark already
      serialises the race).
  - **Verification (Thu 26 Nov):** `go test -p 4 ./...` passes; gofmt and
    vet clean; migrations up, down 3 and up again with identical schema
    dumps.
  - **End-to-end walk** on the real API, worker, Postgres, MinIO, Redis and
    Mailpit (`-p siteproof-syncwalk`, removed afterwards; `.env` needs
    `S3_EXPORT_BUCKET`, passed by an override): **25 of 25 checks**. A
    supervisor pushes a shift in one batch (a new worker signing in, a talk
    and a signature, two photo declarations, an incident naming them, site
    work, the diary):
    1. everything lands except the incident, 409 "evidence not verified
       yet";
    2. the batch is re-sent as if its response were lost: identical
       repeats, with fresh upload URLs;
    3. the photos are uploaded and sealed, then the incident lands;
    4. a refresh retried after a lost response gets the same pair;
    5. a delta pull carries the shift, the incident item equal to its GET;
    6. a psql transaction holding an older xid holds back a later API
       commit until it commits, then both are pulled;
    7. `/healthz/jobs` answers 200;
    8. after removal from the site, the site leaves the list, its pull is
       404, and a queued record answers 404;
    9. a real refresh reuse revokes the session.

    No error lines in the API or worker logs. The script (Node) is not in
    the repo.
  - **Review (Thu 26 Nov): approved with fixes; batch 2 approved as built.**
    The fixes, done the same day:
    1. **The org cursor names its organisation** (`cursor.Org`, compared
       like the person and role; a mismatch resets). Before, someone in two
       organisations could take a delta in one from the other's place and
       skip everything older (`TestSyncOrgCursorIsTheOrgs`).
    2. **NUL in a batch:** `RejectNUL` leaves the push's body to its
       records' sub-requests, so a NUL is that record's 400 and the batch
       runs; a control character in a record's path is the batch's 400 with
       its index. `RejectNUL` read bodies unbounded: now at most 1 MiB on
       every route, 413 above (`TestRequestBodyIsBounded`).
    3. **Delta completeness:** `TestSyncDepsCoverWhatGETsRead` measures each
       kind's GET and found the gaps the review named, and more:
       - deps added: a talk's sign-ins of its day and workers matched by
         identity key; a sign-in day's talk signatures, workers' records and
         names, and other sites' sign-ins (index 000052); the roster's
         sign-ins; the diary's incidents, signatures and workers; every
         subject a notification is about;
       - as of `server_time` with a reason (`Kind.AsOf`): `absent` (roster,
         worker history); a photo's capture time and an item's prompt (never
         change);
       - the deadline kind's `incident_versions` dep removed (its GET reads
         no subject; site work needs none either); the action kind watches
         `incidents` (`latest_version`) instead.
    4. **Pull lag:** `/healthz/jobs` reports `oldest_write_seconds` and is
       503 `sync_pull` past 5 minutes (`TestPullLagHealth`).
    5. **Refresh grace risk** recorded (Conventions, `sync.md`).
    6. **Small:**
       - the comment names `SyncSources`;
       - the org pull renders its sites inside the page's time budget, 50
         sites in under half a second (`TestOrgPullFiftySites`);
       - `sync.md` sends an oversized record to its own endpoint;
       - `zz_sync_stamp` is the last BEFORE trigger on every synced table
         (`TestSyncCoverage`, with a probe);
       - BUILD_PLAN DEPLOY: rate limits count pushed records.

    **Mutation checks: 11 of 11** on the fixes. One, the body read bound,
    survived at first (a 413 still came, after reading everything): the test
    now counts the bytes read. Four reasons the runner printed were a log
    line; rerun, each failed on its own message.

    **Verification:**
    - `go test -p 4 ./...` passes, as do gofmt and vet.
      - One full run had two failures that passed alone: evidence's
        container start (the Windows flake above) and
        `TestSiteWorkPackSpans`. The latter is suspected to be Docker
        Desktop's VM clock: the pack reads as of the test's clock, while
        the cancelling version is stamped by Postgres's. Not seen on CI.
    - The date tests pass at 00:30 and 23:30 SAST.
    - Migrations up, down 4 and up again give identical schemas.
    - The walk passes **27 of 27**: the 25 above, plus a NUL record answering
      400 alone in a batch, and one person's org cursor carried to their
      other organisation resetting with its full set. No error lines in the
      logs.

- **REG4, Regulation 4 notification** (Sat 21 Nov, forecast 1 day, now 2;
  full rigour). Plan and decisions D1–D14 approved Sat 21 Nov
  (`docs/api/reg4-handover.md` for the frontend).
  - **Law, read from CR 2014 (the ECR copy) and GN 850 of 2018** and quoted in
    SOURCES:
    - reg 4(1) binds "a contractor" (not only the principal contractor), and
      excludes "work contemplated in regulation 3(1)";
    - reg 2(2) takes the single-storey dwelling out of reg 3;
    - GN 850 replaced reg 3(1)'s printed thresholds (365 days **and** 3600
      person-days, or CIDB grade 7–9) and repealed GN 641 of 2015, Rev 4's
      "above R40m".
  - **Decisions:**
    - **D1:** clear days (unit `clear_days`, before only).
    - **D2:** facts the user ticks, with both exclusions.
    - **D3:** reg 4 overdue red, reg 3 amber with a caveat.
    - **D4:** a late or past start is recorded, overdue, with
      `late_when_recorded`.
    - **D5:** versions only; withdrawing or moving later takes a lead.
    - **D6:** GN 850's thresholds.
    - **D7:** the deadline endpoints moved to `internal/core/deadlines`, with
      subject hooks.
    - **D9:** kind `site_work_deadline`, lead days 7, 2, 0.
    - **D10/D11:** the `site_work_deadlines` category; the `site_work` pack
      section; `pack_format` 2.
    - **D12:** the H&S file document as proof.
    - **D13:** synced like incidents.
    - **D14:** 2 days.
  - **Migrations:**
    - 000044: `deadline_due` learns `clear_days`.
    - 000045: `site_work`, `site_work_versions`.
    - 000046: deadlines with a `site_work_id` subject, proof documents, the
      guard, weakening, satisfaction and recompute per subject.
    - 000047: reminders.
  - **Tests and walk:** all pass, at 00:30 and 23:30 SAST too
    (`TestSiteWork` is in DATE_TESTS). The end-to-end walk on the real API,
    worker, Postgres, MinIO, Redis and Mailpit passed 18 of 18 checks. The
    four new down migrations were run and reapplied.
  - **Mutation checks:**
    - regime readings 3 of 3; clear days 3 of 3;
    - 000045 6 of 6; 000046 11 of 11; reminders 3 of 3;
    - the Go rules 5 of 6; summary 2 of 2; pack 1 of 2.
    - Two mutations are masked by design: the Go lead check is backed by the
      trigger, and the pack's file list duplicates the H&S file section's.
  - **Contract changes:** see the handover.
  - **Review (Sat 21 Nov): approved with fixes, done the same day.**
    - **R1, reminders per computed deadline** (000048): deadline reminders
      are about the deadline row (`subject_type` "deadline", `subject_id`
      the row). A moved start, a corrected `occurred_at`, a holiday or a
      reinstatement makes a new row, so its thresholds come again; the old
      row's stop and its queued emails are cancelled. "deadline_duty" stays
      valid for rows stored before.
    - **R2:** the "notice given for start <date>" note (handover,
      deadlines.md).
    - **R4, NUL refused on every route:** `httpapi.RejectNUL`, before auth.
      It walks the decoded JSON tokens (values and keys, however nested),
      the query and the path params. Invalid UTF-8 needs no check:
      encoding/json replaces it with U+FFFD. `TestEveryRouteRefusesNUL`
      walks all 123 registered routes and skips none. Per field, also:
      reg4 `amend_reason` and `device_id`, the deadline retract reason.
    - **Clock:** deadlines (`Weakens` takes `now`), incidents, checklists,
      toolbox and the diary take the injected clock. Left on real time, by
      design:
      - auth token and session expiry, and invite expiry: security, real
        time;
      - `storage` presign expiry: S3 checks it against its own clock;
      - the worker's Redis heartbeat: liveness.
    - **R5, pack spans:** a version's span starts at the record's earliest
      due date if that's before its start. A cancelled version ends on its
      day; an open-ended earlier version ends when the next was submitted.
      The site_work section's own file list is gone: it was dead, since the
      H&S file section packs every linked version.
    - **SOURCES:** the draft CR 2025 (GN 5983); GN 850 on lawlibrary.
    - **BUILD_PLAN:** a task to watch for CR 2025 being made final.
    - **`.env.example`:** checked by `TestEnvExampleHasEveryRequiredVariable`.
    - **Mutation checks:**
      - R1 3 of 3;
      - the NUL guard 2 of 2 (taken out of the router: 124 failures);
      - spans 2 of 2;
      - `.env.example` 1 of 1.
    - **Convention:** never name a Go file `nul.go` (or `con`, `aux`, `prn`):
      they are Windows device names, and Git on Windows refuses the path.
- **ONBOARD, onboarding** (Thu 26 Nov; light, full rigour for team
  management, the import's all-or-nothing tested). Plan and decisions D1–D14
  answered Thu 26 Nov, in four batches; built the same day; reviewed the
  same day, approved with fixes (R1–R6 and nits, below), fixed the same
  day. Handover: `docs/api/onboard-handover.md`.
  - **Task 1, zones and floors:** `site_locations` (000006) already had
    `zone` and `floor`, a same-site tree, CRUD, sync and tests. Added only
    D14: `position` (000053, 0–9999, null last) ordering siblings, set on
    create and PATCH (null clears, left out keeps; PATCH no longer requires
    `name`), and `docs/api/locations.md`.
  - **D1 Role rules:** `auth.memberRules` (owners change anyone; SHE
    officers anyone but owners, never granting owner; other roles no one;
    nobody themselves), its SQL twin `member_change_allowed` (000054),
    `TestMemberRulesMatchDatabase` over 6×6×6, and `manage_members` from the
    same table. Approving the role matrix is a data change for member
    management only; the `RequireRole` lists, the `isLead` copies, health
    details, summary and export scope, the three non-field roles and G22
    stay code.
  - **D2 Statuses:** a PATCH swaps active and suspended, or removes
    (removing an invited member revokes the invitation); removed comes
    back only by re-invite (same user). `org_members` is never deleted
    (grant revoked, trigger, no truncate).
  - **D3 Last owner:** `org_members_guard` locks the organisation row FOR
    NO KEY UPDATE, then counts other active owners (a fresh snapshot per
    statement under READ COMMITTED), before checking who acts, so the
    loser of two owners demoting each other is refused by this rule.
    **One lock order:** every writer of `org_members` takes
    `database.LockOrganisation` first: signup, invite send, revoke, accept
    (before its invitation's FOR UPDATE) and the members PATCH. `40P01` is
    503 like 55P03 (`httpapi.DeadlockDetected`). FOR NO KEY UPDATE doesn't
    block FK checks (`TestMemberLockAllowsForeignKeys`).
  - **D4 Immediate effect:** leaving `active` revokes the member's sessions
    in that org in the same transaction (`org_members_changed`, SECURITY
    DEFINER), so the access token is refused on the next request
    (`RequireAuth` reads the session and membership each time), the
    refresh token too, and a push stops at the next record (forced:
    `TestMemberSuspendedMidPush`). A role change signs no one out.
  - **D5 Open work:** nothing reassigned. `open_work` on the member;
    `owner_active` on actions and the compliance summary's action items
    (renamed `owner_eligible` and widened in review R1, below). Reminders
    go to active members only (`remindersSQL`; narrowed in R1); a member's pending emails are cancelled
    when they leave `active`. **D5b:** `org_members` is stamped and a dep of
    the `action` kind (no longer server-only).
  - **D6 Log:** `member_history` gains `reason`, `prev_role`,
    `prev_status`, `site_ids`, `prev_site_ids`; the reason travels in
    `siteproof.member_reason` (`database.SetMemberChange`) and the guard
    refuses a change to an active or suspended membership without one.
    `GET /v1/members/:userId/history`. The pack reads named columns:
    `pack_format` unchanged.
  - **D7 Sites:** into supervisor needs `site_ids` (`siteproof.member_site_ids`,
    live sites only), applied by the trigger; out of supervisor or removed
    clears them; suspended keeps them. **D7b:** `site_member_history`
    (append-only, every add and remove, by any path).
  - **D8 Endpoints:** `GET /v1/members`, `GET/PATCH /v1/members/:userId`,
    `GET /v1/members/:userId/history` (`internal/core/members`,
    `docs/api/members.md`). Answers "Requested by the frontend".
  - **D9, D10 CSV import:** `PUT /v1/worker-imports/:importId`
    (`?dry_run=true`), body `text/csv` up to 1 MiB and 5,000 rows;
    UTF-8 with or without BOM, or Windows-1252 decoded and reported
    (`encoding`; bytes it leaves undefined refused, checked in the raw
    input: x/text maps them to U+FFFD); comma or semicolon from the header;
    header aliases; row numbers as Excel's. `CheckRows` now takes each
    row's number. Workers inserted in one statement (unnest); the import's
    record (`worker_imports`, 000055, append-only) first, so a concurrent
    repeat waits on its key and answers as a repeat.
  - **D11 Bulk documents:** `POST /v1/files/batch` (each declaration
    answered as its own PUT; not all or nothing) and
    `POST /v1/onboarding/documents` (`?dry_run=true`): one transaction,
    each item in a savepoint through `workers.PutCompetencyTx`,
    `PutMedicalTx` and `documents.CreateTx` (the single endpoints now call
    these), every item's problem reported, all or nothing; an unverified
    file is 409.
  - **D12 Progress:** `GET /v1/onboarding/progress`, computed per call.
    Core: sites, team, company_documents, workers, locations,
    worker_documents (the last two read core tables, so they're core, not
    the edition's as planned); construction (`OnboardingContributor`, a
    type assertion): hs_file, required_appointments, site_work. Required:
    sites, company_documents, workers, hs_file.
  - **D13 Sync:** every new write route online-only (`syncOnlineOnly`);
    `worker_imports` and `site_member_history` server-only.
  - **Fixtures:** tests that changed `org_members` by SQL now PATCH as an
    owner with a reason (the guard needs both).
  - **Mutation checks** (each broken, a test failing, restored):
    - 000054, 21: the org lock, FOR UPDATE for FOR NO KEY UPDATE, the
      last-owner count, the self rule, SHE officers on owners, supervisors
      acting, the reason, the reason's length, removed to active, an
      accept changing the role, invites granting owner, DELETE, sites kept
      out of supervisor, `site_ids` optional, archived sites, sessions
      kept, emails kept, the invitation kept, the reason not recorded,
      `site_member_history`: 20 caught. "No actor needed" survived: with
      no actor there is no active membership and the next check refuses
      it by the same constraint, so the redundant check was removed.
    - Go: accept's lock order, the push continuing after a 401, reminders
      to inactive members, the action kind's `org_members` dep, the import
      ignoring problems, the import repeat, the bulk commit ignoring
      problems, a dry run committing, an expired document counted as
      present: 9 of 9.
  - **Races (forced):** `TestLastOwnerRace` (database), `TestLastOwnerRaceAPI`
    and `TestInviteAcceptRacesMemberPatch` (the test holds the
    organisation's lock; the accept is shown holding no invitation lock
    while it waits), `TestMemberSuspendedMidPush` (a worker insert held on
    an uncommitted identity key).
  - **Migrations:** 000053–000055 applied up, down 3 and up again on a
    throwaway Postgres.
  - **Date tests:** `TestBulkDocuments`, `TestOnboardingProgress`,
    `TestOwnerActive` added to DATE_TESTS (`TestWorkerImport` matched
    already); passed at 00:30 and 23:30 SAST.
  - **Review (Thu 26 Nov), approved with fixes; decisions D1–D7 of the
    review, fixed the same day (000056):**
    - **R1 `owner_active` → `owner_eligible`:** `action_site_member(org,
      site, owner)`, the rule raise and reassign use, on the action, both
      registers (`?owner_eligible=`), the compliance summary's action items
      and each `open_work` action (D7). It turns false when the owner is
      suspended, removed, moved to another role or taken off the site.
      **Reminders (D3):** one about a site goes only to someone
      `action_site_member` admits there now; one with no site to active
      members. **Sync (D1, D2):** `site_members` is stamped (additions); a
      removal, by the site member endpoint or the 000054 trigger, records
      each action the member owns there in `sync_deletions` (kind `action`),
      which a pull reads as "render it again" (checked: a root's GET is
      rendered, 200 goes out as an item, 404 or 403 sends nothing; there are
      no tombstones). `site_members` is no longer an excused context read or
      server-only, so `TestSyncDepsCoverWhatGETsRead` proves the dep (only
      the action GET reads it, as an owner). `TestSyncCoverage` accepts a
      table's own `<table>_sync_deleted` that fans a deletion out.
    - **R2:** `action_site_member` and `action_lead` already required
      `status = 'active'`. The audit of every `org_members` read in the
      migrations found three that didn't: `inspections_guard` (000014),
      `deadlines_weakening_check` (000046), `deadline_satisfaction_retractions_release`
      (000017), none replaced since 000047; each now calls `action_lead`.
      Everything else (waivers, retractions, toolbox, diaries, addenda,
      sign-ins, roster, appointments, worker links, documents' retraction)
      goes through `action_lead`, `action_site_member` or `workers_lead`, all
      status-checked; exports check it inline. Documents and site work have
      no database role rule at all (Go only): outside R2, noted.
    - **R3:** `org_members_insert_guard` (AFTER INSERT, so RLS refuses a
      cross-tenant insert first; the BEFORE guard keeps the lock): an active
      insert only as the organisation's first member, its owner; an
      invitation only from an active member allowed to grant the role;
      nothing else (D4). Database fixtures go through `seedMember` (the
      real path: invited by an active owner, accepted, then suspended or
      removed with a reason); no exemption in the rule.
    - **R4:** tests only, nothing to fix: no active membership is 401 at
      login (as a wrong password); suspended in A and active in B signs in to
      B, and naming A is 400 `"not a member of this organisation"`; inviting a
      suspended or active member is 409 `"this person is already a member"`
      (the upsert's WHERE matches nothing; no insert, so no rule fires).
    - **R5:** `RejectNUL` already bounded every body, CSV included, at 1 MiB
      (413 before the handler); tested at exactly 1 MiB + 1, and the handler
      maps a `*http.MaxBytesError` to the shared 413 as a backstop.
    - **R6:** the import takes `application/vnd.ms-excel` too; a real .xls is
      "not text".
    - **Nits:** `httpapi.ErrBusy` (503 with Retry-After; a second lost race in
      the bulk commit, D6); a members PATCH that changes nothing doesn't
      write the row; `ListLocations` orders by `id` last; `edition.Deps` is
      built once in `app.NewRouter`.
    - **Mutation checks:** 000056 7 of 7 (an active non-first member, a
      first member who isn't the owner, any inserted status, anyone
      inviting, and each of the three guards reverted); the `site_members`
      dep, the `sync_deletions` dep, the removal trigger, the site reminder
      rule, the no-op PATCH: 5 of 5.
    - **Date tests:** `TestOwnerActive` is `TestOwnerEligible` in DATE_TESTS.

- **DEPLOY, code half** (Sat 5 Dec; branch `deploy-code`). Production is
  RDS PostgreSQL 16 (`siteproof-db`, 7-day backups), one EC2 t4g.small
  (af-south-1a) running compose, and a Cloudflare Tunnel. Plan approved
  with D1–D15. Rigour: full for D1, users RLS and G37; light for the rest,
  with a test for every refusal. Out of scope: the buckets (d-bucket,
  d-iam, d-exportbucket, d-s3log) and the final hostname.
  - **D1 RLS on RDS (000057):** every table `NO FORCE`. The RDS master is
    neither superuser nor BYPASSRLS. It inherits `siteproof_app` (000008),
    so under FORCE its SECURITY DEFINER code saw only the current tenant,
    and nothing before a tenant was known. `dbtest` now runs the
    migrations as a NOSUPERUSER owner and logs the app in as
    `siteproof_app`. `TestRLSCoverage` refuses a forced table, an app role
    that owns a table, and BYPASSRLS. **Re-FORCE mutations: 6 of 6
    caught:**
    - `sessions` breaks refresh (401);
    - `invitations` breaks accept;
    - `organisations` breaks `worker_org_ids()` (`TestWorkerOrgIDs`, new);
    - `users` breaks login, in the database and through the API;
    - any forced table fails `TestRLSCoverage`.

    Re-forcing `organisation_history`, `refresh_tokens` or `organisations`
    alone (against the reminders test, which passes `OnlyOrgs`) changed no
    behaviour. Their definer code runs with a tenant, or reads through a
    table that isn't forced.
  - **users RLS (000058):** visible as yourself or as a member (any
    status) of the tenant org; insert needs a tenant (ids chosen first, no
    RETURNING); update yourself only; no delete. `login_user` and
    `user_ids_by_contact` are SECURITY DEFINER, granted to `siteproof_app`
    only. Invite accept sets its password after the tenant switch.
    `TestUsersRLS`. **Mutations: 15 of 18 caught** (review, Sat 5 Dec):
    - each read clause dropped;
    - the insert check `true` or dropped;
    - `self_update`'s USING widened;
    - DELETE granted;
    - each function left to PUBLIC or not SECURITY DEFINER;
    - `lower()` dropped;
    - the mobile branch reached with an email given (a new subtest);
    - signup and invite back to `INSERT … RETURNING`;
    - accept setting the password before the tenant switch.

    **The three survivors are equivalent:**
    - Dropping `m.org_id = app_org_id()` from the read clause changes
      nothing: the subquery reads `org_members`, whose own policy already
      limits it to the tenant. It stays as defence in depth.
    - Widening `self_update`'s WITH CHECK changes nothing while USING
      allows only your own row: a row can't take another user's id (the
      primary key, and memberships' foreign key).
    - Signup with `RETURNING` alone works, because its tenant user is
      already the new id. Choosing the id first is what makes that
      possible. (Its first run counted as caught with no failing test,
      a Docker stall; the rerun passed.)
  - **D2–D4, D9:**
    - `siteproof_app` is LOGIN; `migrate up` sets its password as a SCRAM
      verifier computed in Go (`dbadmin.SetAppPassword`,
      `TestScramVerifierVector`).
    - `database.CheckUnprivileged` refuses a superuser, BYPASSRLS, a member
      of `rds_superuser`, a role that can act as a table's owner, or any
      login but `siteproof_app`. `TestCheckUnprivileged` gives each
      refusal its own login and checks its reason.
      `TestProductionChecksTheDatabaseLogin` (archtest) keeps both binaries
      calling it. **Mutations: 9 of 9 caught** (each refusal, ownership
      and `rds_superuser` through membership, and either binary skipping
      the call).
    - `cmd/migrate` (`preflight`, `up`, `version`) uses embedded
      migrations. Preflight refuses a forced table, an owner without
      `pg_monitor` and a privileged app role (`TestPreflight`).
    - The RDS CA bundle is in the image, pinned by checksum.
    - `APP_ENV=production` refuses:
      - `EMAIL_MODE=log`;
      - any sslmode but `verify-full`;
      - an API without `REDIS_URL`, `TRUSTED_PROXIES` or
        `CLIENT_IP_HEADER`;
      - a worker without `AUDIT_LOG_GROUP`.

      Tested in `TestProductionAPI` and `TestProductionWorker`.
  - **D8 client IP:** `CLIENT_IP_HEADER` (gin `RemoteIPHeaders`) is
    trusted only from `TRUSTED_PROXIES`, and sync sub-requests forward it.
    Tested in `TestClientIPBehindTunnel` and
    `TestSubRequestKeepsTheClientIP`. **Mutations: 6 of 7 caught:**
    - the header not installed;
    - X-Forwarded-For believed first;
    - every peer trusted;
    - sync dropping the header;
    - a header without a proxy accepted;
    - production without the header.

    The survivor is equivalent: production without a proxy is already
    refused by the header-needs-a-proxy rule, since production requires
    the header.
  - **Open (BUILD_PLAN, before customers use the dashboard):** every
    dashboard call to the API is server-side, so the per-IP limits and
    the access logs see the dashboard server's IP. The recommendation is a
    browser-IP header believed only with a shared secret.
  - **D7 rate limits:** `internal/platform/ratelimit`, rules in
    `app.RateLimits`:
    - login 30/min per IP and 10/15 min per account;
    - signup 10/h per IP;
    - refresh 120/min per IP;
    - invite preview and accept 30/10 min per IP;
    - uploads and file views 1,500/10 min per user, together.

    A per-user key comes only from a token whose signature checks, so a
    forged token counts against nobody. A sync push counts each record (a
    limited record is its own 429 with `retry_after`). Fails open with an
    error log. Mutations 2 of 2.
  - **G37 (000059):** `ship_xid` on the three access logs (stamped by a
    BEFORE trigger, as `sync_xid` is). A window never passes the snapshot's
    xmin and never splits a transaction. `audit_log_shipments` records
    each batch's range, row count and sha256. It is append-only, and its
    AFTER INSERT check refuses a gap, a range past xmin or a digest that
    doesn't match the rows. The shipper puts first, then records, so a
    crash re-sends (at least once). A rival shipper's record wins on
    `audit_log_shipments_once`. Database mutations 13 of 13, Go 2 of 2.
    `TestAuditShipTablesMatchDatabase` ties `auditship.Tables` to
    `audit_ship_tables()`.
  - **G38:** `cmd/restorecheck` (mutations 3 of 3) and
    `.github/workflows/restore-drill.yml` (quarterly and on demand).
  - **Deploy:**
    - `deploy/` (compose, scripts, runbooks);
    - ci.yml's deploy job (a reusable `deploy.yml`, OIDC, SSM, the image
      by digest);
    - no cancelling on main;
    - `TestCITimeouts` covers every workflow (a job that `uses:` a
      reusable workflow counts as timed);
    - actionlint and shellcheck are clean.
  - **Contract changes** (`docs/api/deploy-handover.md`):
    - 429 with `Retry-After` on the routes above;
    - the per-record 429 in a sync push;
    - `/healthz/jobs` lists `audit_ship`.
  - **Verification (Sat 5 Dec):**
    - gofmt and vet are clean.
    - In the full `go test -race -p 4 ./...` run every package passed except
      two:
      - **`TestExportPack`:** its fixture renamed the owner without being
        the owner, which 000058 now refuses. It now renames as the owner.
      - **`internal/core/evidence`:** Postgres didn't come up in time
        (Docker Desktop under load).

      Both packages then passed on a rerun, `internal/app` whole, under
      `-race`.
    - The date tests pass as if at 00:30 and at 23:30 SAST.
    - Migrations 000057–000059 go up, down 3 and up again, run as a
      NOSUPERUSER owner. The schema dumps match.
  - **Not in this branch:** D12, the health-detail redaction (its own PR;
    rules in BUILD_PLAN, DEPLOY). The first deploy, the smoke test and the
    first restore drill are manual steps (`deploy/RUNBOOK.md`,
    `deploy/RESTORE.md`).

## Finding severity

A fixed product scale (decided 9 Nov 2026), not regime data, so findings
compare across sites and regimes. The source is `checklists.Severities`.
This table and the one in `docs/api/inspections.md` must match it word for
word (`TestSeverityDefinitions`). Fix wording only: a change of meaning
needs a new level, because past findings keep the old one. A practitioner
has yet to review the wording.

| key | label | definition |
|---|---|---|
| `low` | Low | A minor shortfall unlikely to cause injury (e.g. housekeeping or paperwork); fix at the next routine opportunity. |
| `medium` | Medium | Could cause an injury needing treatment, or breaks a regulation with no immediate danger; fix within days, not weeks. |
| `high` | High | Could cause serious injury or a reportable incident, but not imminently; fix before the affected work continues on the next shift. |
| `critical` | Critical | Imminent danger of death or serious injury; stop the affected work now and keep it stopped until it is made safe. |

A corrective action's default due date (D2) follows the time hints: days
after the local date it is raised, low 14, medium 7, high 1, critical 0
(`action_default_due_days`, 000018; `actions.DefaultDueDays` mirrors it).
A practitioner has yet to review these too.

## Requested by the frontend

- `/v1/me` to include `role`, `full_name` and `org_name` (the dashboard
  currently guesses the role from 403s).
- An endpoint listing the organisation's active members, so the dashboard can
  add people to a site. **Done in ONBOARD:** `GET /v1/members?status=active`
  (`docs/api/members.md`).
