import "dotenv/config";
import express from "express";
import cookieParser from "cookie-parser";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { createHash } from "node:crypto";
import multer from "multer";
import { callFable, callFableWithMeta } from "./server/llm.ts";
import { getAstroContext, getChartOverlay, getRisingPoint } from "./server/astroContext.ts";
import { enforceChartGate, flagChartBodies, occupantsOf, renderCompany, rewriteRequest } from "./server/chartGate.ts";
import { buildDeepPrompt, buildOraclePrompt, buildTrendPrompt, buildSummaryPrompt, oracleSky } from "./server/prompts.ts";
import { buildDossier, DOSSIER_VERSION } from "./server/dossier.ts";
import { getPersonaForCard } from "./server/persona.ts";
import { buildOpenApiSpec, renderSwaggerDocsHtml } from "./server/openapi.ts";
import { listSkills, resolveSkills, getSkillById, type SkillKind } from "./server/skills.ts";
import { runGroundedAgent, type ReadGate } from "./server/agent.ts";
import {
  ALLOWED_REASON_TOOLS, GATED_REASONING_NOTE, REASONING_HINT, ensureReporeason, initReporeason, reporeasonReady,
  reporeasonRunner, reporeasonTools,
} from "./server/reporeason.ts";
import { initMani, maniReady, maniAttune, profileForCard } from "./server/mani.ts";
import { registerAuthRoutes, requireAuth, requireAdmin } from "./server/auth.ts";
import { JobStore } from "./server/jobs.ts";
import { aiPostHandler, aiJobHandler } from "./server/aiRoutes.ts";
import { upsertNote, deleteNote, saveInsight, unsaveInsight, getAnnotations, getTrendInsight, setTrendInsight, completeOnboarding, getCardMeaning, getSpreads, getSpreadDescription, updateSpread, createSpread } from "./server/userData.ts";
// MCP scaffolding — kept dormant; used only when ENABLE_MCP=true (see startServer).
import { EventSource } from "eventsource";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

(global as any).EventSource = EventSource;

function clampStr(v: unknown, max = 2000): string {
  return typeof v === "string" ? v.slice(0, max) : (v == null ? "" : String(v).slice(0, max));
}

/**
 * Run one interpretation. When the caller opts into reasoning AND reporeason is
 * enabled+connected, run the bounded reporeason tool loop; otherwise (or on any
 * agent error) fall back to a single-shot completion. `reasoned` reports whether
 * reason_verify granted the result (used to decide caching).
 */
async function interpret(
  system: string, user: string, wantReasoning: boolean, gate?: ReadGate,
): Promise<{ text: string; reasoned: boolean; model: string; fallbackUsed: boolean }> {
  if (wantReasoning) await ensureReporeason();
  if (wantReasoning && process.env.ENABLE_REPOREASON === "true" && reporeasonReady()) {
    try {
      const tools = reporeasonTools().filter((t) => ALLOWED_REASON_TOOLS.has(t.name));
      const hint = gate ? REASONING_HINT + GATED_REASONING_NOTE : REASONING_HINT;
      const { text, grounded } = await runGroundedAgent(system + hint, user, tools, reporeasonRunner(), undefined, undefined, gate);
      return { text, reasoned: grounded, model: "claude-fable-5", fallbackUsed: false };
    } catch (err) {
      console.error("[AI] reporeason agent failed; falling back to single-shot:", err);
    }
  }
  const out = await callFableWithMeta(system, user);
  return { text: out.text, reasoned: false, model: out.model, fallbackUsed: out.fallbackUsed };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const uploadDir = path.join(process.cwd(), 'public', 'cards');
if (!fs.existsSync(uploadDir)) {
  try {
    fs.mkdirSync(uploadDir, { recursive: true });
  } catch (err) {
    console.warn("Could not create public/cards directory. If this is a read-only environment, file uploads may fail.", err);
  }
}

// Set up Map to keep name mapping logic
function normalizeCardName(name: string) {
  let normalized = name.toLowerCase();
  normalized = normalized.replace(/^\d+\s*-\s*/, '');
  if (normalized.startsWith('the ')) {
    normalized = normalized.substring(4);
  }
  return normalized.replace(/ /g, '_');
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir)
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname);
    const baseName = path.basename(file.originalname, ext);
    const normalized = normalizeCardName(baseName);
    cb(null, normalized + ext.toLowerCase());
  }
});

const upload = multer({ storage: storage });

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Initialize MCP Servers
  const mcpClients = new Map<string, Client>(); // retained for ENABLE_MCP re-enable / shutdown; not read by interpretation
  const mcpTools = new Map<string, any>();

  const servers = [
    "https://kaimcp.dubtown-server.us/mcp",
    "https://mani.dubtown-server.us/mcp",
    "https://neo4j.dubtown-server.us/mcp/mcp"
  ];
  
  if (process.env.ENABLE_MCP === "true") {
    for (const url of servers) {
      try {
        console.log(`[MCP] Connecting to ${url}...`);
        const transport = new StreamableHTTPClientTransport(new URL(url));
        const client = new Client(
          { name: "arcanum-dashboard", version: "1.0.0" },
          { capabilities: {} }
        );
        await client.connect(transport);
        const toolsResult = await client.listTools();
        mcpClients.set(url, client);
        for (const tool of toolsResult.tools) {
          mcpTools.set(tool.name, { client, tool });
        }
        console.log(`[MCP] Connected to ${url}. Loaded ${toolsResult.tools.length} tools.`);
      } catch (err: any) {
        console.error(`[MCP] Failed to connect to ${url}:`, err.message);
      }
    }
  } else {
    console.log("[MCP] Dormant (ENABLE_MCP != 'true'); interpretation uses pre-fetched context.");
  }

  await initReporeason();
  await initMani();

  const _cardInsightCache = new Map<string, string>();
  const CARD_CACHE_MAX = 500;
  const cacheInsight = (key: string, val: string) => {
    if (_cardInsightCache.size >= CARD_CACHE_MAX) {
      const oldest = _cardInsightCache.keys().next().value;
      if (oldest !== undefined) _cardInsightCache.delete(oldest);
    }
    _cardInsightCache.set(key, val);
  };

  // Cookie + JSON parsing
  app.use(cookieParser());
  app.use(express.json());

  // Public auth routes, health, and OpenAPI docs (registered BEFORE the /api guard so they bypass it).
  registerAuthRoutes(app);
  app.get("/api/health", (req, res) => res.json({ status: "ok", canonVersion: DOSSIER_VERSION }));
  app.get("/openapi.json", (_req, res) => res.json(buildOpenApiSpec(DOSSIER_VERSION)));
  app.get("/docs", (_req, res) => res.type("html").send(renderSwaggerDocsHtml()));

  // Everything else under /api requires a valid Authentik session.
  app.use("/api", requireAuth);

  // API routes
  app.get("/api/readings", async (req, res) => {
    try {
      const params = new URLSearchParams(req.query as any);
      params.set("user_sub", (req as any).user.sub);
      const apiUrl = `https://readings.dubtown-server.us/readings?${params.toString()}`;
      console.log(`[Proxy] Fetching: ${apiUrl}`);
      
      const apiKey = process.env.DUBTOWN_API_KEY;
      if (!apiKey) {
        console.error("[Proxy] DUBTOWN_API_KEY is not set");
        return res.status(503).json({ error: "Readings backend not configured" });
      }

      const response = await fetch(apiUrl, {
        headers: {
          'Authorization': `Bearer ${apiKey}`
        }
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[Proxy] External API error (${response.status}): ${errorText}`);
        return res.status(response.status).json({ error: "External API error", detail: errorText });
      }

      const data = await response.json();
      const count = data.items ? data.items.length : (Array.isArray(data) ? data.length : 'unknown');
      console.log(`[Proxy] Successfully fetched ${count} items from /readings`);
      res.json(data);
    } catch (error) {
      console.error("[Proxy] Critical error fetching readings:", error);
      res.status(500).json({ error: "Internal server error during proxy request" });
    }
  });

  app.get("/api/readings/:id", async (req, res) => {
    try {
      const apiUrl = `https://readings.dubtown-server.us/readings/${req.params.id}?user_sub=${encodeURIComponent((req as any).user.sub)}`;
      console.log(`[Proxy] Fetching detail: ${apiUrl}`);

      const apiKey = process.env.DUBTOWN_API_KEY;
      if (!apiKey) {
        console.error("[Proxy] DUBTOWN_API_KEY is not set");
        return res.status(503).json({ error: "Readings backend not configured" });
      }
      const response = await fetch(apiUrl, {
        headers: {
          'Authorization': `Bearer ${apiKey}`
        }
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error(`[Proxy] External API error (${response.status}): ${errorText}`);
        return res.status(response.status).json({ error: "External API error", detail: errorText });
      }

      const data = await response.json();
      res.json(data);
    } catch (error) {
      console.error("[Proxy] Critical error fetching reading detail:", error);
      res.status(500).json({ error: "Internal server error during proxy request" });
    }
  });

  app.post("/api/upload-cards", upload.array('cards', 100), (req, res) => {
    try {
      if (!req.files || (req.files as Express.Multer.File[]).length === 0) {
        return res.status(400).json({ error: "No files uploaded." });
      }
      res.json({ success: true, count: (req.files as Express.Multer.File[]).length, message: "Cards uploaded and normalized successfully." });
    } catch(err: any) {
      console.error("Upload error", err);
      res.status(500).json({ error: "Upload failed." });
    }
  });

  // Skill discovery — lists vendored spread-specific & interpretive framework skills.
  app.get("/api/skills", (req, res) => {
    const rawKind = clampStr(req.query.kind, 20).toLowerCase();
    const kind: SkillKind | undefined = rawKind === "spread" || rawKind === "framework" ? rawKind : undefined;
    res.json({ skills: listSkills(kind) });
  });

  // AI Generation endpoints: answered in place, or as a job the dashboard polls (server/aiRoutes.ts).
  const aiJobs = new JobStore();
  const aiRoute = (route: string, label: string, work: (body: any) => Promise<object>) =>
    app.post(route, aiPostHandler(aiJobs, label, work));
  app.get("/api/ai/jobs/:id", aiJobHandler(aiJobs));

  aiRoute("/api/ai/deep-interpretation", "Deep Interpretation", async (body) => {
    const { card, reading, graphContext } = body;
    const cardName = card?.card?.name;
    const today = new Date().toISOString().slice(0, 10);
    // Client opt-in (dashboard "Extra reasoning" toggle). Absent → false, so
    // non-UI callers default to the cheap single-shot path.
    const wantReasoning = body.extraReasoning === true;

    if (reading) {
      reading.question = clampStr(reading.question, 1000);
      reading.querent = clampStr(reading.querent, 200);
      reading.summary = clampStr(reading.summary, 2000);
    }
    if (card) card.specificMeaning = clampStr(card.specificMeaning, 1000);
    const safeGraph = clampStr(graphContext, 4000);

    const spreadDef = reading?.type ? await getSpreadDescription(reading.type) : null;
    const spreadDetailApplied = Boolean(spreadDef?.description && spreadDef.description.trim());
    const resolved = resolveSkills({
      spreadType: reading?.type,
      spreadSkillId: body?.spreadSkill || spreadDef?.skillId || null,
      frameworks: body?.frameworks,
    });

    // Reasoning vs single-shot and skill selection produce different results — key the cache on them.
    const promptHash = createHash("sha256")
      .update(JSON.stringify({
        card, reading, graphContext: safeGraph, wantReasoning, dossier: DOSSIER_VERSION,
        spreadSkill: resolved.spreadSkill?.id || null,
        frameworks: resolved.frameworks.map((f) => f.id),
      }))
      .digest("hex").slice(0, 32);
    const cacheKey = `${promptHash}-${today}`;

    let result: string;
    let cacheHit = false;
    let reasoned = false;
    let model = "cached";
    let fallbackUsed = false;
    let maniProfile: string | null = null;
    let personaApplied = false;

    if (_cardInsightCache.has(cacheKey)) {
      result = _cardInsightCache.get(cacheKey)!;
      cacheHit = true;
    } else {
      // Mani attune enrichment (best-effort; "" when disabled/unreachable).
      let mani = "";
      if (maniReady()) {
        maniProfile = profileForCard(card);
        const q = `${card?.card?.name} (${card?.isReversed ? "Reversed" : "Upright"}) in the `
          + `"${card?.position?.name}" position. Question: ${reading?.question || "(none)"}. `
          + `Specific meaning in spread: ${card?.specificMeaning || "(none)"}.`;
        const convId = `arcanum-${reading?.id || "r"}-${card?.position?.id || card?.card?.id || cardName || "c"}`;
        mani = await maniAttune(q, maniProfile, convId);
      }
      // Canonical decan-derived meaning from the graph (Archetype composition).
      const gm = await getCardMeaning(cardName);
      // The card's Persona skill (Major/Majestic/Minor) is injected into the
      // system prompt so the model interprets AS that card.
      const persona = getPersonaForCard(cardName);
      personaApplied = Boolean(persona && persona.trim());
      // The dossier is the reading's material; the chart reaches a card only through it.
      const text = { composition: gm?.meaning, correspondences: safeGraph, traditional: card?.card?.generalMeaning };
      const dossier = buildDossier(cardName, (await getRisingPoint()) ?? undefined, text);
      const overlay = await getChartOverlay();
      const company = occupantsOf(cardName, overlay);
      const { system, user, gate } = buildDeepPrompt(
        card, reading, dossier, { mani, persona, company: renderCompany(company) }, text,
        {
          spreadSkill: resolved.spreadSkill,
          frameworks: resolved.frameworks,
          spreadDetail: spreadDef?.description || "",
        },
      );
      const required = { name: "reason_explore", args: { symbol: cardName } };
      const r = await interpret(system, user, wantReasoning, gate && { ...gate, required });
      reasoned = r.reasoned;
      model = r.model;
      fallbackUsed = r.fallbackUsed;
      const checked = await enforceChartGate(
        r.text,
        (t) => flagChartBodies(t, overlay, company),
        (flags) => callFable(system, rewriteRequest(user, r.text, flags)),
      );
      if (checked.flagged.length) console.warn(`[chart gate] ${cardName}: still flagged after retry:`, checked.flagged);
      result = checked.text;
      // Only cache a reasoned reading the check passed untouched: verify granted that text.
      if (r.reasoned && !checked.rewritten && !checked.flagged.length) cacheInsight(cacheKey, result);
    }
    // Independent per-card summary — context for the whole-spread Oracle synthesis.
    let summary = "";
    try {
      const sp = buildSummaryPrompt(cardName, card?.position?.name || "", result);
      summary = await callFable(sp.system, sp.user);
    } catch (err) {
      console.error("[AI] summary generation failed (non-fatal):", err);
    }
    return {
      result,
      summary,
      meta: {
        canonVersion: DOSSIER_VERSION,
        spreadType: reading?.type || null,
        spreadDetailApplied,
        spreadSkill: resolved.spreadSkill?.id || null,
        frameworksApplied: resolved.frameworks.map((f) => f.id),
        unknownFrameworks: resolved.unknownFrameworks,
        maniProfile,
        personaApplied,
        reasoned,
        model,
        fallbackUsed,
        cacheHit,
      },
    };
  });

  aiRoute("/api/ai/oracle-insight", "Oracle Insight", async (body) => {
    const { reading } = body;
    const wantReasoning = body.extraReasoning === true;
    // The Oracle reads the card reads. Only the seven-card atomic spread keeps its transit source,
    // and that source is the sky at the reading's own moment, not today's.
    const sky = oracleSky(reading);
    if (sky.kind === "undated") console.warn(`[oracle] atomic reading ${reading?.id ?? "?"} has no usable date: ${JSON.stringify(reading?.date)}`);
    const astro = sky.kind === "at" ? await getAstroContext(undefined, undefined, sky.at)
      : sky.kind === "undated" ? sky.note : "";
    let mani = "";
    let maniProfile: string | null = null;
    if (maniReady()) {
      maniProfile = "jung";
      const q = `Whole-reading Oracle synthesis. Question: ${reading?.question || "(none)"}. `
        + `Cards: ${(reading?.drawnCards || []).map((c: any) => c?.card?.name).filter(Boolean).join(", ")}.`;
      mani = await maniAttune(q, maniProfile, `arcanum-oracle-${reading?.id || "r"}`);
    }
    const spreadDef = reading?.type ? await getSpreadDescription(reading.type) : null;
    const spreadDetailApplied = Boolean(spreadDef?.description && spreadDef.description.trim());
    const resolved = resolveSkills({
      spreadType: reading?.type,
      spreadSkillId: body?.spreadSkill || spreadDef?.skillId || null,
      frameworks: body?.frameworks,
    });
    // Canonical decan-derived meanings for each distinct drawn card (graph Archetype composition).
    const cardMeanings: Record<string, string> = {};
    const names = [...new Set((reading?.drawnCards || []).map((c: any) => c?.card?.name).filter(Boolean))];
    for (const n of names) {
      const gm = await getCardMeaning(n as string);
      if (gm?.meaning) cardMeanings[n as string] = gm.meaning;
    }
    const { system, user } = buildOraclePrompt(
      reading, astro, mani, spreadDef?.description || "", cardMeanings,
      { spreadSkill: resolved.spreadSkill, frameworks: resolved.frameworks },
    );
    const { text, reasoned, model, fallbackUsed } = await interpret(system, user, wantReasoning);
    return {
      result: text,
      meta: {
        canonVersion: DOSSIER_VERSION,
        spreadType: reading?.type || null,
        spreadDetailApplied,
        spreadSkill: resolved.spreadSkill?.id || null,
        frameworksApplied: resolved.frameworks.map((f) => f.id),
        unknownFrameworks: resolved.unknownFrameworks,
        maniProfile,
        reasoned,
        model,
        fallbackUsed,
      },
    };
  });

  aiRoute("/api/ai/trend-insight", "Trend Insight", async (body) => {
    const { readings } = body;
    const wantReasoning = body.extraReasoning === true;
    const astro = await getAstroContext();
    let mani = "";
    let maniProfile: string | null = null;
    if (maniReady()) {
      maniProfile = "jung";
      const q = `Cross-reading trend synthesis over ${(readings || []).length} readings; `
        + `identify overarching themes and major trends.`;
      mani = await maniAttune(q, maniProfile, "arcanum-trend");
    }
    // Fold each distinct spread's authored detail into the trend synthesis.
    const spreadTypes = [...new Set((readings || []).map((r: any) => r?.type).filter(Boolean))] as string[];
    const details: string[] = [];
    const spreadNames: Record<string, string> = {};
    const spreadSkillIds: Record<string, string> = {};
    for (const t of spreadTypes) {
      const sd = await getSpreadDescription(t);
      if (sd?.name) spreadNames[t] = sd.name;
      if (sd?.skillId) spreadSkillIds[t] = sd.skillId;
      if (sd?.description) details.push(`${sd.name || t}: ${sd.description}`);
    }
    const singleType = spreadTypes.length === 1 ? spreadTypes[0] : null;
    const resolved = resolveSkills({
      spreadType: singleType,
      spreadSkillId: body?.spreadSkill || (singleType ? spreadSkillIds[singleType] : null) || null,
      frameworks: body?.frameworks,
    });
    const { system, user } = buildTrendPrompt(
      readings, astro, mani, details.join("\n\n"), spreadNames,
      { spreadSkill: resolved.spreadSkill, frameworks: resolved.frameworks },
    );
    const { text, reasoned, model, fallbackUsed } = await interpret(system, user, wantReasoning);
    return {
      result: text,
      meta: {
        canonVersion: DOSSIER_VERSION,
        spreadTypes,
        spreadDetailApplied: details.length > 0,
        spreadSkill: resolved.spreadSkill?.id || null,
        frameworksApplied: resolved.frameworks.map((f) => f.id),
        unknownFrameworks: resolved.unknownFrameworks,
        maniProfile,
        reasoned,
        model,
        fallbackUsed,
      },
    };
  });

  // Canonical card meaning from the Esoteric Repository (:TarotCard.guidance_narrative).
  // Powers the Card Detail "General Meaning" field. Returns { meaning, keywords }.
  app.get("/api/graph/card-meaning", async (req, res) => {
    try {
      const name = clampStr(req.query.name, 120);
      if (!name) return res.status(400).json({ error: "name is required" });
      const found = await getCardMeaning(name);
      res.json({ meaning: found?.meaning ?? null, keywords: found?.keywords ?? [] });
    } catch (err: any) {
      console.error("[Graph] card-meaning error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // ── Manage Spreads — spread definitions (:Spread). description is the shared
  //    "Spread Detail" folded into Oracle/Trend. Structure locks once readings exist. ──
  app.get("/api/spreads", async (_req, res) => {
    try {
      res.json({ spreads: await getSpreads() });
    } catch (err: any) {
      console.error("[Spreads] list error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Writes to :Spread (a shared, non-user-scoped resource) are admin-only.
  app.put("/api/spreads/:spreadType", requireAdmin, async (req, res) => {
    try {
      const spreadType = clampStr(req.params.spreadType, 120);
      const name = clampStr(req.body?.name, 200);
      const description = clampStr(req.body?.description, 8000);
      const rawSkillId = clampStr(req.body?.skillId, 120).trim();
      if (rawSkillId && !getSkillById(rawSkillId)) {
        return res.status(400).json({ error: `unknown skillId: ${rawSkillId}` });
      }
      const skillId = rawSkillId || null;
      const existing = (await getSpreads()).find((s) => s.spreadType === spreadType);
      if (!existing) return res.status(404).json({ error: "spread not found" });
      // Structure (position count/names) is locked once readings exist.
      let applyStructure = false;
      let positionNames: string[] | undefined;
      let positionCount: number | undefined;
      if (!existing.locked && Array.isArray(req.body?.positionNames)) {
        positionNames = (req.body.positionNames as unknown[]).map((n) => clampStr(n, 200)).slice(0, 32);
        positionCount = positionNames.length;
        applyStructure = true;
      }
      await updateSpread(spreadType, { name, description, skillId, positionCount, positionNames }, applyStructure);
      res.json({ ok: true, locked: existing.locked });
    } catch (err: any) {
      console.error("[Spreads] update error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  app.post("/api/spreads", requireAdmin, async (req, res) => {
    try {
      const slug = clampStr(req.body?.spreadType, 120).trim().toLowerCase()
        .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      const name = clampStr(req.body?.name, 200);
      if (!slug || !name) return res.status(400).json({ error: "spreadType and name are required" });
      const positionNames = Array.isArray(req.body?.positionNames)
        ? (req.body.positionNames as unknown[]).map((n) => clampStr(n, 200)).slice(0, 32)
        : [];
      const description = clampStr(req.body?.description, 8000);
      const rawSkillId = clampStr(req.body?.skillId, 120).trim();
      if (rawSkillId && !getSkillById(rawSkillId)) {
        return res.status(400).json({ error: `unknown skillId: ${rawSkillId}` });
      }
      const skillId = rawSkillId || null;
      const created = await createSpread(slug, { name, description, skillId, positionCount: positionNames.length, positionNames });
      if (!created) return res.status(409).json({ error: "spread already exists" });
      res.json({ ok: true, spreadType: slug });
    } catch (err: any) {
      console.error("[Spreads] create error:", err);
      res.status(500).json({ error: err.message });
    }
  });

  // Proxy endpoint for Graph DB / MCP Server for AI Context
  app.post("/api/graph/context", async (req, res) => {
    try {
      const { query, cardName } = req.body;
      const searchTarget = query || cardName;
      console.log(`[Graph Proxy] Requesting context for: ${searchTarget}`);
      
      const apiUrl = 'https://neo4j.dubtown-server.us/search';
      
      const response = await fetch(apiUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          query: `correspondences for ${searchTarget}`
        })
      });

      if (!response.ok) {
        throw new Error(`Graph server returned ${response.status}`);
      }

      const data = await response.json();
      
      // Structure the response to provide the text payload to AI
      let contextText = "No direct correspondences found.";
      if (data && data.search_results && data.search_results.length > 0) {
        contextText = data.search_results.map((res: any) => `${res.title}\n${res.body}`).join('\n\n');
      }

      res.json({
        result: {
          context: contextText
        }
      });
    } catch (error) {
      console.error("[Graph Proxy] Error fetching graph context:", error);
      res.json({
        result: {
          context: `Graph context for ${req.body.cardName || 'the card'} is currently unavailable. Proceed analyzing based on standard esoteric traditions.`
        }
      });
    }
  });

  // ── User annotations (persisted to the Repository :7687 by Authentik sub) ──
  app.get("/api/readings/:id/annotations", async (req, res) => {
    try {
      res.json(await getAnnotations((req as any).user.sub, req.params.id));
    } catch (e: any) {
      console.error("[annotations:get]", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/readings/:id/note", async (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text : null;
    if (text === null) return res.status(400).json({ error: "text (string) required" });
    try {
      await upsertNote((req as any).user.sub, req.params.id, text);
      res.json({ ok: true });
    } catch (e: any) {
      console.error("[note:put]", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/readings/:id/note", async (req, res) => {
    try {
      await deleteNote((req as any).user.sub, req.params.id);
      res.json({ ok: true });
    } catch (e: any) {
      console.error("[note:delete]", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/readings/:id/insights/saved", async (req, res) => {
    const cardId = req.body?.cardId;
    const text = req.body?.text;
    const summary = typeof req.body?.summary === "string" ? req.body.summary : "";
    if (typeof cardId !== "string" || typeof text !== "string") {
      return res.status(400).json({ error: "cardId and text (strings) required" });
    }
    try {
      await saveInsight((req as any).user.sub, req.params.id, cardId, text, summary);
      res.json({ ok: true });
    } catch (e: any) {
      console.error("[insight:save]", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.delete("/api/readings/:id/insights/saved", async (req, res) => {
    const cardId = (req.body?.cardId ?? req.query.cardId) as string | undefined;
    if (!cardId) return res.status(400).json({ error: "cardId required" });
    try {
      await unsaveInsight((req as any).user.sub, req.params.id, cardId);
      res.json({ ok: true });
    } catch (e: any) {
      console.error("[insight:unsave]", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.post("/api/onboarding/complete", async (req, res) => {
    const b = req.body ?? {};
    const lens = b.lens === "mystical" ? "mystical" : "archetypal";
    try {
      await completeOnboarding((req as any).user.sub, {
        lens,
        displayName: b.displayName,
        birthDate: b.birthDate,
        birthTime: b.birthTime,
        birthPlace: b.birthPlace,
      });
      res.json({ ok: true, onboarded: true, lens });
    } catch (e: any) {
      console.error("[onboarding:complete]", e);
      res.status(500).json({ error: "onboarding_persist_failed" });
    }
  });

  app.get("/api/trend-insight", async (req, res) => {
    try {
      res.json(await getTrendInsight((req as any).user.sub));
    } catch (e: any) {
      console.error("[trend:get]", e);
      res.status(500).json({ error: e.message });
    }
  });

  app.put("/api/trend-insight", async (req, res) => {
    const text = typeof req.body?.text === "string" ? req.body.text : null;
    if (text === null) return res.status(400).json({ error: "text (string) required" });
    try {
      await setTrendInsight((req as any).user.sub, text);
      res.json({ ok: true });
    } catch (e: any) {
      console.error("[trend:put]", e);
      res.status(500).json({ error: e.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV === "development" || (!process.env.NODE_ENV && process.env.VITE_DEV_SERVER === "true")) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { 
        middlewareMode: true
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.use(express.static(path.join(process.cwd(), "public")));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
