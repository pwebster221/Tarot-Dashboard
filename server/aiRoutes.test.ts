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
  await post(req({ async: true, card: "A" }), fakeRes());
  const res = fakeRes();
  await post(req({ async: true, card: "B" }), res);      // a different request: a second job
  assert.equal(res.statusCode, 429);
  assert.match(res.body.error, /already running/);
});

test("a missing body is treated as empty, not a crash", async () => {
  const res = fakeRes();
  await aiPostHandler(new JobStore(), "Deep", async (b) => ({ keys: Object.keys(b).length }), quiet)(req(undefined), res);
  assert.deepEqual(res.body, { keys: 0 });
});

// The whole wire contract over real HTTP: the browser helper against the server handlers.
test("over HTTP: the client helper starts a job, polls, and collects the result or the error", async () => {
  const { default: express } = await import("express");
  const { runAiJob } = await import("../src/lib/aiJob.ts");
  const app = express();
  app.use(express.json());
  app.use((req: any, _res: any, next: any) => { req.user = { sub: "paul" }; next(); });
  const jobs = new JobStore();
  const slow = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  app.post("/api/ai/deep-interpretation", aiPostHandler(jobs, "Deep", async (b) => {
    await slow(60);
    if (b.fail) throw new Error("Claude declined: cyber");
    return { result: `read ${b.card}`, summary: "S", sawAsync: b.async };
  }, quiet));
  app.get("/api/ai/jobs/:id", aiJobHandler(jobs));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const deps = { fetchFn: (url: string, init?: any) => fetch(base + url, init) as any, sleep: () => slow(15) };
  try {
    const ok = await runAiJob("/api/ai/deep-interpretation", { card: "Ten of Swords" }, "fail", deps);
    assert.deepEqual(ok, { result: "read Ten of Swords", summary: "S", sawAsync: true });
    await assert.rejects(runAiJob("/api/ai/deep-interpretation", { fail: true }, "fail", deps), /Claude declined: cyber/);
    const plain = await fetch(base + "/api/ai/deep-interpretation", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ card: "X" }) });
    assert.equal(plain.status, 200);
    assert.equal((await plain.json()).result, "read X");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// --- review findings, PR #9 ---
test("a fault while starting a job is a logged 500, not a 429", async () => {
  const logged: any[] = [];
  const res = fakeRes();
  const noUser: any = { body: { async: true }, params: {} };   // requireAuth missing
  await aiPostHandler(new JobStore(), "Deep", async () => ({}), (...a) => logged.push(a))(noUser, res);
  assert.equal(res.statusCode, 500);
  assert.equal(logged.length, 1);
});

// --- second review pass, PR #9 ---
test("two async starts with the same body share one job; a different body gets its own", async () => {
  const jobs = new JobStore();
  let runs = 0;
  const post = aiPostHandler(jobs, "Deep", () => { runs++; return new Promise(() => {}); }, quiet);
  const a = fakeRes(), b = fakeRes(), c = fakeRes();
  await post(req({ async: true, card: { name: "Ten of Swords" }, extraReasoning: true }), a);
  await post(req({ extraReasoning: true, card: { name: "Ten of Swords" }, async: true }), b);   // a reload: same request
  await post(req({ async: true, card: { name: "Ten of Wands" }, extraReasoning: true }), c);
  await tick();
  assert.equal(a.body.jobId, b.body.jobId);
  assert.notEqual(a.body.jobId, c.body.jobId);
  assert.equal(runs, 2);
});

test("the same body on two endpoints is two jobs", async () => {
  const jobs = new JobStore();
  const a = fakeRes(), b = fakeRes();
  await aiPostHandler(jobs, "Oracle", () => new Promise(() => {}), quiet)(req({ async: true, x: 1 }), a);
  await aiPostHandler(jobs, "Trend", () => new Promise(() => {}), quiet)(req({ async: true, x: 1 }), b);
  assert.notEqual(a.body.jobId, b.body.jobId);
});
