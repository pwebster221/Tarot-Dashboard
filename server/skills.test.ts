import { test } from "node:test";
import assert from "node:assert/strict";
import { listSkills, getSkillById, getSpreadSkill, resolveSkills } from "./skills.ts";

test("listSkills returns all 11 vendored skills without leaking file paths", () => {
  const all = listSkills();
  assert.equal(all.length, 11);
  assert.equal("file" in all[0], false);
  assert.equal(listSkills("spread").length, 5);
  assert.equal(listSkills("framework").length, 6);
});

test("getSpreadSkill matches spreadType aliases case-insensitively", () => {
  const atomic = getSpreadSkill("Atomic Tarot");
  assert.ok(atomic);
  assert.equal(atomic.id, "atomic-tarot-reading");
  assert.ok(atomic.content.length > 100);

  const d4 = getSpreadSkill("d4_court");
  assert.ok(d4);
  assert.equal(d4.id, "d4-court-reading");

  assert.equal(getSpreadSkill("unknown_custom_spread"), null);
});

test("getSpreadSkill honors explicit overrideId", () => {
  const override = getSpreadSkill("weekly", "d1-decan-reading");
  assert.ok(override);
  assert.equal(override.id, "d1-decan-reading");
});

test("resolveSkills deduplicates frameworks and reports unknown IDs", () => {
  const res = resolveSkills({
    spreadType: "atomic_tarot",
    frameworks: ["esoteric-synthesis", "ESOTERIC-SYNTHESIS", "nonexistent-skill"],
  });
  assert.equal(res.spreadSkill?.id, "atomic-tarot-reading");
  assert.deepEqual(res.frameworks.map((f) => f.id), ["esoteric-synthesis"]);
  assert.deepEqual(res.unknownFrameworks, ["nonexistent-skill"]);
});

test("getSkillById loads every registered skill file", () => {
  for (const s of listSkills()) {
    const loaded = getSkillById(s.id);
    assert.ok(loaded, `Expected skill ${s.id} to load`);
    assert.ok(loaded.content.length > 50, `Expected non-empty content for ${s.id}`);
  }
});
