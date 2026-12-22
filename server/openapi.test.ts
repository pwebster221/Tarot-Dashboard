import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildOpenApiSpec, renderSwaggerDocsHtml } from "./openapi.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test("buildOpenApiSpec produces a valid OpenAPI 3.1 document with canonVersion", () => {
  const spec = buildOpenApiSpec("2026-12-21");
  assert.equal(spec.openapi, "3.1.0");
  assert.equal(spec.info.version, "2026-12-21");
  assert.ok(spec.paths["/api/health"]?.get);
  assert.ok(spec.paths["/api/skills"]?.get);
  assert.ok(spec.paths["/api/ai/deep-interpretation"]?.post);
  assert.ok(spec.paths["/api/ai/oracle-insight"]?.post);
  assert.ok(spec.paths["/api/ai/trend-insight"]?.post);
  assert.ok(spec.paths["/api/ai/jobs/{id}"]?.get);
  assert.ok(spec.paths["/api/spreads"]?.get);
  assert.ok(spec.paths["/api/spreads"]?.post);
  assert.ok(spec.paths["/api/spreads/{spreadType}"]?.put);
});

test("every /api route in server.ts and server/auth.ts is documented in openapi.ts", () => {
  const spec = buildOpenApiSpec("2026-12-21");
  const serverSrc = fs.readFileSync(path.join(__dirname, "..", "server.ts"), "utf8");
  const authSrc = fs.readFileSync(path.join(__dirname, "auth.ts"), "utf8");
  const combined = `${serverSrc}\n${authSrc}`;
  const matches = [...combined.matchAll(/(?:app\.(?:get|post|put|patch|delete)|aiRoute)\(\s*["'](\/api\/[^"']+)["']/g)];
  assert.ok(matches.length > 0, "expected to find /api routes");
  for (const m of matches) {
    const openapiPath = m[1].replace(/:([a-zA-Z0-9_]+)/g, "{$1}");
    assert.ok(spec.paths[openapiPath], `undocumented API route: ${m[1]} (expected path ${openapiPath})`);
  }
});

test("renderSwaggerDocsHtml references /openapi.json and Swagger UI", () => {
  const html = renderSwaggerDocsHtml();
  assert.match(html, /swagger-ui/);
  assert.match(html, /\/openapi\.json/);
});
