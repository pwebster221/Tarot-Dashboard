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

test("polls that keep failing give up with a reason", async () => {
  const { fetchFn } = fakeFetch([reply(202, { jobId: "j1" }), ...Array.from({ length: 10 }, () => new Error("network down"))]);
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, sleep: noSleep }), /lost contact/i);
});

test("an expired session during polling is reported as such", async () => {
  const { fetchFn } = fakeFetch([reply(202, { jobId: "j1" }), reply(401, { error: "unauthenticated" })]);
  await assert.rejects(runAiJob("/p", {}, "fail", { fetchFn, sleep: noSleep }), /sign in/i);
});

test("a job that never finishes stops being polled at the deadline", async () => {
  let now = 0;
  const fetchFn = async (url: string) => url.includes("/jobs/") ? reply(200, { status: "running" }) : reply(202, { jobId: "j1" });
  await assert.rejects(
    runAiJob("/p", {}, "fail", { fetchFn, sleep: async (ms) => { now += ms; }, now: () => now, deadlineMs: 10_000 }),
    /taking too long/i,
  );
});
