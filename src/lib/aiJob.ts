// Start an AI request as a background job and collect it by polling. A reasoned reading takes
// longer than a proxied request may stay open (about 100 seconds through Cloudflare), so the
// work is started with one short request and fetched with others. No request waits on the model.
// Plain logic with injected fetch and sleep: tested in server/aiJob.test.ts.

export const POLL_MS = 2500;
/** Stop asking after this long. The server ends a job itself at 20 minutes (JobStore maxRunMs). */
export const DEADLINE_MS = 15 * 60_000;
/** One poll, headers and body together, may take this long before it is abandoned. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** The start call's own limit. A server that answers in place takes as long as the model does,
 *  and nothing can arrive after the proxy's 100 seconds anyway. */
export const START_TIMEOUT_MS = 100_000;
/** ...and at least this many polls must have failed, so one failure either side of a sleeping
 *  laptop is not read as a two-minute outage. */
export const MIN_FAILED_POLLS = 5;
/** Polls may keep failing for this long (a blip, a tunnel restart) before the wait is given up. */
export const POLL_FAILURE_WINDOW_MS = 2 * 60_000;

interface HttpReply { ok: boolean; status: number; json(): Promise<any> }
export interface AiJobDeps {
  fetchFn?: (url: string, init?: any) => Promise<HttpReply>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  deadlineMs?: number;
  requestTimeoutMs?: number;
  startTimeoutMs?: number;
}

// Jobs started here and not yet collected, by request. When the wait is given up the server is
// usually still working, so asking for the same thing again picks that job up instead of paying
// for a second model run. Held for the page's lifetime; the server forgets a job on its own.
const pending = new Map<string, string>();
/** Test hook. */
export function _forgetPending(): void { pending.clear(); }

const LOST_CONTACT = "Lost contact with the server while waiting for the interpretation. Run it again to pick it back up.";
const SESSION_EXPIRED = "Your session expired while the interpretation was running. Sign in and run it again.";

/**
 * POST `body` to `path` asking for a job, then poll until it is done and return its result.
 * `failText` is what to say when the server gives no reason of its own.
 */
export async function runAiJob<T = any>(path: string, body: object, failText: string, deps: AiJobDeps = {}): Promise<T> {
  const fetchFn = deps.fetchFn ?? ((url: string, init?: any) => fetch(url, init));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.deadlineMs ?? DEADLINE_MS);
  const key = `${path}\n${JSON.stringify(body)}`;
  const requestTimeoutMs = deps.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;

  // Every request is short by design, so one that stalls (sent but never answered, or a body
  // that stops arriving) is abandoned and aborted instead of holding the wait open past its limits.
  const timed = async <R>(run: (signal: AbortSignal) => Promise<R>, limitMs = requestTimeoutMs): Promise<R> => {
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(ctl.signal),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { ctl.abort(); reject(new Error("request timed out")); }, limitMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** Poll one job to its end. `gone` means the server no longer knows it. */
  const collect = async (jobId: string): Promise<{ gone: boolean; result?: T }> => {
    let failingSince: number | null = null;
    let failures = 0;
    let last401 = false;
    // A poll that got no usable answer. Ridden out until they have gone on for the whole window.
    const failedPoll = (was401: boolean) => {
      last401 = was401;
      if (failingSince === null) failingSince = now();
      failures++;
      if (failures >= MIN_FAILED_POLLS && now() - failingSince >= POLL_FAILURE_WINDOW_MS) {
        throw new Error(last401 ? SESSION_EXPIRED : LOST_CONTACT);
      }
    };
    // The deadline is checked after a poll, never before one: a page that slept past it still
    // asks once, and collects a job that finished meanwhile.
    for (let first = true; first || now() < deadline; first = false) {
      await sleep(POLL_MS);
      let status: number, ok: boolean, job: any;
      try {
        ({ status, ok, job } = await timed(async (signal) => {
          const res = await fetchFn(`/api/ai/jobs/${encodeURIComponent(jobId)}`, { signal });
          return { status: res.status, ok: res.ok, job: res.ok ? await res.json().catch(() => null) : null };
        }));
      } catch {
        failedPoll(false);
        continue;
      }
      if (status === 404) { pending.delete(key); return { gone: true }; }
      // A 401 can be one failed token refresh, not the end of the session: retry it like any other.
      if (!ok) { failedPoll(status === 401); continue; }
      if (job?.status === "running") { failingSince = null; failures = 0; continue; }
      if (job?.status === "done") { pending.delete(key); return { gone: false, result: job.result as T }; }
      if (job?.status === "error") { pending.delete(key); throw new Error(job.error || failText); }
      // A 200 that is not a job (an interstitial, a login page) is no answer at all.
      failedPoll(false);
    }
    throw new Error("The interpretation is taking too long. Run it again to pick it back up.");
  };

  const earlier = pending.get(key);
  if (earlier) {
    const got = await collect(earlier);
    if (!got.gone) return got.result as T;
  }

  let started: { status: number; ok: boolean; body: any };
  try {
    started = await timed(async (signal) => {
      const res = await fetchFn(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, async: true }),
        signal,
      });
      return { status: res.status, ok: res.ok, body: await res.json().catch(() => null) };
    }, deps.startTimeoutMs ?? START_TIMEOUT_MS);
  } catch {
    throw new Error(failText);
  }
  if (!started.ok) throw new Error(started.body?.error || failText);
  const first = started.body;
  if (first === null) throw new Error(failText);
  // A server that answered in place (no job) has already sent the result.
  if (started.status !== 202 || !first.jobId) return first as T;

  pending.set(key, first.jobId);
  const got = await collect(first.jobId);
  if (got.gone) throw new Error("The interpretation was lost (the server restarted). Please run it again.");
  return got.result as T;
}
