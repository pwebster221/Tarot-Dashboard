// server/jobs.ts — an in-memory store of long-running AI work, so the browser can start an
// interpretation and collect it by polling. A reasoned reading runs past the 100 seconds a
// proxied request may stay open (Cloudflare), and the one long request it used to ride on was
// cut off while the server was still working (2026-12-01).
//
// Held in this process only: a restart forgets every job, and the client is told to run it
// again. One process serves the dashboard, so nothing needs to be shared.
import { randomUUID } from "node:crypto";

export type JobView =
  | { status: "running" }
  | { status: "done"; result: unknown }
  | { status: "error"; error: string };

interface Job { owner: string; view: JobView; finishedAt: number | null }

export interface JobStoreOptions {
  /** How long a finished job stays collectable. */
  ttlMs?: number;
  /** Jobs one owner may have running at once; more is refused. */
  maxRunning?: number;
  now?: () => number;
}

export class JobStore {
  private jobs = new Map<string, Job>();
  private ttlMs: number;
  private maxRunning: number;
  private now: () => number;

  constructor(opts: JobStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 30 * 60_000;
    this.maxRunning = opts.maxRunning ?? 6;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Run `work` in the background and return the id to collect it by. Throws when the owner
   * already has `maxRunning` jobs going. A failure becomes the job's error and is handed to
   * `onError` as well, so the caller can log it.
   */
  start(owner: string, work: () => Promise<unknown>, onError?: (err: unknown) => void): string {
    this.sweep();
    let running = 0;
    for (const j of this.jobs.values()) if (j.owner === owner && j.view.status === "running") running++;
    if (running >= this.maxRunning) {
      throw new Error(`${running} interpretations are already running; wait for one to finish`);
    }
    const id = randomUUID();
    const job: Job = { owner, view: { status: "running" }, finishedAt: null };
    this.jobs.set(id, job);
    Promise.resolve()
      .then(work)
      .then(
        (result) => { job.view = { status: "done", result }; },
        (err) => {
          job.view = { status: "error", error: err instanceof Error ? err.message : String(err) };
          try { onError?.(err); } catch { /* a logger must not undo the job's own outcome */ }
        },
      )
      .finally(() => { job.finishedAt = this.now(); });
    return id;
  }

  /** The job's state, or null when the id is unknown, expired, or belongs to someone else. */
  get(id: string, owner: string): JobView | null {
    this.sweep();
    const job = this.jobs.get(id);
    return job && job.owner === owner ? job.view : null;
  }

  /** Forget finished jobs past their ttl. A running job is kept however long it takes. */
  private sweep(): void {
    const cutoff = this.now() - this.ttlMs;
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== null && job.finishedAt <= cutoff) this.jobs.delete(id);
    }
  }
}
