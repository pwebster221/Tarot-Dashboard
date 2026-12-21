import { Reading, DrawnCard } from "../types";
import { runAiJob } from "./aiJob";
// We no longer import GoogleGenAI here to keep the client light and secure

export async function fetchGraphContext(cardName: string): Promise<string> {
  try {
    const res = await fetch("/api/graph/context", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cardName })
    });
    if (!res.ok) return "No graph context available.";
    const data = await res.json();
    if (data.result && data.result.context) {
      return data.result.context;
    }
    return JSON.stringify(data);
  } catch (err) {
    console.error("Failed to fetch graph context", err);
    return "No graph context available.";
  }
}

/** Canonical card meaning from the Esoteric Repository. Returns null on miss/error
 *  so callers can fall back to local metadata. */
export async function fetchCardMeaning(cardName: string): Promise<string | null> {
  try {
    const res = await fetch(`/api/graph/card-meaning?name=${encodeURIComponent(cardName)}`, {
      credentials: 'include',
    });
    if (!res.ok) return null;
    const data = await res.json() as { meaning: string | null; keywords: string[] };
    if (data.meaning && data.meaning.trim()) return data.meaning.trim();
    if (data.keywords && data.keywords.length) return data.keywords.join(', ');
    return null;
  } catch (err) {
    console.error('Failed to fetch card meaning', err);
    return null;
  }
}

export interface SkillSummary {
  id: string;
  kind: "spread" | "framework";
  name: string;
  description: string;
  spreadTypes?: string[];
}

export interface InterpretationMeta {
  spreadType?: string | null;
  spreadTypes?: string[];
  spreadDetailApplied?: boolean;
  spreadSkill?: string | null;
  frameworksApplied?: string[];
  unknownFrameworks?: string[];
  maniProfile?: string | null;
  personaApplied?: boolean;
  reasoned?: boolean;
  model?: string;
  fallbackUsed?: boolean;
  cacheHit?: boolean;
}

export async function fetchSkills(kind?: "spread" | "framework"): Promise<SkillSummary[]> {
  try {
    const qs = kind ? `?kind=${encodeURIComponent(kind)}` : "";
    const res = await fetch(`/api/skills${qs}`, { credentials: "include" });
    if (!res.ok) return [];
    const data = await res.json() as { skills?: SkillSummary[] };
    return data.skills || [];
  } catch (err) {
    console.error("Failed to fetch skills", err);
    return [];
  }
}

export interface DeepInterpretationResult { result: string; summary: string; meta?: InterpretationMeta; }
export interface OracleInsightResult { result: string; meta?: InterpretationMeta; }

export async function generateDeepInterpretation(
  card: DrawnCard, reading: Reading, extraReasoning: boolean = false,
  opts?: { frameworks?: string[]; spreadSkill?: string },
): Promise<DeepInterpretationResult> {
  try {
    const graphContext = await fetchGraphContext(card.card.name);

    const data = await runAiJob("/api/ai/deep-interpretation", {
      card, reading, graphContext, extraReasoning,
      ...(opts?.frameworks?.length ? { frameworks: opts.frameworks } : {}),
      ...(opts?.spreadSkill ? { spreadSkill: opts.spreadSkill } : {}),
    }, "Failed to generate interpretation");
    return { result: data.result || "Insight could not be generated.", summary: data.summary || "", meta: data.meta };
  } catch (error) {
    console.error("AI Generation Error", error);
    throw new Error(error instanceof Error ? error.message : "Failed to generate interpretation.");
  }
}

export async function generateOracleInsight(
  reading: Reading, extraReasoning: boolean = false,
  opts?: { frameworks?: string[]; spreadSkill?: string },
): Promise<OracleInsightResult> {
  try {
    const data = await runAiJob("/api/ai/oracle-insight", {
      reading, extraReasoning,
      ...(opts?.frameworks?.length ? { frameworks: opts.frameworks } : {}),
      ...(opts?.spreadSkill ? { spreadSkill: opts.spreadSkill } : {}),
    }, "Failed to generate insight");
    return { result: data.result || "Insight could not be generated.", meta: data.meta };
  } catch (error) {
    console.error("AI Generation Error", error);
    throw new Error(error instanceof Error ? error.message : "Failed to generate insight.");
  }
}

export async function generateTrendInsight(
  readings: Reading[], extraReasoning: boolean = false,
  opts?: { frameworks?: string[]; spreadSkill?: string },
): Promise<string> {
  try {
    const data = await runAiJob("/api/ai/trend-insight", {
      readings, extraReasoning,
      ...(opts?.frameworks?.length ? { frameworks: opts.frameworks } : {}),
      ...(opts?.spreadSkill ? { spreadSkill: opts.spreadSkill } : {}),
    }, "Failed to generate trend insight");
    return data.result || "Insight could not be generated.";
  } catch (error) {
    console.error("AI Generation Error", error);
    throw new Error(error instanceof Error ? error.message : "Failed to generate trend insight.");
  }
}
