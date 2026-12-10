import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";

await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// No test reaches OSV: checks read recorded responses instead (crisis-wave plan C1).
import { osvTransport } from "../src/services/advisories";
import { fakeOsv } from "./osv-fake";
osvTransport.fetch = fakeOsv();

// Nor CISA: the KEV download is answered "unavailable" unless a test passes its own feed (crisis-wave plan C3).
import { kevTransport } from "../src/services/kev";
kevTransport.fetch = (async () => new Response("offline in tests", { status: 503 })) as unknown as typeof fetch;

// Nor the npm and PyPI registries: fingerprint look-ups (ADR 0056) answer "unavailable" unless a test records its own.
import { registryTransport } from "../src/services/registry";
registryTransport.fetch = (async () => new Response("offline in tests", { status: 503 })) as unknown as typeof fetch;

// ADR 0116: the public totals snapshot (one per clock minute) is off in tests, so a test that adds rows reads them
// straight back; test/public-numbers.test.ts turns it on to check the pages agree.
import { publicNumbersCache } from "../src/services/public-numbers";
publicNumbersCache.enabled = false;

// ADR 0154: the KV page snapshots and the KV check-answer copy are off in tests for the same reason;
// test/page-snapshots.test.ts turns them on.
import { pageSnapshots } from "../src/web/page-snapshots";
import { checkKvCache } from "../src/services/forge";
pageSnapshots.enabled = false;
checkKvCache.enabled = false;

// Nor any page the claim verifier reads elsewhere (ADR 0120): outside URLs answer 503 unless a test records its own.
import { claimsTransport } from "../src/services/claims";
claimsTransport.fetch = (async () => new Response("offline in tests", { status: 503 })) as typeof claimsTransport.fetch;

// ADR 0165: nor any agent card (or JWKS) a check reads: outside URLs answer 404 unless a test records its own.
import { safeFetchTransport } from "../src/services/safe-fetch";
safeFetchTransport.fetch = (async () => new Response("offline in tests", { status: 404 })) as typeof safeFetchTransport.fetch;
