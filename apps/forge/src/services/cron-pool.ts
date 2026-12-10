// ADR 0164: the hourly cron's jobs, a few at a time instead of all at once.
//
// Production logged "D1 DB is overloaded. Too many resources consumed within a 10 second window" in bursts at :17, the
// hourly cron's minute: about 20 jobs started together (each with its own D1 reads and writes) while the page
// snapshot pass rendered the heavy pages, the */5 Arena tick ran its credit guard, and visitors' renders queued behind
// them. D1's limit is per database, so the peak is what matters. These jobs only need to finish within the hour.

export interface CronJob {
  name: string;
  /** Logs its own outcome; a rejection is logged here and never stops the pool. */
  run: () => Promise<unknown>;
}

/** Jobs running at once in the hourly cron's pool. */
export const CRON_POOL_SIZE = 3;
/**
 * A job still running after this long gives up its place (it carries on in the background, inside the same cron
 * invocation): one hung fetch never holds back the rest. 18 jobs at 3 at a time stay well inside the 15 minutes a
 * scheduled invocation gets, even if every one of them hits this.
 */
export const CRON_JOB_SLOT_MS = 90_000;

/**
 * The pool starts no new job once this long has passed since the cron handler began; the jobs left wait for the next
 * hour (review, 10 Dec: a long pool must leave room for the rest of the handler inside its 15 minutes).
 */
export const CRON_POOL_DEADLINE_MS = 8 * 60_000;

export interface PoolOptions {
  /** ctx.waitUntil: handed each job's promise, so one that gave up its place still finishes. */
  keep?: (p: Promise<unknown>) => void;
  size?: number;
  slotMs?: number;
  /** Epoch ms after which no new job starts (the handler's start + CRON_POOL_DEADLINE_MS). */
  deadline?: number;
  /** Clock, for tests. */
  now?: () => number;
}

/** Runs the jobs, at most `size` at a time, in the given order, until `deadline`. Never rejects. */
export async function runPooled(jobs: CronJob[], o: PoolOptions = {}): Promise<{ ran: number; slow: string[]; deferred: string[] }> {
  const { keep = () => {}, size = CRON_POOL_SIZE, slotMs = CRON_JOB_SLOT_MS, deadline = Infinity, now = Date.now } = o;
  const queue = [...jobs];
  const slow: string[] = [];
  const deferred: string[] = [];
  let ran = 0;
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      if (now() >= deadline) {
        deferred.push(job.name, ...queue.splice(0).map((j) => j.name));
        return;
      }
      ran++;
      const p = Promise.resolve()
        .then(job.run)
        .then(
          () => "done" as const,
          (e) => {
            console.error(`${job!.name}_failed`, String(e).slice(0, 200));
            return "done" as const;
          },
        );
      keep(p);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const outcome = await Promise.race([p, new Promise<"slow">((r) => (timer = setTimeout(() => r("slow"), slotMs)))]);
      if (timer !== undefined) clearTimeout(timer);
      if (outcome === "slow") slow.push(job.name);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, jobs.length)) }, worker));
  return { ran, slow, deferred };
}
