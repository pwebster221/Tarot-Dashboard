// Start an AI request as a background job and collect it by polling. A reasoned reading takes
// longer than a proxied request may stay open (about 100 seconds through Cloudflare), so the
// work is started with one short request and fetched with others. No request waits on the model.
// Plain logic with injected fetch and sleep: tested in server/aiJob.test.ts.

export const POLL_MS = 2500;
/** Stop asking after this long; the server's own budgets end a job well before it. */
export const DEADLINE_MS = 15 * 60_000;
/** Consecutive failed polls ridden out before giving up (a blip, a restart of the tunnel). */
export const MAX_POLL_FAILURES = 6;

interface HttpReply { ok: boolean; status: number; json(): Promise<any> }
export interface AiJobDeps {
  fetchFn?: (url: string, init?: any) => Promise<HttpReply>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  deadlineMs?: number;
}

/**
 * POST `body` to `path` asking for a job, then poll until it is done and return its result.
 * `failText` is what to say when the server gives no reason of its own.
 */
export async function runAiJob<T = any>(path: string, body: object, failText: string, deps: AiJobDeps = {}): Promise<T> {
  const fetchFn = deps.fetchFn ?? ((url: string, init?: any) => fetch(url, init));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const deadline = now() + (deps.deadlineMs ?? DEADLINE_MS);

  const started = await fetchFn(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, async: true }),
  });
  if (!started.ok) {
    const err = await started.json().catch(() => null);
    throw new Error(err?.error || failText);
  }
  const first = await started.json();
  // A server that answered in place (no job) has already sent the result.
  if (started.status !== 202 || !first?.jobId) return first as T;

  let failures = 0;
  while (now() < deadline) {
    await sleep(POLL_MS);
    let res: HttpReply;
    try {
      res = await fetchFn(`/api/ai/jobs/${encodeURIComponent(first.jobId)}`);
    } catch {
      if (++failures >= MAX_POLL_FAILURES) throw new Error("Lost contact with the server while waiting for the interpretation.");
      continue;
    }
    if (res.status === 404) throw new Error("The interpretation was lost (the server restarted). Please run it again.");
    if (res.status === 401) throw new Error("Your session expired while the interpretation was running. Sign in and run it again.");
    if (!res.ok) {
      if (++failures >= MAX_POLL_FAILURES) throw new Error("Lost contact with the server while waiting for the interpretation.");
      continue;
    }
    failures = 0;
    const job = await res.json().catch(() => null);
    if (job?.status === "done") return job.result as T;
    if (job?.status === "error") throw new Error(job.error || failText);
  }
  throw new Error("The interpretation is taking too long. Please run it again.");
}
