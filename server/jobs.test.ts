import { test } from "node:test";
import assert from "node:assert/strict";
import { JobStore } from "./jobs.ts";

const tick = () => new Promise((r) => setImmediate(r));
function deferred<T>() {
  let resolve!: (v: T) => void, reject!: (e: any) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("a started job is running, then done with its result", async () => {
  const jobs = new JobStore();
  const d = deferred<object>();
  const id = jobs.start("paul", () => d.promise);
  assert.deepEqual(jobs.get(id, "paul"), { status: "running" });
  d.resolve({ result: "READING" });
  await tick();
  assert.deepEqual(jobs.get(id, "paul"), { status: "done", result: { result: "READING" } });
});

test("a job that throws ends as an error carrying the message", async () => {
  const jobs = new JobStore();
  const id = jobs.start("paul", async () => { throw new Error("Claude declined: cyber"); });
  await tick();
  assert.deepEqual(jobs.get(id, "paul"), { status: "error", error: "Claude declined: cyber" });
});

test("a failure is handed to onError, so the service log still records it", async () => {
  const seen: any[] = [];
  const jobs = new JobStore();
  jobs.start("paul", async () => { throw new Error("boom"); }, (e) => seen.push(e));
  await tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].message, "boom");
});

test("work that throws synchronously is an error, not a crash", async () => {
  const jobs = new JobStore();
  const id = jobs.start("paul", () => { throw new Error("sync"); });
  await tick();
  assert.equal(jobs.get(id, "paul")?.status, "error");
});

test("a job is invisible to anyone but its owner, and an unknown id is null", () => {
  const jobs = new JobStore();
  const id = jobs.start("paul", () => new Promise(() => {}));
  assert.equal(jobs.get(id, "someone-else"), null);
  assert.equal(jobs.get("no-such-id", "paul"), null);
});

test("job ids are unguessable and distinct", () => {
  const jobs = new JobStore();
  const a = jobs.start("paul", async () => 1), b = jobs.start("paul", async () => 2);
  assert.notEqual(a, b);
  assert.match(a, /^[0-9a-f-]{36}$/);
});

test("a finished job is kept for the ttl, then forgotten", async () => {
  let now = 1_000;
  const jobs = new JobStore({ ttlMs: 60_000, now: () => now });
  const id = jobs.start("paul", async () => "x");
  await tick();
  now += 59_000;
  assert.equal(jobs.get(id, "paul")?.status, "done");
  now += 2_000;
  assert.equal(jobs.get(id, "paul"), null);
});

test("a job still running is never dropped by the ttl", () => {
  let now = 0;
  const jobs = new JobStore({ ttlMs: 1_000, maxRunMs: Infinity, now: () => now });
  const id = jobs.start("paul", () => new Promise(() => {}));
  now += 10_000_000;
  jobs.start("paul", async () => 1);            // a start sweeps the store
  assert.deepEqual(jobs.get(id, "paul"), { status: "running" });
});

test("one owner cannot hold more than maxRunning jobs at once", async () => {
  const jobs = new JobStore({ maxRunning: 2 });
  const d = deferred<number>();
  jobs.start("paul", () => d.promise);
  jobs.start("paul", () => new Promise(() => {}));
  assert.throws(() => jobs.start("paul", async () => 3), /already running/);
  jobs.start("other", async () => 4);            // the cap is per owner
  d.resolve(1);
  await tick();
  jobs.start("paul", async () => 5);             // a finished job frees a slot
});

// --- review findings, PR #9 ---
import { TooManyJobsError } from "./jobs.ts";

test("a job that never settles is ended as an error at maxRunMs and frees its slot", async () => {
  let now = 0;
  const jobs = new JobStore({ maxRunning: 1, maxRunMs: 1_000, now: () => now });
  const id = jobs.start("paul", () => new Promise(() => {}));
  now += 999;
  assert.deepEqual(jobs.get(id, "paul"), { status: "running" });
  now += 2;
  const view = jobs.get(id, "paul");
  assert.equal(view?.status, "error");
  assert.match((view as any).error, /took too long/);
  jobs.start("paul", async () => 1);             // the slot is free again
});

test("work that settles after it was timed out does not overwrite the timeout", async () => {
  let now = 0;
  const d = deferred<string>();
  const jobs = new JobStore({ maxRunMs: 1_000, now: () => now });
  const id = jobs.start("paul", () => d.promise);
  now += 5_000;
  assert.equal(jobs.get(id, "paul")?.status, "error");
  d.resolve("late");
  await tick();
  assert.equal(jobs.get(id, "paul")?.status, "error");
});

test("the running cap throws TooManyJobsError, so callers can tell it from a fault", () => {
  const jobs = new JobStore({ maxRunning: 1 });
  jobs.start("paul", () => new Promise(() => {}));
  assert.throws(() => jobs.start("paul", async () => 1), TooManyJobsError);
});

test("an owner's finished jobs are capped: the oldest is dropped first", async () => {
  let now = 0;
  const jobs = new JobStore({ maxFinished: 2, now: () => now });
  const ids: string[] = [];
  for (let i = 0; i < 4; i++) { ids.push(jobs.start("paul", async () => i)); await tick(); now += 10; }
  jobs.start("other", async () => 9);
  assert.equal(jobs.get(ids[0], "paul"), null);
  assert.equal(jobs.get(ids[1], "paul"), null);
  assert.equal(jobs.get(ids[2], "paul")?.status, "done");
  assert.equal(jobs.get(ids[3], "paul")?.status, "done");
});

// --- second review pass, PR #9 ---
test("the same request from the same owner joins the job already running", async () => {
  const jobs = new JobStore();
  let runs = 0;
  const d = deferred<string>();
  const a = jobs.start("paul", () => { runs++; return d.promise; }, undefined, "deep:abc");
  const b = jobs.start("paul", () => { runs++; return d.promise; }, undefined, "deep:abc");
  assert.equal(a, b);
  await tick();
  assert.equal(runs, 1);
  assert.notEqual(jobs.start("paul", async () => 1, undefined, "deep:other"), a);
  assert.notEqual(jobs.start("someone-else", async () => 1, undefined, "deep:abc"), a);
});

test("a finished result nobody collected is handed to the same request; once collected, a new run starts", async () => {
  const jobs = new JobStore();
  const a = jobs.start("paul", async () => "READING", undefined, "deep:abc");
  await tick();
  const b = jobs.start("paul", async () => "SECOND", undefined, "deep:abc");
  assert.equal(b, a);                                         // the page reloaded before collecting
  assert.deepEqual(jobs.get(a, "paul"), { status: "done", result: "READING" });
  const c = jobs.start("paul", async () => "THIRD", undefined, "deep:abc");
  assert.notEqual(c, a);                                      // collected: asking again means again
});

test("a failed job is never joined: the same request runs afresh", async () => {
  const jobs = new JobStore();
  const a = jobs.start("paul", async () => { throw new Error("x"); }, undefined, "deep:abc");
  await tick();
  assert.notEqual(jobs.start("paul", async () => 1, undefined, "deep:abc"), a);
});

test("a job ended for running too long is reported to onError, and so is its late failure", async () => {
  let now = 0;
  const seen: string[] = [];
  const d = deferred<string>();
  const jobs = new JobStore({ maxRunMs: 1_000, now: () => now });
  const id = jobs.start("paul", () => d.promise, (e: any) => seen.push(e.message));
  now += 2_000;
  jobs.get(id, "paul");
  assert.equal(seen.length, 1);
  assert.match(seen[0], /still running after/);
  d.reject(new Error("socket hang up"));
  await tick();
  assert.equal(seen.length, 2);
  assert.match(seen[1], /after it was ended.*socket hang up/);
  assert.equal(jobs.get(id, "paul")?.status, "error");
});
