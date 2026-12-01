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
  const jobs = new JobStore({ ttlMs: 1_000, now: () => now });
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
