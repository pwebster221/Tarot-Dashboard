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
export const MAX_TOKENS = 8192;
// Interpretations are creative synthesis, not hard multi-step reasoning; medium
// effort is the quality/latency sweet spot for the interpretation UX.
export const EFFORT = "medium";

let _client: Anthropic | null = null;

/** Test hook: inject a stub client (bypasses ANTHROPIC_API_KEY + real network). */
export function _setClient(c: any): void {
  _client = c;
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
export async function callFable(system: string, user: string): Promise<string> {
  const request = {
    max_tokens: MAX_TOKENS,
    output_config: { effort: EFFORT },
    system,
    messages: [{ role: "user", content: user }],
  };
  const resp: any = await client().beta.messages.create({ ...request, model: FABLE_MODEL } as any);
  if (resp.stop_reason !== "refusal") return textOrThrow(resp, FABLE_MODEL);

  console.warn(`[llm] ${FABLE_MODEL} declined (${refusalReason(resp) || "no reason given"}); retrying on ${FALLBACK_MODEL}`);
  let second: any;
  try {
    second = await client().beta.messages.create({ ...request, model: FALLBACK_MODEL } as any);
  } catch (err: any) {
    // The fallback could not be asked at all (no such route, rate limit, timeout). Keep why
    // Fable declined beside it, or the caller sees only a gateway error.
    throw new Error(
      `Claude declined this request on ${FABLE_MODEL} (${refusalReason(resp) || "no reason was given"}), `
      + `and the retry on ${FALLBACK_MODEL} failed: ${err?.message || err}`,
    );
  }
  if (second.stop_reason !== "refusal") return textOrThrow(second, FALLBACK_MODEL);

  const reason = refusalReason(second) || refusalReason(resp) || "no reason was given";
  throw new Error(`Claude declined this request on ${FABLE_MODEL} and on ${FALLBACK_MODEL}: ${reason}`);
}
