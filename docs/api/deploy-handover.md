# DEPLOY handover (web and mobile)

What changed in the API for production, and what the dashboard and the
phone must do about it. One contract change: **429**.

## 429 Too Many Requests (new)

Body `{"error": "too many requests, try again later"}`, with a `Retry-After`
header in seconds. Wait that long before sending the same kind of request
again; don't retry sooner, and don't retry in a loop. These are the only
limited routes:

| Route | Counted per | Limit |
|---|---|---|
| `POST /v1/auth/login` | client IP | 30 a minute |
| `POST /v1/auth/login` | account (the email, case ignored, or the mobile) | 10 per 15 minutes |
| `POST /v1/auth/signup` | client IP | 10 an hour |
| `POST /v1/auth/refresh` | client IP | 120 a minute |
| `POST /v1/invites/preview`, `POST /v1/invites/accept` | client IP | 30 per 10 minutes, together |
| Uploads and file views, together: evidence declare, complete and view; `PUT /v1/files/:id`, `POST /v1/files/batch`, file complete; the worker competency and medical, vault, H&S file and appointment `…/view` | user | 1,500 per 10 minutes |

**Login form (web and phone).** On 429, say "Too many attempts. Try again in
N minutes" with N from `Retry-After`. Don't say whether the account exists.

**Refresh (phone).** A 429 on refresh is not a sign-out. Keep the session,
wait `Retry-After`, and try again. Only a 401 signs out.

**Uploads (phone).** A 429 on a declare, `complete` or `view` means pause
the upload queue for `Retry-After` seconds, then carry on in order. A day's
offline backlog of a few hundred photos (a declare and a complete each)
stays well under the limit.

**Sync push (phone).** A limited record comes back as its own result, with
`status: 429` and `retry_after`. The rest of the batch still runs:
non-upload records after it land as normal. Keep only the limited records
queued, in their order, and push them again after `retry_after`. Don't
resend the whole batch. `docs/api/sync.md` (Push) says the same.

**Dashboard (server-side calls): known gap, not fixed yet.** Every
dashboard call reaches the API from the Next.js server: `lib/api.ts`
(login, signup, invite preview and accept, the view links, uploads) and
`lib/refresh.ts` in `proxy.ts`. Behind the tunnel the API sees the
dashboard server's IP for all of them. So:
- all dashboard users share one per-IP budget: 30 logins a minute, 10
  signups an hour, 120 refreshes a minute, 30 invite links per 10
  minutes;
- the evidence and file access logs record the dashboard server's IP, not
  the viewer's.

Per-account and per-user limits are unaffected. The fix is planned
(BUILD_PLAN, DEPLOY: "the dashboard's client IP"). Until then, don't add
your own header carrying the browser's IP: the API ignores it, and must
keep ignoring it until it can tell the dashboard apart from anyone else.

## Other changes you will notice

- **Client IP in the access logs** is now the phone's or browser's real
  address behind Cloudflare. Nothing to do.
- **Health:** `GET /healthz/jobs` lists a new job, `audit_ship` (the access
  logs copied off the server every minute). It appears in `stale` if that
  stops.
- **Nothing else changed shape.** No field was added or removed.

## Coming next (its own PR)

**Injury and treatment details (D12, the role matrix approved Fri 27 Nov).**

- Owners, SHE officers and claims handlers see the four fields
  (`injury_description`, `body_part`, `treatment`, `died_at`). Every view is
  logged.
- A supervisor sees them only on incidents they reported, and sees that an
  IOD claim exists on those incidents.
- Everyone else gets `null` with `health_redacted: true`.

Build the incident screens to show "withheld" when `health_redacted` is
true, not an empty field. The exact types arrive with that PR.
