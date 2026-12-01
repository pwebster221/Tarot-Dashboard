// The browser's start-then-poll helper lives in src/lib, but it is plain logic with injected
// fetch and sleep, so it is tested here with the server suite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runAiJob, POLL_MS } from "../src/lib/aiJob.ts";

const reply = (status: number, body: any) => ({
  ok: status >= 200 && status < 300, status,
  json: async () => { if (body === undefined) throw new Error("not json"); return body; },
});
function fakeFetch(replies: any[]) {
  const calls: { url: string; init?: any }[] = [];
  const fetchFn = async (url: string, init?: any) => {
    calls.push({ url, init });
    const r = replies.shift();
    if (r instanceof Error) throw r;
    return r;
  };
  return { fetchFn, calls };
}
const noSleep = async () => {};

test("starts the job with async:true, then polls until it is done", async () => {
  const { fetchFn, calls } = fakeFetch([
    reply(202, { jobId: "j1" }),
    reply(200, { status: "running" }),
    reply(200, { status: "done", result: { result: "READING", summary: "S" } }),
  ]);
  const slept: number[] = [];
  const out = await runAiJob("/api/ai/deep-interpretation", { card: 1 }, "fail", { fetchFn, sleep: async (ms) => { slept.push(ms); } });
  assert.deepEqual(out, { result: "READING", summary: "S" });
  assert.equal(calls[0].url, "/api/ai/deep-interpretation");
  assert.equal(calls[0].init.method, "POST");
  assert.deepEqual(JSON.parse(calls[0].init.body), { card: 1, async: true });
  assert.equal(calls[1].url, "/api/ai/jobs/j1");
  assert.deepEqual(slept, [POLL_MS, POLL_MS]);
});

test("a job that ends in error throws the server's message", async () => {
  const { fetchFn } = fakeFetch([reply(202, { jobId: "j1" }), reply(200, { status: "error", error: "Claude declined: cyber" })]);
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, sleep: noSleep }), /Claude declined: cyber/);
});

test("a server that answers the start call directly is still understood", async () => {
  const { fetchFn, calls } = fakeFetch([reply(200, { result: "DIRECT" })]);
  assert.deepEqual(await runAiJob("/p", {}, "fail", { fetchFn, sleep: noSleep }), { result: "DIRECT" });
  assert.equal(calls.length, 1);
});

test("a refused start throws the server's error, or the fallback text when it is not JSON", async () => {
  const a = fakeFetch([reply(500, { error: "no model" })]);
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn: a.fetchFn, sleep: noSleep }), /no model/);
  const b = fakeFetch([reply(524, undefined)]);
  await assert.rejects(runAiJob("/p", {}, "Failed to generate", { fetchFn: b.fetchFn, sleep: noSleep }), /Failed to generate/);
});

test("a job the server no longer knows says the work was lost", async () => {
  const { fetchFn } = fakeFetch([reply(202, { jobId: "j1" }), reply(404, { error: "unknown job" })]);
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, sleep: noSleep }), /lost.*run it again/i);
});

test("a few failed polls are ridden out; the job is still collected", async () => {
  const { fetchFn } = fakeFetch([
    reply(202, { jobId: "j1" }),
    new Error("network down"), reply(502, undefined),
    reply(200, { status: "done", result: { result: "OK" } }),
  ]);
  assert.deepEqual(await runAiJob("/p", {}, "fail", { fetchFn, sleep: noSleep }), { result: "OK" });
});

test("polls that keep failing for the whole window give up with a reason", async () => {
  let t = 0;
  const fetchFn = async (url: string) => { if (url.includes("/jobs/")) throw new Error("network down"); return reply(202, { jobId: "j1" }); };
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, sleep: async (ms) => { t += ms; }, now: () => t }), /lost contact/i);
});

test("a session that stays expired during polling is reported as such", async () => {
  let t = 0;
  const fetchFn = async (url: string) => url.includes("/jobs/") ? reply(401, { error: "unauthenticated" }) : reply(202, { jobId: "j1" });
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, sleep: async (ms) => { t += ms; }, now: () => t }), /sign in/i);
});

test("a job that never finishes stops being polled at the deadline", async () => {
  let now = 0;
  const fetchFn = async (url: string) => url.includes("/jobs/") ? reply(200, { status: "running" }) : reply(202, { jobId: "j1" });
  await assert.rejects(
    runAiJob("/p", {}, "fail", { fetchFn, sleep: async (ms) => { now += ms; }, now: () => now, deadlineMs: 10_000 }),
    /taking too long/i,
  );
});

// --- review findings, PR #9 ---
import { _forgetPending, POLL_FAILURE_WINDOW_MS } from "../src/lib/aiJob.ts";
import { beforeEach } from "node:test";
beforeEach(() => _forgetPending());

/** A clock that advances only when the helper sleeps. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms: number) => { t += ms; } };
}

test("failed polls are ridden out by elapsed time: a 60 s outage does not lose the job", async () => {
  const c = clock();
  const outage = Math.ceil(60_000 / POLL_MS);
  const { fetchFn } = fakeFetch([
    reply(202, { jobId: "j1" }),
    ...Array.from({ length: outage }, () => new Error("tunnel restarting")),
    reply(200, { status: "done", result: { result: "OK" } }),
  ]);
  assert.ok(POLL_FAILURE_WINDOW_MS > 60_000);
  assert.deepEqual(await runAiJob("/p", {}, "fail", { fetchFn, ...c }), { result: "OK" });
});

test("after contact is lost, running the same request again resumes the job instead of starting another", async () => {
  const c = clock();
  const dead = Math.ceil(POLL_FAILURE_WINDOW_MS / POLL_MS) + 2;
  const a = fakeFetch([reply(202, { jobId: "j1" }), ...Array.from({ length: dead }, () => new Error("down"))]);
  await assert.rejects(runAiJob("/p", { card: 1 }, "fail", { fetchFn: a.fetchFn, ...c }), /lost contact/i);
  const b = fakeFetch([reply(200, { status: "done", result: { result: "FIRST RUN" } })]);
  assert.deepEqual(await runAiJob("/p", { card: 1 }, "fail", { fetchFn: b.fetchFn, ...c }), { result: "FIRST RUN" });
  assert.equal(b.calls.length, 1);
  assert.equal(b.calls[0].url, "/api/ai/jobs/j1");            // no second POST, no second model run
});

test("resuming a job the server has forgotten starts a fresh one", async () => {
  const c = clock();
  const dead = Math.ceil(POLL_FAILURE_WINDOW_MS / POLL_MS) + 2;
  const a = fakeFetch([reply(202, { jobId: "j1" }), ...Array.from({ length: dead }, () => new Error("down"))]);
  await assert.rejects(runAiJob("/p", { card: 1 }, "fail", { fetchFn: a.fetchFn, ...c }));
  const b = fakeFetch([reply(404, { error: "unknown job" }), reply(202, { jobId: "j2" }), reply(200, { status: "done", result: { result: "SECOND" } })]);
  assert.deepEqual(await runAiJob("/p", { card: 1 }, "fail", { fetchFn: b.fetchFn, ...c }), { result: "SECOND" });
  assert.equal(b.calls[1].init.method, "POST");
});

test("a collected job is not resumed: the same request later starts anew", async () => {
  const a = fakeFetch([reply(202, { jobId: "j1" }), reply(200, { status: "done", result: { result: "A" } })]);
  await runAiJob("/p", { card: 1 }, "fail", { fetchFn: a.fetchFn, sleep: noSleep });
  const b = fakeFetch([reply(202, { jobId: "j2" }), reply(200, { status: "done", result: { result: "B" } })]);
  assert.deepEqual(await runAiJob("/p", { card: 1 }, "fail", { fetchFn: b.fetchFn, sleep: noSleep }), { result: "B" });
});

test("a 200 that is not a job counts as a failed poll, not as still running", async () => {
  const c = clock();
  const fetchFn = async (url: string) => url.includes("/jobs/") ? reply(200, undefined) : reply(202, { jobId: "j1" });
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, ...c }), /lost contact/i);
  assert.ok(c.now() < 5 * 60_000, "gave up long before the 15 minute deadline");
});

test("one 401 during polling is retried; the job is still collected", async () => {
  const { fetchFn } = fakeFetch([
    reply(202, { jobId: "j1" }), reply(401, { error: "unauthenticated" }),
    reply(200, { status: "done", result: { result: "OK" } }),
  ]);
  assert.deepEqual(await runAiJob("/p", {}, "fail", { fetchFn, sleep: noSleep }), { result: "OK" });
});

test("a start call that fails to send, or succeeds without JSON, reports the fallback text", async () => {
  const a = fakeFetch([new TypeError("Failed to fetch")]);
  await assert.rejects(runAiJob("/p", {}, "Failed to generate", { fetchFn: a.fetchFn, sleep: noSleep }), /Failed to generate/);
  const b = fakeFetch([reply(200, undefined)]);
  await assert.rejects(runAiJob("/p", {}, "Failed to generate", { fetchFn: b.fetchFn, sleep: noSleep }), /Failed to generate/);
});

// --- Copilot, PR #9: a stalled request must not hold the wait open ---
const never = () => new Promise<any>(() => {});

test("a poll that stalls is timed out and counted as a failed poll", async () => {
  const c = clock();
  const seen: any[] = [];
  const fetchFn = (url: string, init?: any) => {
    if (!url.includes("/jobs/")) return Promise.resolve(reply(202, { jobId: "j1" }));
    seen.push(init?.signal);
    return never();
  };
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, ...c, requestTimeoutMs: 2 }), /lost contact/i);
  assert.ok(seen[0] instanceof AbortSignal && seen[0].aborted, "the stalled request was aborted");
});

test("a poll whose body never arrives is timed out too", async () => {
  const c = clock();
  const fetchFn = async (url: string) => url.includes("/jobs/")
    ? { ok: true, status: 200, json: never }
    : reply(202, { jobId: "j1" });
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, ...c, requestTimeoutMs: 2 }), /lost contact/i);
});

test("a start call that stalls fails with the fallback text instead of hanging", async () => {
  await assert.rejects(runAiJob("/p", {}, "Failed to generate", { fetchFn: never, sleep: noSleep, startTimeoutMs: 2 }), /Failed to generate/);
});

// --- second review pass, PR #9 ---
import { MIN_FAILED_POLLS } from "../src/lib/aiJob.ts";
import { insightError, isInsightError } from "../src/lib/insightError.ts";

test("past the deadline one last poll is still made, so a job that finished while the page slept is collected", async () => {
  let t = 0;
  const { fetchFn, calls } = fakeFetch([reply(202, { jobId: "j1" }), reply(200, { status: "done", result: { result: "READY" } })]);
  // The laptop slept: the first sleep returns 16 minutes later.
  const out = await runAiJob("/p", {}, "fail", { fetchFn, sleep: async () => { t += 16 * 60_000; }, now: () => t });
  assert.deepEqual(out, { result: "READY" });
  assert.equal(calls.length, 2);
});

test("a long gap between two failed polls is not a two-minute outage", async () => {
  let t = 0;
  const gaps = [POLL_MS, 10 * 60_000, POLL_MS];           // fail, sleep ten minutes, fail, then recover
  const { fetchFn } = fakeFetch([
    reply(202, { jobId: "j1" }), new Error("down"), new Error("wifi reconnecting"),
    reply(200, { status: "done", result: { result: "OK" } }),
  ]);
  assert.ok(MIN_FAILED_POLLS > 2);
  const out = await runAiJob("/p", {}, "fail", { fetchFn, sleep: async () => { t += gaps.shift() ?? POLL_MS; }, now: () => t, deadlineMs: 60 * 60_000 });
  assert.deepEqual(out, { result: "OK" });
});

test("the start call has its own, longer limit than a poll", async () => {
  // A server that answers in place takes as long as the model does; a poll's 30 s would cut it off.
  const slowStart = (_url: string) => new Promise<any>((r) => setTimeout(() => r(reply(200, { result: "IN PLACE" })), 40));
  const out = await runAiJob("/p", {}, "fail", { fetchFn: slowStart, sleep: noSleep, requestTimeoutMs: 5, startTimeoutMs: 500 });
  assert.deepEqual(out, { result: "IN PLACE" });
});

test("an insight error is recognisable, so a failed insight can be run again", () => {
  const text = insightError(new Error("Lost contact"));
  assert.equal(text, "Error generating insight: Lost contact");
  assert.equal(isInsightError(text), true);
  assert.equal(isInsightError("Paul, the week asks you to let a line of thought die."), false);
  assert.equal(isInsightError(undefined), false);
  assert.equal(isInsightError(""), false);
});
