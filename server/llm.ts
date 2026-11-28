// server/llm.ts — single-shot completions against Claude Fable 5 via the
// Anthropic SDK. Interpretations previously ran on the local LiteLLM model
// `alder-1-0`; they now run on Claude Fable 5 with a server-side refusal
// fallback to Opus 4.8. This module also owns the shared Anthropic client that
// the reasoning loop (server/agent.ts) reuses.
//
// Two doors to Claude (2026-11-28): Anthropic directly (ANTHROPIC_API_KEY), or, with
// CLAUDE_VIA_LITELLM=1, LiteLLM's Anthropic-compatible /v1/messages on LITELLM_BASE with
// LITELLM_API_KEY, where routes named exactly like the model ids below resolve to OpenRouter.
// Chosen so Arcanum's Claude spend lands on OpenRouter credits while the Anthropic key rests;
// the request shape and model names do not change between the two doors.
import Anthropic from "@anthropic-ai/sdk";

export const FABLE_MODEL = "claude-fable-5";
export const FALLBACK_MODEL = "claude-opus-4-8";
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
 * One single-shot Claude Fable 5 completion. Ships the server-side refusal
 * fallback (Fable → Opus 4.8) by default; a fully-refused chain throws so
 * callers can degrade gracefully. Fable's thinking is always on and never
 * configured here (an explicit `thinking` config is rejected); depth is tuned
 * with `output_config.effort`.
 */
export async function callFable(system: string, user: string): Promise<string> {
  const resp: any = await client().beta.messages.create({
    model: FABLE_MODEL,
    max_tokens: MAX_TOKENS,
    output_config: { effort: EFFORT },
    betas: ["server-side-fallback-2026-06-01"],
    fallbacks: [{ model: FALLBACK_MODEL }],
    system,
    messages: [{ role: "user", content: user }],
  } as any);
  if (resp.stop_reason === "refusal") {
    throw new Error("Claude declined this request (fallback chain exhausted)");
  }
  return textOf(resp.content);
}
