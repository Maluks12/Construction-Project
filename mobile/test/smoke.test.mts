// Tests for bytes.ts and routes.ts. Run with `npm test` (Node 22.18 or later: it runs
// TypeScript by stripping the types).

import { strict as assert } from "node:assert";
import { fromBase64, fromUtf8, toUtf8, tokenClaims } from "../src/lib/bytes.ts";
import { batchable, pushRoute, siteOf } from "../src/lib/routes.ts";

// UTF-8 round trip, including the names the import warns about and an emoji.
for (const s of ["Gërhard Bouwerk Mé", "plain", "😀 tick ✓", ""]) {
  assert.equal(fromUtf8(toUtf8(s)), s);
}
assert.deepEqual([...toUtf8("ë")], [0xc3, 0xab]);
// A JWT payload, base64url without padding.
const payload = Buffer.from(JSON.stringify({ sub: "u-1", org: "o-1", sid: "s" })).toString("base64url");
assert.deepEqual(tokenClaims(`x.${payload}.y`), { sub: "u-1", org: "o-1", sid: "s" });
assert.equal(tokenClaims("garbage"), null);
assert.deepEqual([...fromBase64("AQID")], [1, 2, 3]);

const s = "11111111-1111-4111-8111-111111111111";
assert.equal(pushRoute("PUT", `/v1/sites/${s}/inspections/abc/items/scaffold_base`)?.label, "Inspection answer");
assert.equal(pushRoute("PUT", `/v1/sites/${s}/inspections/abc/items/scaffold_base`)?.params.itemKey, "scaffold_base");
assert.equal(pushRoute("POST", `/v1/sites/${s}/inspections/abc/items/x`), null);
assert.equal(pushRoute("POST", "/v1/auth/logout"), null);
assert.equal(pushRoute("PUT", `/v1/construction/sites/${s}/diary/2026-11-28/revisions/r1`)?.label, "Site diary");
assert.equal(pushRoute("PUT", `/v1/sites/${s}/sign-in-sheets/2026-11-28/e1`)?.params.date, "2026-11-28");
assert.equal(batchable(`/v1/sites/${s}/inspections/a/items/x%20y`), false);
assert.equal(batchable(`/v1/sites/${s}/inspections/a`), true);
assert.equal(siteOf(`/v1/construction/sites/${s}/diary/x`), s);
assert.equal(siteOf("/v1/workers/w"), null);
console.log("smoke: ok");
