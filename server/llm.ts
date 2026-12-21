// server/llm.ts — single-shot completions against Claude Fable 5 via the
// Anthropic SDK. Interpretations previously ran on the local LiteLLM model
// `alder-1-0`; they now run on Claude Fable 5, and a refusal is retried on
// Opus 5.5. This module also owns the shared Anthropic client that the
// reasoning loop (server/agent.ts) reuses.
//
// Two doors to Claude (2026-11-28): Anthropic directly (ANTHROPIC_API_KEY), or, with
// CLAUDE_VIA_LITELLM=1, LiteLLM's Anthropic-compatible /v1/messages on LITELLM_BASE with
// LITELLM_API_KEY, where routes named exactly like the model ids below resolve to OpenRouter.
// Chosen so Arcanum's Claude spend lands on OpenRouter credits while the Anthropic key rests;
// the request shape and model names do not change between the two doors.
import Anthropic from "@anthropic-ai/sdk";

export const FABLE_MODEL = "claude-fable-5";
export const FALLBACK_MODEL = "claude-opus-5-5";
export const QWEN_FALLBACK_MODEL_DEFAULT = "qwen3-30b-a3b";
export const LITELLM_BASE_DEFAULT = "http://10.20.0.153:4000/v1";
export const MAX_TOKENS = 8192;
// Interpretations are creative synthesis, not hard multi-step reasoning; medium
// effort is the quality/latency sweet spot for the interpretation UX.
export const EFFORT = "medium";

let _client: Anthropic | null = null;
let _fetchFn: typeof fetch = fetch;

/** Test hook: inject a stub client (bypasses ANTHROPIC_API_KEY + real network). */
export function _setClient(c: any): void {
  _client = c;
}

/** Test hook: inject a stub fetch for Qwen MoE fallback calls. */
export function _setFetch(fn: typeof fetch): void {
  _fetchFn = fn;
}

export interface CompletionResult {
  text: string;
  model: string;
  fallbackUsed: boolean;
}

/** Detect Anthropic / OpenRouter credit, billing, or quota exhaustion errors. */
export function isCreditExhaustionError(err: unknown): boolean {
  if (!err) return false;
  const anyErr = err as { status?: number; error?: { type?: string; message?: string }; message?: string };
  if (anyErr.status === 402) return true;
  const haystack = [
    anyErr.message || "",
    anyErr.error?.type || "",
    anyErr.error?.message || "",
  ].join(" ").toLowerCase();
  return /credit balance is too low|insufficient[_ ]credits|insufficient[_ ]quota|out of credits|quota exceeded|payment required|billing.*limit|credits.*exhausted/.test(haystack);
}

/** Whether the local Qwen MoE fallback interpreter is configured & enabled. */
export function qwenFallbackEnabled(): boolean {
  if (process.env.ENABLE_QWEN_FALLBACK === "false") return false;
  return Boolean(
    process.env.ENABLE_QWEN_FALLBACK === "true" ||
    process.env.QWEN_FALLBACK_BASE ||
    process.env.LITELLM_BASE ||
    process.env.LITELLM_API_BASE ||
    process.env.QWEN_FALLBACK_API_KEY ||
    process.env.LITELLM_API_KEY,
  );
}

function qwenEndpoint(): { url: string; model: string; apiKey: string } {
  const rawBase =
    process.env.QWEN_FALLBACK_BASE ||
    process.env.LITELLM_BASE ||
    process.env.LITELLM_API_BASE ||
    LITELLM_BASE_DEFAULT;
  const base = rawBase.replace(/\/+$/, "");
  const url = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const model = process.env.QWEN_FALLBACK_MODEL || QWEN_FALLBACK_MODEL_DEFAULT;
  const apiKey = process.env.QWEN_FALLBACK_API_KEY || process.env.LITELLM_API_KEY || "";
  return { url, model, apiKey };
}

/**
 * Strip Qwen3 `<think>...</think>` reasoning blocks (including an unmatched
 * leading `...</think>` or truncated trailing `<think>...`) so internal
 * reasoning never leaks into a reading.
 */
export function stripThinking(raw: string): string {
  if (!raw) return "";
  let s = raw.replace(/<think>[\s\S]*?<\/think>/gi, "");
  // If a response started inside thinking without an opening tag, drop everything up to </think>.
  const closeIdx = s.toLowerCase().lastIndexOf("</think>");
  if (closeIdx !== -1) s = s.slice(closeIdx + "</think>".length);
  // If a response was truncated inside an unclosed <think>, drop from <think> onward.
  const openIdx = s.toLowerCase().indexOf("<think>");
  if (openIdx !== -1) s = s.slice(0, openIdx);
  return s.trim();
}

/**
 * Fallback single-shot completion against the local Qwen MoE model
 * (`qwen3-30b-a3b` via LiteLLM OpenAI-compatible gateway).
 */
export async function callQwenFallback(system: string, user: string): Promise<CompletionResult> {
  const { url, model, apiKey } = qwenEndpoint();
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  const resp = await _fetchFn(url, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      messages: [
        ...(system ? [{ role: "system", content: system }] : []),
        { role: "user", content: user },
      ],
    }),
  });
  if (!resp.ok) {
    const body = await resp.text().catch(() => "");
    throw new Error(`Qwen fallback failed (${resp.status}): ${body.slice(0, 300)}`);
  }
  const data: any = await resp.json();
  const rawContent = String(data?.choices?.[0]?.message?.content ?? "");
  const text = stripThinking(rawContent);
  if (!text) {
    throw new Error(`${model} returned no text (Qwen fallback)`);
  }
  return { text, model, fallbackUsed: true };
}

/** True when Claude is reached through LiteLLM instead of api.anthropic.com. */
export function viaLiteLLM(): boolean {
  return process.env.CLAUDE_VIA_LITELLM === "1";
}

/**
 * Lazily-constructed shared Anthropic client. Reads ANTHROPIC_API_KEY from env, or,
 * when CLAUDE_VIA_LITELLM=1, LITELLM_BASE (a trailing /v1 is dropped: the SDK adds its
 * own) and LITELLM_API_KEY.
 */
export function client(): Anthropic {
  if (!_client) {
    if (viaLiteLLM()) {
      const baseURL = (process.env.LITELLM_BASE || "").replace(/\/v1\/?$/, "");
      const apiKey = process.env.LITELLM_API_KEY;
      if (!baseURL || !apiKey) {
        throw new Error("CLAUDE_VIA_LITELLM=1 needs LITELLM_BASE and LITELLM_API_KEY");
      }
      _client = new Anthropic({ apiKey, baseURL });
    } else {
      if (!process.env.ANTHROPIC_API_KEY) {
        throw new Error("ANTHROPIC_API_KEY must be set");
      }
      _client = new Anthropic();
    }
  }
  return _client;
}

/** Concatenate the text blocks of an Anthropic message `content` array. */
export function textOf(content: any[]): string {
  return (content || [])
    .filter((b) => b?.type === "text")
    .map((b) => b.text)
    .join("")
    .trim();
}

/**
 * Why a refused reply was refused, as the API stated it: the explanation, else the category,
 * else "". Callers put it in the error so the dashboard shows the reason, not just the fact.
 */
export function refusalReason(resp: any): string {
  const d = resp?.stop_details;
  if (typeof d?.explanation === "string" && d.explanation.trim()) return d.explanation.trim();
  if (typeof d?.category === "string" && d.category.trim()) return `category: ${d.category.trim()}`;
  return "";
}

/** The reply's text, or an error when it has none: a blank must not pass for a reading. */
function textOrThrow(resp: any, model: string): string {
  const text = textOf(resp?.content);
  if (!text) throw new Error(`${model} returned no text (stop_reason: ${resp?.stop_reason ?? "unknown"})`);
  return text;
}

/**
 * One single-shot Claude Fable 5 completion. A refusal is retried once on FALLBACK_MODEL as
 * a request of its own; if that is refused too, this throws with the stated reason so callers
 * can degrade gracefully. The retry is the only fallback, on both doors. Anthropic's
 * server-side `fallbacks` is not used: behind a gateway (CLAUDE_VIA_LITELLM=1) the field never
 * reaches Anthropic, and sent directly it is checked against the requested model's permitted
 * targets before anything is generated. Opus 5.5 is not a permitted target of Fable 5, so
 * naming it there would fail every request with a 400 (2026-12-01). Fable's thinking is always
 * on and never configured here (an explicit `thinking` config is rejected); depth is tuned
 * with `output_config.effort`.
 */
/**
 * One single-shot Claude Fable 5 completion returning text plus model/fallback metadata.
 * A refusal is retried once on FALLBACK_MODEL as a request of its own. When Anthropic or
 * OpenRouter credits are exhausted (HTTP 402 / credit-balance error) — or when no Claude
 * key is set while Qwen fallback is configured — falls back to local Qwen MoE (`qwen3-30b-a3b`).
 */
export async function callFableWithMeta(system: string, user: string): Promise<CompletionResult> {
  if (!_client && !viaLiteLLM() && !process.env.ANTHROPIC_API_KEY) {
    if (qwenFallbackEnabled()) {
      console.warn("[llm] ANTHROPIC_API_KEY unset; using Qwen MoE fallback interpreter.");
      return callQwenFallback(system, user);
    }
    throw new Error("ANTHROPIC_API_KEY must be set");
  }

  const request = {
    max_tokens: MAX_TOKENS,
    output_config: { effort: EFFORT },
    system,
    messages: [{ role: "user", content: user }],
  };
  let resp: any;
  try {
    resp = await client().beta.messages.create({ ...request, model: FABLE_MODEL } as any);
  } catch (err) {
    if (isCreditExhaustionError(err) && qwenFallbackEnabled()) {
      console.warn("[llm] Claude/OpenRouter credits exhausted; falling back to Qwen MoE:", (err as any)?.message || err);
      return callQwenFallback(system, user);
    }
    throw err;
  }
  if (resp.stop_reason !== "refusal") {
    return { text: textOrThrow(resp, FABLE_MODEL), model: resp.model || FABLE_MODEL, fallbackUsed: false };
  }

  console.warn(`[llm] ${FABLE_MODEL} declined (${refusalReason(resp) || "no reason given"}); retrying on ${FALLBACK_MODEL}`);
  let second: any;
  try {
    second = await client().beta.messages.create({ ...request, model: FALLBACK_MODEL } as any);
  } catch (err: any) {
    if (isCreditExhaustionError(err) && qwenFallbackEnabled()) {
      console.warn("[llm] Credits exhausted on refusal retry; falling back to Qwen MoE:", err?.message || err);
      return callQwenFallback(system, user);
    }
    // The fallback could not be asked at all (no such route, rate limit, timeout). Keep why
    // Fable declined beside it, or the caller sees only a gateway error.
    throw new Error(
      `Claude declined this request on ${FABLE_MODEL} (${refusalReason(resp) || "no reason was given"}), `
      + `and the retry on ${FALLBACK_MODEL} failed: ${err?.message || err}`,
    );
  }
  if (second.stop_reason !== "refusal") {
    return { text: textOrThrow(second, FALLBACK_MODEL), model: second.model || FALLBACK_MODEL, fallbackUsed: true };
  }

  const reason = refusalReason(second) || refusalReason(resp) || "no reason was given";
  throw new Error(`Claude declined this request on ${FABLE_MODEL} and on ${FALLBACK_MODEL}: ${reason}`);
}

export async function callFable(system: string, user: string): Promise<string> {
  return (await callFableWithMeta(system, user)).text;
}
