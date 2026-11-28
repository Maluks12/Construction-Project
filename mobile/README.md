# SiteProof mobile app

Expo (SDK 58) / React Native app for supervisors and SHE officers on site:
inspections, incident reports, evidence photos, corrective actions and the
legal call-now prompt. It talks to the Go API in `../construction_db`.

## Run it

The API must be running first (see `../construction_db`), on port 8080.

```powershell
cd mobile
npm install
Copy-Item .env.example .env.local   # first time only, then set the address
npx expo start
```

Then press `a` for an Android emulator, or scan the QR code with a phone.

**The phone must be able to reach the API.** Set `EXPO_PUBLIC_API_URL` in
`.env.local`: `http://10.0.2.2:8080` for the Android emulator, or
`http://<your PC's Wi-Fi address>:8080` for a real phone on the same Wi-Fi
(`ipconfig` shows the address; Windows Firewall has to allow port 8080).
Photos upload straight to storage, so MinIO's address in the API's signed
links has to be reachable from the phone too.

The camera, secure storage and file modules are native code. They are in
Expo Go; a release build is made with EAS (`npx eas-cli@latest build`).

## How it's put together

```
src/
  theme.ts              Colours, fonts and icons from the prototype
  components/ui.tsx     Screen, Card, Row, Pill, Button, Field, tab bar...
  lib/
    api.ts              The only code that calls the Go API; tokens, refresh
    api-error.ts        ApiError (status 0: no signal)
    session.tsx         Who is signed in (GET /v1/me: role, capabilities), which site
    evidence.ts         Photo: shrink, hash, declare, upload, complete (or queue)
    offline.ts          Wires the offline pieces into the app (SYNC)
    outbox.ts           The queue of captures waiting to send
    local.ts            The phone's copy: pulled records, answers built offline
    sync.ts             Push the outbox, upload photos, pull what changed
    routes.ts           The writes a sync push may carry
    store.ts            Encrypted per-person storage (AES-GCM, key in secure storage)
    device.ts           This phone's device_id
    bytes.ts            UTF-8 and base64 without TextEncoder
    types.ts            Copied from ../web/src/lib/types.ts (keep identical)
    regime.ts           Incident types: the sync's reference data, else a copy
  app/                  Expo Router: one file per screen
    sign-in             Email or mobile + password
    index               Today: call-now banner, checks due, my actions
    inspect             Start or carry on an inspection
    inspection/[id]     Answer an item; .../complete to review and complete
    report              Report an incident (version 1)
    call/[deadlineId]   Log that a legal deadline was met
    witness/[incidentId] Take a witness statement
    action/[id]         Close out a corrective action with a photo
    alerts              Live deadlines and the notifications inbox
    sign-ins            The gate: sign people in and out of the site
    toolbox             Today's toolbox talks; start one
    talk/[id]           A talk: tap to sign, photos, close it
    diary               Today's site diary; addenda after midnight
    outbox              What waits to send, and what needs you
```

**Tokens** live in the device's secure storage (Keychain / Keystore) via
`expo-secure-store`. The access token lasts 15 minutes; `api.ts` swaps the
refresh token for a new pair, and shares one refresh call between every
request that needs it, because the API revokes a session whose refresh token
is used twice.

**Ids come from the phone.** Inspections, incidents, photos, close-outs and
call logs are all `PUT` under a UUID made up on the phone, so sending one
twice is harmless. Every capture also carries this phone's `device_id`.

**Offline (SYNC, `docs/api/sync.md`).** A whole shift can be worked without
signal:

- Captures go straight to the server when there's signal. Without it, or
  while earlier ones still wait, they wait in the **outbox**, in the order
  they were made, and the screen gets an answer built on the phone (a talk
  started offline shows, with the names signed on it). Photos wait too:
  their bytes stay on the phone until the sync uploads and seals them.
- Reads without signal come from the **phone's copy**: everything the sync
  pull sends (each site's inspections, actions, deadlines, talks, sign-in
  days, diary, roster; the organisation's workers and your notifications),
  the regime's reference data (checklists, topics, incident types), and the
  answers of reads made online. Lists like "my actions" are built from it.
- The **sync** runs at start-up, when the app comes back to the foreground,
  every minute while it's open, and soon after anything is queued: push in
  batches, upload photos, pull from each scope's cursor. Each record's
  answer decides what happens to it; conflicts and refusals go to the
  Outbox's "Needs you".
- Everything is kept per person, **encrypted** (AES-256-GCM via
  `expo-crypto`, the key in secure storage under that person). Signing out
  keeps it, locked to them, for when they sign in again.
- A bar under each screen's header says what most needs saying: no signal,
  records waiting, records that need you, the phone's clock more than 5
  minutes off, or the sign-in ending within 24 hours.
- The sync logic (`outbox.ts`, `local.ts`, `sync.ts`, `routes.ts`,
  `bytes.ts`) has no React Native imports, so it's tested in Node against a
  fake API.

**Paper registers.** A talk's signed paper register: photograph it on the
talk's screen, then type each name from it as signed on paper. The site's
paper sign-in sheet: photograph it at the gate, then sign each name in from
it.

## What isn't built yet

- **Offline limits.** What only the server works out shows after the next
  sync: an incident's deadlines, a sign-in's warnings, findings from a
  completed inspection. Records keep growing on the phone with the site (no
  storage budget yet, sync handover A.3), and there's no Wi-Fi-only setting.
- **Push notifications.** The Notifications screen shows the inbox the
  server keeps (the same reminders go by email); nothing is pushed yet.
- **The diary's other sections** (weather times, plant, instructions,
  delays, visitors, deliveries) are kept as saved; only labour by firm is
  edited on the phone.
- **Amending an incident** is done on the dashboard.
- **Accepting an invite** in the app: the invite link opens the dashboard.
- Checked with `npx tsc --noEmit`, `npx expo lint`, a Metro bundle and the
  sync tests in Node, **not yet run on a device**. The photo flow and the
  sync in particular need a run against the real API and MinIO: go offline
  (aeroplane mode) mid-inspection, capture, come back online, and check the
  Outbox empties.

## Checks

```powershell
npx tsc --noEmit
npx expo lint
npx expo-doctor
npm test
```

`npm test` runs the offline sync's tests (`test/`) in Node against a fake
API. It needs Node 22.18 or later, which runs TypeScript by stripping the
types.
