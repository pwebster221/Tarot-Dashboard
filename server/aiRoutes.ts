// server/aiRoutes.ts — the HTTP contract of the AI endpoints, apart from what each one computes.
// Each endpoint can run two ways. A plain POST answers in place. A POST with `async: true`
// starts a job and answers 202 with its id at once; the result is collected from
// GET /api/ai/jobs/:id. The dashboard always asks for a job, because a reasoned reading outlasts
// the 100 seconds a proxied request may stay open. Both handlers sit behind requireAuth, which
// puts the signed-in user's subject on `req.user.sub`. Jobs are owned by that subject, so a
// user's sessions share their jobs and their running cap.
import { createHash } from "node:crypto";
import { JobStore, TooManyJobsError } from "./jobs.ts";

type Log = (...args: unknown[]) => void;

/** JSON with object keys in sorted order, so the same request always reads the same. */
function stableJson(v: any): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** What is being asked of one endpoint: the endpoint and its request body, less the `async` flag. */
export function requestKey(label: string, body: any): string {
  const { async: _async, ...asked } = body ?? {};
  return `${label}:${createHash("sha256").update(stableJson(asked)).digest("hex")}`;
}

/** The POST handler for one AI endpoint; `work` computes its payload from the request body. */
export function aiPostHandler(
  jobs: JobStore, label: string, work: (body: any) => Promise<object>, log: Log = console.error,
) {
  return async (req: any, res: any) => {
    const body = req.body ?? {};
    const failed = (err: unknown) => log(`[AI Server Error] ${label}:`, err);
    if (body.async === true) {
      try {
        return res.status(202).json({ jobId: jobs.start(req.user.sub, () => work(body), failed, requestKey(label, body)) });
      } catch (err: any) {
        if (err instanceof TooManyJobsError) return res.status(429).json({ error: err.message });
        failed(err);
        return res.status(500).json({ error: err?.message || "could not start the interpretation" });
      }
    }
    try {
      res.json(await work(body));
    } catch (err: any) {
      failed(err);
      res.status(500).json({ error: err.message });
    }
  };
}

/** GET a job's state. It is visible only to the user who started it (their `sub`, so any of
 *  their sessions); anything else is a 404. */
export function aiJobHandler(jobs: JobStore) {
  return (req: any, res: any) => {
    const job = jobs.get(String(req.params?.id ?? "").slice(0, 64), req.user.sub);
    if (!job) return res.status(404).json({ error: "unknown job" });
    res.set("Cache-Control", "no-store").json(job);
  };
}
