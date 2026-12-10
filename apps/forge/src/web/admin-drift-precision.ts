import { eq } from "drizzle-orm";
import type { Context } from "hono";
import { z } from "zod";
import * as t from "../db/schema";
import { getDb } from "../services/db";
import { LABEL, loadVerdictSets, precisionSample, precisionSummary, READER_KINDS, saveVerdicts, VERDICTS, type SampleClass } from "../services/drift-panel";
import { isAdmin } from "../services/identity";
import { currentSession } from "./dashboard";
import { PRECISION_PATH } from "./live-drift";
import { site } from "./pages";
import { checkCsrf, csrfToken } from "./session";

// ADR 0161: founders only. A reproducible stratified sample of the frozen panel's change events in the window, verdicts
// recorded by readers (people or agents, said which), and per-class precision. Nothing here is public or cached.

type Ctx = Context<{ Bindings: Env }>;
export const SAMPLE_PATH = "/admin/drift/sample.json";
export const VERDICTS_PATH = "/admin/drift/verdicts";
const NO_STORE = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

async function admin(c: Ctx) {
  const s = await currentSession(c).catch(() => null);
  if (!s) return null;
  const me = await getDb(c.env).query.humans.findFirst({ where: eq(t.humans.id, s.session.h) });
  return me && isAdmin(c.env, me.githubId) ? s : null;
}

const refused = (c: Ctx) => c.json({ error: "admin_only", needed: "a signed-in founder session (ADMIN_GITHUB_IDS)" }, 403, NO_STORE);
const badSeed = (c: Ctx) => c.json({ error: "invalid_seed", needed: "seed: 1-64 characters of A-Z a-z 0-9 . _ -", examples: ["panel-2026-12-01-a"] }, 400, NO_STORE);

site.get(SAMPLE_PATH, async (c) => {
  const s = await admin(c);
  if (!s) return refused(c);
  const seed = c.req.query("seed") ?? "";
  if (!LABEL.test(seed)) return badSeed(c);
  const sample = await precisionSample(c.env.DB, seed);
  return c.json({ ...sample, record_with: { method: "POST", path: VERDICTS_PATH, csrf: await csrfToken(c.env.SESSION_SECRET, s.token) } }, 200, NO_STORE);
});

const verdictBody = z.object({
  csrf: z.string().min(1).max(200),
  seed: z.string().regex(LABEL),
  reader: z.string().regex(LABEL),
  reader_kind: z.enum(READER_KINDS),
  verdicts: z
    .array(z.object({ event_id: z.number().int().positive(), verdict: z.enum(VERDICTS) }))
    .min(1)
    .max(200),
});

site.post(VERDICTS_PATH, async (c) => {
  const origin = c.req.header("Origin");
  if (origin && origin !== c.env.PUBLIC_ORIGIN) return refused(c);
  const s = await admin(c);
  if (!s) return refused(c);
  const parsed = verdictBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })) }, 400, NO_STORE);
  const b = parsed.data;
  if (!(await checkCsrf(c.env.SESSION_SECRET, s.token, b.csrf))) return refused(c);
  // Only events in this seed's draw can be judged; each event's class comes from the draw, not from the reader.
  const sample = await precisionSample(c.env.DB, b.seed);
  // While the window is open the draw can still change, so verdicts wait until it has closed.
  if (!sample.window_complete) return c.json({ error: "window_open", window_to: sample.window_to, needed: "verdicts are accepted once the observation window has closed" }, 409, NO_STORE);
  const classOf = new Map(sample.items.map((i) => [i.event_id, i.change_class]));
  const outside = b.verdicts.filter((v) => !classOf.has(v.event_id)).map((v) => v.event_id);
  if (outside.length) return c.json({ error: "not_in_sample", event_ids: outside.slice(0, 50) }, 400, NO_STORE);
  const seen = new Map<number, (typeof b.verdicts)[number]>();
  for (const v of b.verdicts) seen.set(v.event_id, v);
  const verdicts = [...seen.values()].map((v) => ({ event_id: v.event_id, change_class: classOf.get(v.event_id) as SampleClass, verdict: v.verdict }));
  const recorded_at = new Date().toISOString();
  await saveVerdicts(c.env.KV, { version: 1, seed: b.seed, reader: b.reader, reader_kind: b.reader_kind, recorded_at, verdicts });
  return c.json({ data_kind: "forge_drift_precision_verdicts_saved", seed: b.seed, reader: b.reader, reader_kind: b.reader_kind, verdicts: verdicts.length, recorded_at }, 200, NO_STORE);
});

site.get(PRECISION_PATH, async (c) => {
  if (!(await admin(c))) return refused(c);
  const seed = c.req.query("seed") ?? "";
  if (!LABEL.test(seed)) return badSeed(c);
  const [sample, sets] = await Promise.all([precisionSample(c.env.DB, seed), loadVerdictSets(c.env.KV, seed)]);
  return c.json(precisionSummary(sample, sets), 200, NO_STORE);
});

