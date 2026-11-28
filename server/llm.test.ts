import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { callFable, client, viaLiteLLM, _setClient, textOf, FABLE_MODEL, FALLBACK_MODEL } from "./llm.ts";

afterEach(() => { _setClient(null); });

test("textOf joins only text blocks and trims", () => {
  const out = textOf([
    { type: "text", text: "  A" },
    { type: "thinking", thinking: "hidden" },
    { type: "text", text: "B  " },
  ]);
  assert.equal(out, "AB");
});

test("callFable sends a Fable request with refusal fallback, no thinking config", async () => {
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
  assert.deepEqual(captured.fallbacks, [{ model: FALLBACK_MODEL }]);
  assert.deepEqual(captured.betas, ["server-side-fallback-2026-06-01"]);
  assert.equal(captured.system, "sys");
  assert.equal(captured.messages[0].role, "user");
  assert.equal(captured.messages[0].content, "usr");
  assert.equal(captured.thinking, undefined); // Fable thinking is always on; never configured
});

test("callFable throws when the fallback chain is fully refused", async () => {
  _setClient({ beta: { messages: { create: async () => ({ stop_reason: "refusal", content: [] }) } } });
  await assert.rejects(() => callFable("s", "u"), /declined/);
});

test("callFable throws when ANTHROPIC_API_KEY is unset", async () => {
  _setClient(null);
  const saved = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    await assert.rejects(() => callFable("s", "u"), /ANTHROPIC_API_KEY must be set/);
  } finally {
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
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
