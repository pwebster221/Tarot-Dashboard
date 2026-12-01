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

interface Job {
  owner: string; view: JobView; startedAt: number; finishedAt: number | null;
  /** What was asked, when the caller says; the same ask from the same owner joins this job. */
  key?: string;
  /** A done result has been handed out at least once. */
  collected: boolean;
  onError?: (err: unknown) => void;
}

/** Thrown by `start` when the owner is at the running cap: a refusal, not a fault. */
export class TooManyJobsError extends Error {}

export interface JobStoreOptions {
  /** How long a finished job stays collectable. */
  ttlMs?: number;
  /** Jobs one owner may have running at once; more is refused. */
  maxRunning?: number;
  /** A job still running after this long is ended as an error, so a hung call frees its slot. */
  maxRunMs?: number;
  /** Finished jobs kept per owner; past it the oldest is dropped. */
  maxFinished?: number;
  now?: () => number;
}

export class JobStore {
  private jobs = new Map<string, Job>();
  private ttlMs: number;
  private maxRunning: number;
  private maxRunMs: number;
  private maxFinished: number;
  private now: () => number;

  constructor(opts: JobStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 30 * 60_000;
    this.maxRunning = opts.maxRunning ?? 6;
    this.maxRunMs = opts.maxRunMs ?? 20 * 60_000;
    this.maxFinished = opts.maxFinished ?? 30;
    this.now = opts.now ?? Date.now;
  }

  /**
   * Run `work` in the background and return the id to collect it by. Throws TooManyJobsError
   * when the owner already has `maxRunning` jobs going. A failure becomes the job's error and
   * is handed to `onError` as well, so the caller can log it.
   *
   * With a `key` (what is being asked), a start joins the owner's job for that key if one is
   * running, or finished with a result nobody has collected, and returns its id without running
   * `work`. So a reload, a second tab, or a lost reply cannot pay for the same reading twice.
   * A failed job, or a result already collected, is not joined: asking again means again.
   */
  start(owner: string, work: () => Promise<unknown>, onError?: (err: unknown) => void, key?: string): string {
    this.sweep();
    if (key !== undefined) {
      for (const [id, j] of this.jobs) {
        if (j.owner !== owner || j.key !== key) continue;
        if (j.view.status === "running" || (j.view.status === "done" && !j.collected)) return id;
      }
    }
    let running = 0;
    for (const j of this.jobs.values()) if (j.owner === owner && j.view.status === "running") running++;
    if (running >= this.maxRunning) {
      throw new TooManyJobsError(`${running} interpretations are already running; wait for one to finish`);
    }
    const id = randomUUID();
    const job: Job = { owner, view: { status: "running" }, startedAt: this.now(), finishedAt: null, key, collected: false, onError };
    this.jobs.set(id, job);
    // A job the sweep already ended (it ran past maxRunMs) keeps that outcome if its work
    // settles later. Ending a job only stops waiting for it: the work itself is not cancelled.
    const settle = (view: JobView) => {
      if (job.view.status !== "running") return false;
      job.view = view;
      job.finishedAt = this.now();
      return true;
    };
    Promise.resolve()
      .then(work)
      .then(
        (result) => { settle({ status: "done", result }); },
        (err) => {
          const message = err instanceof Error ? err.message : String(err);
          // Reported even when the job was already ended, or the real cause never reaches the log.
          this.report(job, settle({ status: "error", error: message }) ? err : new Error(`failed after it was ended: ${message}`));
        },
      );
    return id;
  }

  /** The job's state, or null when the id is unknown, expired, or belongs to someone else. */
  get(id: string, owner: string): JobView | null {
    this.sweep();
    const job = this.jobs.get(id);
    if (!job || job.owner !== owner) return null;
    if (job.view.status === "done") job.collected = true;
    return job.view;
  }

  private report(job: Job, err: unknown): void {
    try { job.onError?.(err); } catch { /* a logger must not undo the job's own outcome */ }
  }

  /**
   * Housekeeping, run on every start and get (the dashboard polls, so it runs often): end jobs
   * that ran past maxRunMs, forget finished jobs past their ttl, and keep at most maxFinished
   * finished jobs per owner. A job is never dropped while it is running.
   */
  private sweep(): void {
    const now = this.now();
    const finished = new Map<string, [string, number][]>();
    for (const [id, job] of this.jobs) {
      if (job.finishedAt === null && now - job.startedAt >= this.maxRunMs) {
        job.view = { status: "error", error: "The interpretation took too long and was given up on. Please run it again." };
        job.finishedAt = now;
        this.report(job, new Error(`still running after ${Math.round(this.maxRunMs / 60_000)} min; given up on (its work was not cancelled)`));
      }
      if (job.finishedAt === null) continue;
      if (job.finishedAt <= now - this.ttlMs) { this.jobs.delete(id); continue; }
      let list = finished.get(job.owner);
      if (!list) finished.set(job.owner, (list = []));
      list.push([id, job.finishedAt]);
    }
    for (const list of finished.values()) {
      if (list.length <= this.maxFinished) continue;
      list.sort((a, b) => a[1] - b[1]);
      for (const [id] of list.slice(0, list.length - this.maxFinished)) this.jobs.delete(id);
    }
  }
}
