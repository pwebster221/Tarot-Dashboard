// server/skills.ts — loads vendored spread-specific and interpretive-framework
// skills from server/skills/ (source of truth: PathsofRevSkills). Mirrors
// server/persona.ts. Neo4j :Spread.skill_id override is planned as a follow-up;
// for now, spread-to-skill binding resolves via server/skills/index.json.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILLS_DIR = path.join(__dirname, "skills");

export type SkillKind = "spread" | "framework";

export interface SkillEntry {
  id: string;
  kind: SkillKind;
  name: string;
  description: string;
  file: string;
  spreadTypes?: string[];
}

export interface LoadedSkill {
  id: string;
  kind: SkillKind;
  name: string;
  content: string;
}

export interface ResolvedSkills {
  spreadSkill: LoadedSkill | null;
  frameworks: LoadedSkill[];
  unknownFrameworks: string[];
}

let _index: SkillEntry[] | null = null;
const _contentCache = new Map<string, string>();

function loadIndex(): SkillEntry[] {
  if (_index) return _index;
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(SKILLS_DIR, "index.json"), "utf8"));
    _index = Array.isArray(raw) ? raw : [];
  } catch (err) {
    console.error("[skills] index load failed; skill injection disabled:", err);
    _index = [];
  }
  return _index;
}

function readSkillFile(entry: SkillEntry): string {
  if (_contentCache.has(entry.id)) return _contentCache.get(entry.id)!;
  let text = "";
  try {
    text = fs.readFileSync(path.join(SKILLS_DIR, entry.file), "utf8").trim();
  } catch (err) {
    console.error(`[skills] read failed for ${entry.id} (${entry.file}):`, err);
  }
  _contentCache.set(entry.id, text);
  return text;
}

function normalizeSlug(s: string): string {
  return s.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

/** Public metadata list for GET /api/skills (optionally filtered by kind). */
export function listSkills(kind?: SkillKind): Array<Omit<SkillEntry, "file">> {
  const entries = kind ? loadIndex().filter((e) => e.kind === kind) : loadIndex();
  return entries.map(({ id, kind: k, name, description, spreadTypes }) => ({
    id,
    kind: k,
    name,
    description,
    ...(spreadTypes ? { spreadTypes } : {}),
  }));
}

/** Look up any skill by exact ID (case-insensitive). */
export function getSkillById(id: string): LoadedSkill | null {
  if (!id || typeof id !== "string") return null;
  const lc = id.trim().toLowerCase();
  const entry = loadIndex().find((e) => e.id.toLowerCase() === lc);
  if (!entry) return null;
  const content = readSkillFile(entry);
  if (!content) return null;
  return { id: entry.id, kind: entry.kind, name: entry.name, content };
}

/** Resolve the spread skill for a reading's spreadType, or an explicit override ID. */
export function getSpreadSkill(spreadType?: string | null, overrideId?: string | null): LoadedSkill | null {
  if (overrideId && typeof overrideId === "string" && overrideId.trim()) {
    return getSkillById(overrideId);
  }
  if (!spreadType || typeof spreadType !== "string") return null;
  const norm = normalizeSlug(spreadType);
  if (!norm) return null;
  const entry = loadIndex().find(
    (e) => e.kind === "spread" && (e.spreadTypes || []).some((t) => normalizeSlug(t) === norm),
  );
  if (!entry) return null;
  const content = readSkillFile(entry);
  if (!content) return null;
  return { id: entry.id, kind: entry.kind, name: entry.name, content };
}

/** Resolve a reading's spread skill plus any requested interpretive framework skills. */
export function resolveSkills(opts: {
  spreadType?: string | null;
  spreadSkillId?: string | null;
  frameworks?: unknown;
}): ResolvedSkills {
  const spreadSkill = getSpreadSkill(opts.spreadType, opts.spreadSkillId);
  const rawFrameworks = Array.isArray(opts.frameworks) ? opts.frameworks : [];
  const seen = new Set<string>();
  const frameworks: LoadedSkill[] = [];
  const unknownFrameworks: string[] = [];

  for (const item of rawFrameworks) {
    if (typeof item !== "string") continue;
    const id = item.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const loaded = getSkillById(id);
    if (loaded) {
      frameworks.push(loaded);
    } else {
      unknownFrameworks.push(item.trim());
    }
  }

  return { spreadSkill, frameworks, unknownFrameworks };
}
