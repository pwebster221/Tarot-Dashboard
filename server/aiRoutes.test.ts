import { test } from "node:test";
import assert from "node:assert/strict";
import { JobStore } from "./jobs.ts";
import { aiPostHandler, aiJobHandler } from "./aiRoutes.ts";

const tick = () => new Promise((r) => setImmediate(r));
function fakeRes() {
  const res: any = { statusCode: 200, body: undefined, headers: {} as Record<string, string> };
  res.status = (c: number) => { res.statusCode = c; return res; };
  res.set = (k: string, v: string) => { res.headers[k] = v; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}
const req = (body: any, sub = "paul", params: any = {}) => ({ body, params, user: { sub } });
const quiet = () => {};

test("a plain POST answers in place with the work's result", async () => {
  const res = fakeRes();
  await aiPostHandler(new JobStore(), "Deep", async (b) => ({ result: `for ${b.card}` }), quiet)(req({ card: "X" }), res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { result: "for X" });
});

test("a plain POST that fails is a 500 with the message, and is logged under its label", async () => {
  const logged: any[] = [];
  const res = fakeRes();
  await aiPostHandler(new JobStore(), "Deep", async () => { throw new Error("declined: cyber"); }, (...a) => logged.push(a))(req({}), res);
  assert.equal(res.statusCode, 500);
  assert.deepEqual(res.body, { error: "declined: cyber" });
  assert.match(String(logged[0][0]), /Deep/);
});

test("async:true answers 202 with a job id at once, and the job is collected by its owner", async () => {
  const jobs = new JobStore();
  let release!: (v: object) => void;
  const post = aiPostHandler(jobs, "Deep", () => new Promise<object>((r) => { release = r; }), quiet);
  const res = fakeRes();
  await post(req({ async: true }), res);
  assert.equal(res.statusCode, 202);
  const { jobId } = res.body;
  assert.match(jobId, /^[0-9a-f-]{36}$/);

  const get = aiJobHandler(jobs);
  const running = fakeRes();
  get(req(undefined, "paul", { id: jobId }), running);
  assert.deepEqual(running.body, { status: "running" });
  assert.equal(running.headers["Cache-Control"], "no-store");

  release({ result: "READING" });
  await tick();
  const done = fakeRes();
  get(req(undefined, "paul", { id: jobId }), done);
  assert.deepEqual(done.body, { status: "done", result: { result: "READING" } });
});

test("a job's failure is its error, and is logged under its label", async () => {
  const jobs = new JobStore();
  const logged: any[] = [];
  const res = fakeRes();
  await aiPostHandler(jobs, "Oracle", async () => { throw new Error("no text"); }, (...a) => logged.push(a))(req({ async: true }), res);
  await tick();
  const out = fakeRes();
  aiJobHandler(jobs)(req(undefined, "paul", { id: res.body.jobId }), out);
  assert.deepEqual(out.body, { status: "error", error: "no text" });
  assert.match(String(logged[0][0]), /Oracle/);
});

test("another session asking for the job gets a 404, as does an unknown id", async () => {
  const jobs = new JobStore();
  const res = fakeRes();
  await aiPostHandler(jobs, "Deep", () => new Promise(() => {}), quiet)(req({ async: true }), res);
  const other = fakeRes();
  aiJobHandler(jobs)(req(undefined, "someone-else", { id: res.body.jobId }), other);
  assert.equal(other.statusCode, 404);
  const unknown = fakeRes();
  aiJobHandler(jobs)(req(undefined, "paul", { id: "nope" }), unknown);
  assert.equal(unknown.statusCode, 404);
});

test("past the running cap the start is refused with 429 and a reason", async () => {
  const jobs = new JobStore({ maxRunning: 1 });
  const post = aiPostHandler(jobs, "Deep", () => new Promise(() => {}), quiet);
  await post(req({ async: true }), fakeRes());
  const res = fakeRes();
  await post(req({ async: true }), res);
  assert.equal(res.statusCode, 429);
  assert.match(res.body.error, /already running/);
});

test("a missing body is treated as empty, not a crash", async () => {
  const res = fakeRes();
  await aiPostHandler(new JobStore(), "Deep", async (b) => ({ keys: Object.keys(b).length }), quiet)(req(undefined), res);
  assert.deepEqual(res.body, { keys: 0 });
});
