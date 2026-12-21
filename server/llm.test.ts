import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  callFable, callFableWithMeta, client, viaLiteLLM, _setClient, _setFetch, textOf, refusalReason,
  FABLE_MODEL, FALLBACK_MODEL, isCreditExhaustionError, QWEN_FALLBACK_MODEL_DEFAULT, stripThinking,
} from "./llm.ts";

afterEach(() => { _setClient(null); _setFetch(fetch); });

test("textOf joins only text blocks and trims", () => {
  const out = textOf([
    { type: "text", text: "  A" },
    { type: "thinking", thinking: "hidden" },
    { type: "text", text: "B  " },
  ]);
  assert.equal(out, "AB");
});

test("callFable sends a plain Fable request: no server-side fallback, no thinking config", async () => {
  let captured: any = null;
  _setClient({
    beta: { messages: { create: async (params: any) => {
      captured = params;
      return { stop_reason: "end_turn", content: [{ type: "text", text: "ORACLE REPLY" }] };
    } } },
  });

  const out = await callFable("sys", "usr");
  assert.equal(out, "ORACLE REPLY");
  assert.equal(captured.model, FABLE_MODEL);
  // Anthropic rejects a named fallback outside the requested model's permitted targets before
  // generating anything, and Opus 5.5 is not one of Fable 5's. Naming it would 400 every request.
  assert.equal(captured.fallbacks, undefined);
  assert.equal(captured.betas, undefined);
  assert.equal(captured.system, "sys");
  assert.equal(captured.messages[0].role, "user");
  assert.equal(captured.messages[0].content, "usr");
  assert.equal(captured.thinking, undefined); // Fable thinking is always on; never configured
});

const CYBER = "This request triggered restrictions on violative cyber content.";
const refused = (explanation?: string) => ({
  stop_reason: "refusal", content: [],
  ...(explanation ? { stop_details: { type: "refusal", category: null, explanation } } : {}),
});
/** A stub client that replies in order and records every request. */
function scripted(replies: any[]) {
  const calls: any[] = [];
  _setClient({ beta: { messages: { create: async (params: any) => { calls.push(params); return replies.shift(); } } } });
  return calls;
}

test("the fallback model is Opus 5.5", () => {
  assert.equal(FALLBACK_MODEL, "claude-opus-5-5");
});

test("a Fable refusal is retried on the fallback model as a request of its own", async () => {
  // No server-side fallback is requested, so a Fable refusal always comes back as-is.
  const calls = scripted([refused(CYBER), { stop_reason: "end_turn", content: [{ type: "text", text: "FROM OPUS" }] }]);
  assert.equal(await callFable("sys", "usr"), "FROM OPUS");
  assert.equal(calls.length, 2);
  assert.equal(calls[1].model, FALLBACK_MODEL);
  assert.equal(calls[1].fallbacks, undefined);
  assert.equal(calls[1].betas, undefined);
  assert.equal(calls[1].system, "sys");
  assert.deepEqual(calls[1].messages, [{ role: "user", content: "usr" }]);
  assert.equal(calls[1].thinking, undefined);
});

test("callFable throws with the stated reason when the fallback model refuses too", async () => {
  const calls = scripted([refused("first reason"), refused(CYBER)]);
  await assert.rejects(() => callFable("s", "u"), (err: Error) => {
    assert.match(err.message, /declined/);
    assert.ok(err.message.includes(CYBER), err.message);
    return true;
  });
  assert.equal(calls.length, 2);
});

test("a fallback request that fails outright still reports why Fable declined", async () => {
  // e.g. the gateway has no route for the fallback model: the refusal reason must not be lost.
  let n = 0;
  _setClient({ beta: { messages: { create: async () => {
    if (n++ === 0) return refused(CYBER);
    throw new Error("404 model claude-opus-5-5 not found");
  } } } });
  await assert.rejects(() => callFable("s", "u"), (err: Error) => {
    assert.ok(err.message.includes(CYBER), err.message);
    assert.ok(err.message.includes(FALLBACK_MODEL), err.message);
    assert.ok(err.message.includes("404 model claude-opus-5-5 not found"), err.message);
    return true;
  });
});

test("a reply with no text is an error naming the stop reason, not an empty interpretation", async () => {
  scripted([{ stop_reason: "max_tokens", content: [{ type: "thinking", thinking: "..." }] }]);
  await assert.rejects(() => callFable("s", "u"), /no text.*max_tokens/);
});

test("a fallback reply with no text is an error too", async () => {
  scripted([refused(CYBER), { stop_reason: "max_tokens", content: [] }]);
  await assert.rejects(() => callFable("s", "u"), /claude-opus-5-5.*no text.*max_tokens/);
});

test(".env.example names the LiteLLM routes the code asks for", () => {
  const example = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".env.example"), "utf8");
  assert.ok(example.includes(FABLE_MODEL), "primary route missing from the template");
  assert.ok(example.includes(FALLBACK_MODEL), "fallback route missing from the template");
});

test("a refusal with no stated reason says so instead of leaving the reason blank", async () => {
  scripted([refused(), refused()]);
  await assert.rejects(() => callFable("s", "u"), /declined.*no reason was given/);
});

test("refusalReason reads the explanation, then the category, then nothing", () => {
  assert.equal(refusalReason(refused(CYBER)), CYBER);
  assert.equal(refusalReason({ stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: null } }), "category: cyber");
  assert.equal(refusalReason(refused()), "");
  assert.equal(refusalReason(null), "");
});

test("callFable throws when ANTHROPIC_API_KEY is unset and Qwen fallback is disabled", async () => {
  _setClient(null);
  const saved = process.env.ANTHROPIC_API_KEY;
  const savedEnable = process.env.ENABLE_QWEN_FALLBACK;
  delete process.env.ANTHROPIC_API_KEY;
  process.env.ENABLE_QWEN_FALLBACK = "false";
  try {
    await assert.rejects(() => callFable("s", "u"), /ANTHROPIC_API_KEY must be set/);
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    if (savedEnable !== undefined) process.env.ENABLE_QWEN_FALLBACK = savedEnable;
    else delete process.env.ENABLE_QWEN_FALLBACK;
  }
});

test("isCreditExhaustionError matches HTTP 402 and credit/quota messages", () => {
  assert.equal(isCreditExhaustionError({ status: 402, message: "Payment Required" }), true);
  assert.equal(isCreditExhaustionError(new Error("Your credit balance is too low to access the Anthropic API.")), true);
  assert.equal(isCreditExhaustionError(new Error("insufficient_credits")), true);
  assert.equal(isCreditExhaustionError(new Error("syntax error")), false);
});

test("stripThinking removes closed, leading-close, and unclosed think blocks", () => {
  assert.equal(stripThinking("<think>hmm</think>\n\nFINAL READING"), "FINAL READING");
  assert.equal(stripThinking("hidden reasoning</think>\nANSWER"), "ANSWER");
  assert.equal(stripThinking("ANSWER<think>truncated..."), "ANSWER");
  assert.equal(stripThinking("PLAIN TEXT"), "PLAIN TEXT");
});

test("callFableWithMeta falls back to Qwen MoE on credit exhaustion", async () => {
  const savedBase = process.env.LITELLM_BASE;
  const savedKey = process.env.LITELLM_API_KEY;
  const savedEnable = process.env.ENABLE_QWEN_FALLBACK;
  process.env.LITELLM_BASE = "http://litellm.test:4000/v1";
  process.env.LITELLM_API_KEY = "test-litellm-key";
  delete process.env.ENABLE_QWEN_FALLBACK;

  _setClient({
    beta: { messages: { create: async () => {
      const err: any = new Error("Your credit balance is too low");
      err.status = 402;
      throw err;
    } } },
  });

  let capturedUrl = "";
  let capturedAuth = "";
  let capturedBody: any = null;
  _setFetch((async (url: any, init: any) => {
    capturedUrl = String(url);
    capturedAuth = init?.headers?.Authorization || "";
    capturedBody = JSON.parse(init?.body || "{}");
    return new Response(JSON.stringify({
      choices: [{ message: { content: "QWEN ORACLE REPLY" } }],
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch);

  try {
    const out = await callFableWithMeta("sys prompt", "usr prompt");
    assert.equal(out.text, "QWEN ORACLE REPLY");
    assert.equal(out.model, QWEN_FALLBACK_MODEL_DEFAULT);
    assert.equal(out.fallbackUsed, true);
    assert.equal(capturedUrl, "http://litellm.test:4000/v1/chat/completions");
    assert.equal(capturedAuth, "Bearer test-litellm-key");
    assert.equal(capturedBody.model, QWEN_FALLBACK_MODEL_DEFAULT);
    assert.equal(capturedBody.messages[0].role, "system");
    assert.equal(capturedBody.messages[1].content, "usr prompt");
  } finally {
    if (savedBase !== undefined) process.env.LITELLM_BASE = savedBase; else delete process.env.LITELLM_BASE;
    if (savedKey !== undefined) process.env.LITELLM_API_KEY = savedKey; else delete process.env.LITELLM_API_KEY;
    if (savedEnable !== undefined) process.env.ENABLE_QWEN_FALLBACK = savedEnable; else delete process.env.ENABLE_QWEN_FALLBACK;
  }
});

const LLM_ENV = ["CLAUDE_VIA_LITELLM", "LITELLM_BASE", "LITELLM_API_KEY", "ANTHROPIC_API_KEY"];
function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved = Object.fromEntries(LLM_ENV.map((k) => [k, process.env[k]]));
  for (const k of LLM_ENV) delete process.env[k];
  for (const [k, v] of Object.entries(vars)) if (v !== undefined) process.env[k] = v;
  try { fn(); } finally {
    for (const k of LLM_ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]!; }
  }
}

test("CLAUDE_VIA_LITELLM=1 builds the client against LiteLLM with its key, /v1 dropped", () => {
  _setClient(null);
  withEnv({ CLAUDE_VIA_LITELLM: "1", LITELLM_BASE: "http://litellm.test:4000/v1", LITELLM_API_KEY: "sk-litellm-test" }, () => {
    assert.equal(viaLiteLLM(), true);
    const c: any = client();
    assert.equal(c.baseURL, "http://litellm.test:4000");
    assert.equal(c.apiKey, "sk-litellm-test");
  });
});

test("CLAUDE_VIA_LITELLM=1 without LiteLLM settings fails with a reason, not a key error", () => {
  _setClient(null);
  withEnv({ CLAUDE_VIA_LITELLM: "1", ANTHROPIC_API_KEY: "sk-ant-unused" }, () => {
    assert.throws(() => client(), /needs LITELLM_BASE and LITELLM_API_KEY/);
  });
});

test("without the flag the client is Anthropic's own, whatever LiteLLM settings exist", () => {
  _setClient(null);
  withEnv({ LITELLM_BASE: "http://litellm.test:4000/v1", LITELLM_API_KEY: "sk-litellm-test", ANTHROPIC_API_KEY: "sk-ant-test" }, () => {
    assert.equal(viaLiteLLM(), false);
    const c: any = client();
    assert.equal(c.apiKey, "sk-ant-test");
    assert.match(c.baseURL, /api\.anthropic\.com/);
  });
});
