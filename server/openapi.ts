// server/openapi.ts — OpenAPI 3.1 spec and Swagger UI HTML for the Arcanum Dashboard API.
// Zero extra runtime dependencies: /docs renders Swagger UI from CDN pointed at /openapi.json.

export interface OpenApiSpec {
  openapi: string;
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{ url: string; description: string }>;
  tags: Array<{ name: string; description: string }>;
  components: Record<string, unknown>;
  paths: Record<string, Record<string, unknown>>;
}

export function buildOpenApiSpec(canonVersion: string): OpenApiSpec {
  const sessionAuth = [{ sessionCookie: [] }];
  const errorResponse = {
    description: "Error response",
    content: {
      "application/json": {
        schema: { $ref: "#/components/schemas/ErrorResponse" },
      },
    },
  };
  const unauthorized = { description: "Missing or invalid Authentik session cookie" };
  const forbidden = { description: "Admin privileges required" };

  return {
    openapi: "3.1.0",
    info: {
      title: "Arcanum Dashboard API",
      version: canonVersion,
      description:
        "Express API powering the Arcanum Dashboard (CT 501, https://readings.pathsofreverence.com). " +
        "Includes spread/framework skill discovery, AI interpretation endpoints with optional `spreadSkill` " +
        "and `frameworks` overrides, Neo4j-backed spread definitions (`:Spread.skill_id`), and user annotations. " +
        "Reading intake/storage lives separately on `readings-webhook` (CT 520, https://readings.dubtown-server.us/docs).",
    },
    servers: [
      { url: "/", description: "Current host" },
      { url: "https://readings.pathsofreverence.com", description: "Production (Cloudflare Tunnel → CT 501:3000)" },
      { url: "http://10.20.0.168:3000", description: "LAN direct (CT 501)" },
    ],
    tags: [
      { name: "Health", description: "Service health and canon version" },
      { name: "Auth", description: "Authentik OIDC session routes" },
      { name: "Skills", description: "Vendored spread and interpretive framework skills" },
      { name: "AI", description: "Deep, Oracle, and Trend interpretation endpoints and async jobs" },
      { name: "Spreads", description: "Neo4j :Spread definitions and skill_id bindings" },
      { name: "Readings", description: "Proxied reading retrieval and user annotations" },
      { name: "Graph", description: "Esoteric Repository card meanings and context search" },
      { name: "User", description: "Onboarding and saved trend insight" },
      { name: "Assets", description: "Custom deck card uploads" },
    ],
    components: {
      securitySchemes: {
        sessionCookie: {
          type: "apiKey",
          in: "cookie",
          name: "arcanum_session",
          description: "Authentik session cookie set via /api/auth/login → /api/auth/callback.",
        },
      },
      schemas: {
        ErrorResponse: {
          type: "object",
          properties: {
            error: { type: "string" },
            detail: { type: "string" },
          },
          required: ["error"],
        },
        SkillSummary: {
          type: "object",
          properties: {
            id: { type: "string", example: "atomic-tarot-reading" },
            kind: { type: "string", enum: ["spread", "framework"] },
            name: { type: "string" },
            description: { type: "string" },
            spreadTypes: {
              type: "array",
              items: { type: "string" },
              description: "Spread type aliases (present for spread skills).",
            },
          },
          required: ["id", "kind", "name", "description"],
        },
        InterpretationMeta: {
          type: "object",
          properties: {
            canonVersion: { type: "string", example: canonVersion },
            spreadType: { type: ["string", "null"] },
            spreadTypes: { type: "array", items: { type: "string" } },
            spreadDetailApplied: { type: "boolean" },
            spreadSkill: { type: ["string", "null"] },
            frameworksApplied: { type: "array", items: { type: "string" } },
            unknownFrameworks: { type: "array", items: { type: "string" } },
            maniProfile: { type: ["string", "null"] },
            personaApplied: { type: "boolean" },
            reasoned: { type: "boolean" },
            model: { type: "string" },
            fallbackUsed: { type: "boolean" },
            cacheHit: { type: "boolean" },
          },
        },
        JobAccepted: {
          type: "object",
          properties: {
            jobId: { type: "string" },
          },
          required: ["jobId"],
        },
        JobStatus: {
          type: "object",
          properties: {
            id: { type: "string" },
            status: { type: "string", enum: ["running", "done", "error"] },
            result: { type: "object", nullable: true },
            error: { type: "string", nullable: true },
          },
        },
        Spread: {
          type: "object",
          properties: {
            spreadType: { type: "string", example: "seven_card_new_moon_planetary_spread" },
            name: { type: "string" },
            description: { type: "string" },
            skillId: { type: ["string", "null"], example: "atomic-tarot-reading" },
            positionCount: { type: "integer" },
            positionNames: { type: "array", items: { type: "string" } },
            locked: { type: "boolean", description: "True once readings exist for this spread." },
          },
        },
      },
    },
    paths: {
      "/api/health": {
        get: {
          tags: ["Health"],
          summary: "Health check and active canon version",
          responses: {
            "200": {
              description: "Service is healthy",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      status: { type: "string", example: "ok" },
                      canonVersion: { type: "string", example: canonVersion },
                    },
                    required: ["status", "canonVersion"],
                  },
                },
              },
            },
          },
        },
      },
      "/api/auth/login": {
        get: {
          tags: ["Auth"],
          summary: "Begin Authentik OIDC login redirect",
          responses: { "302": { description: "Redirect to Authentik authorize URL" } },
        },
      },
      "/api/auth/callback": {
        get: {
          tags: ["Auth"],
          summary: "Authentik OIDC callback handler",
          responses: { "302": { description: "Sets session cookie and redirects to app" } },
        },
      },
      "/api/auth/logout": {
        get: {
          tags: ["Auth"],
          summary: "Clear session cookie and log out",
          responses: { "302": { description: "Redirect after logout" } },
        },
      },
      "/api/auth/me": {
        get: {
          tags: ["Auth"],
          summary: "Current authenticated user profile",
          security: sessionAuth,
          responses: {
            "200": { description: "Authenticated user details" },
            "401": unauthorized,
          },
        },
      },
      "/api/skills": {
        get: {
          tags: ["Skills"],
          summary: "List vendored spread and interpretive framework skills",
          security: sessionAuth,
          parameters: [
            {
              name: "kind",
              in: "query",
              required: false,
              schema: { type: "string", enum: ["spread", "framework"] },
              description: "Filter skills by kind.",
            },
          ],
          responses: {
            "200": {
              description: "Skill metadata list",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      skills: {
                        type: "array",
                        items: { $ref: "#/components/schemas/SkillSummary" },
                      },
                    },
                    required: ["skills"],
                  },
                },
              },
            },
            "401": unauthorized,
          },
        },
      },
      "/api/ai/deep-interpretation": {
        post: {
          tags: ["AI"],
          summary: "Generate a deep single-card interpretation",
          description:
            "Precedence for spread skill resolution: request `spreadSkill` → Neo4j `:Spread.skill_id` → " +
            "`server/skills/index.json` alias. Set `async: true` to receive HTTP 202 with a `jobId` for polling.",
          security: sessionAuth,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    card: { type: "object" },
                    reading: { type: "object" },
                    graphContext: { type: "string" },
                    spreadSkill: { type: "string", description: "Explicit spread skill ID override." },
                    frameworks: {
                      type: "array",
                      items: { type: "string" },
                      description: "Interpretive framework skill IDs to apply.",
                    },
                    extraReasoning: { type: "boolean", default: false },
                    async: { type: "boolean", default: false },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Completed interpretation",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      result: { type: "string" },
                      summary: { type: "string" },
                      meta: { $ref: "#/components/schemas/InterpretationMeta" },
                    },
                  },
                },
              },
            },
            "202": {
              description: "Async job started",
              content: { "application/json": { schema: { $ref: "#/components/schemas/JobAccepted" } } },
            },
            "401": unauthorized,
            "429": errorResponse,
            "500": errorResponse,
          },
        },
      },
      "/api/ai/oracle-insight": {
        post: {
          tags: ["AI"],
          summary: "Generate a whole-spread Oracle synthesis",
          description:
            "Accepts optional `spreadSkill` and `frameworks` overrides and returns `meta`. " +
            "Set `async: true` to run as a background job.",
          security: sessionAuth,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    reading: { type: "object" },
                    spreadSkill: { type: "string" },
                    frameworks: { type: "array", items: { type: "string" } },
                    extraReasoning: { type: "boolean", default: false },
                    async: { type: "boolean", default: false },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Completed Oracle insight",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      result: { type: "string" },
                      meta: { $ref: "#/components/schemas/InterpretationMeta" },
                    },
                  },
                },
              },
            },
            "202": {
              description: "Async job started",
              content: { "application/json": { schema: { $ref: "#/components/schemas/JobAccepted" } } },
            },
            "401": unauthorized,
            "429": errorResponse,
            "500": errorResponse,
          },
        },
      },
      "/api/ai/trend-insight": {
        post: {
          tags: ["AI"],
          summary: "Generate a cross-reading trend synthesis",
          description:
            "Accepts optional `spreadSkill` and `frameworks` overrides and returns `meta`. " +
            "Set `async: true` to run as a background job.",
          security: sessionAuth,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    readings: { type: "array", items: { type: "object" } },
                    spreadSkill: { type: "string" },
                    frameworks: { type: "array", items: { type: "string" } },
                    extraReasoning: { type: "boolean", default: false },
                    async: { type: "boolean", default: false },
                  },
                },
              },
            },
          },
          responses: {
            "200": {
              description: "Completed trend insight",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      result: { type: "string" },
                      meta: { $ref: "#/components/schemas/InterpretationMeta" },
                    },
                  },
                },
              },
            },
            "202": {
              description: "Async job started",
              content: { "application/json": { schema: { $ref: "#/components/schemas/JobAccepted" } } },
            },
            "401": unauthorized,
            "429": errorResponse,
            "500": errorResponse,
          },
        },
      },
      "/api/ai/jobs/{id}": {
        get: {
          tags: ["AI"],
          summary: "Poll an async AI interpretation job",
          security: sessionAuth,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Job status and result (when done)",
              content: { "application/json": { schema: { $ref: "#/components/schemas/JobStatus" } } },
            },
            "401": unauthorized,
            "404": errorResponse,
          },
        },
      },
      "/api/spreads": {
        get: {
          tags: ["Spreads"],
          summary: "List all :Spread definitions from Neo4j",
          security: sessionAuth,
          responses: {
            "200": {
              description: "Spread list",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      spreads: { type: "array", items: { $ref: "#/components/schemas/Spread" } },
                    },
                  },
                },
              },
            },
            "401": unauthorized,
          },
        },
        post: {
          tags: ["Spreads"],
          summary: "Create a new :Spread definition (admin only)",
          security: sessionAuth,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["spreadType", "name"],
                  properties: {
                    spreadType: { type: "string" },
                    name: { type: "string" },
                    description: { type: "string" },
                    skillId: { type: ["string", "null"], description: "Valid spread skill ID or null." },
                    positionNames: { type: "array", items: { type: "string" } },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Created spread" },
            "400": errorResponse,
            "401": unauthorized,
            "403": forbidden,
            "409": errorResponse,
          },
        },
      },
      "/api/spreads/{spreadType}": {
        put: {
          tags: ["Spreads"],
          summary: "Update a :Spread definition and skillId binding (admin only)",
          security: sessionAuth,
          parameters: [{ name: "spreadType", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    name: { type: "string" },
                    description: { type: "string" },
                    skillId: { type: ["string", "null"], description: "Valid spread skill ID or null to clear." },
                    positionNames: {
                      type: "array",
                      items: { type: "string" },
                      description: "Only applied when spread structure is not locked.",
                    },
                  },
                },
              },
            },
          },
          responses: {
            "200": { description: "Updated spread" },
            "400": errorResponse,
            "401": unauthorized,
            "403": forbidden,
            "404": errorResponse,
          },
        },
      },
      "/api/readings": {
        get: {
          tags: ["Readings"],
          summary: "Proxy reading list from readings-webhook scoped to current user",
          security: sessionAuth,
          responses: {
            "200": { description: "List of readings" },
            "401": unauthorized,
            "503": errorResponse,
          },
        },
      },
      "/api/readings/{id}": {
        get: {
          tags: ["Readings"],
          summary: "Proxy reading detail from readings-webhook",
          security: sessionAuth,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: {
            "200": { description: "Reading detail" },
            "401": unauthorized,
            "503": errorResponse,
          },
        },
      },
      "/api/readings/{id}/annotations": {
        get: {
          tags: ["Readings"],
          summary: "Get user notes and saved insights for a reading",
          security: sessionAuth,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Annotations object" }, "401": unauthorized },
        },
      },
      "/api/readings/{id}/note": {
        put: {
          tags: ["Readings"],
          summary: "Create or update user note on a reading",
          security: sessionAuth,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
              },
            },
          },
          responses: { "200": { description: "Saved" }, "400": errorResponse, "401": unauthorized },
        },
        delete: {
          tags: ["Readings"],
          summary: "Delete user note on a reading",
          security: sessionAuth,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": { description: "Deleted" }, "401": unauthorized },
        },
      },
      "/api/readings/{id}/insights/saved": {
        post: {
          tags: ["Readings"],
          summary: "Save a card or Oracle insight for a reading",
          security: sessionAuth,
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["cardId", "text"],
                  properties: {
                    cardId: { type: "string" },
                    text: { type: "string" },
                    summary: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Saved" }, "400": errorResponse, "401": unauthorized },
        },
        delete: {
          tags: ["Readings"],
          summary: "Remove a saved insight for a reading",
          security: sessionAuth,
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "string" } },
            { name: "cardId", in: "query", required: false, schema: { type: "string" } },
          ],
          responses: { "200": { description: "Removed" }, "400": errorResponse, "401": unauthorized },
        },
      },
      "/api/graph/card-meaning": {
        get: {
          tags: ["Graph"],
          summary: "Canonical card meaning and keywords from Neo4j",
          security: sessionAuth,
          parameters: [{ name: "name", in: "query", required: true, schema: { type: "string" } }],
          responses: {
            "200": {
              description: "Card meaning and keywords",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    properties: {
                      meaning: { type: ["string", "null"] },
                      keywords: { type: "array", items: { type: "string" } },
                    },
                  },
                },
              },
            },
            "400": errorResponse,
            "401": unauthorized,
          },
        },
      },
      "/api/graph/context": {
        post: {
          tags: ["Graph"],
          summary: "Proxy correspondence context search from neo4j.dubtown-server.us",
          security: sessionAuth,
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    query: { type: "string" },
                    cardName: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Graph context text payload" }, "401": unauthorized },
        },
      },
      "/api/upload-cards": {
        post: {
          tags: ["Assets"],
          summary: "Upload custom deck card images (up to 100 files)",
          security: sessionAuth,
          requestBody: {
            content: {
              "multipart/form-data": {
                schema: {
                  type: "object",
                  properties: {
                    cards: { type: "array", items: { type: "string", format: "binary" } },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Upload succeeded" }, "400": errorResponse, "401": unauthorized },
        },
      },
      "/api/onboarding/complete": {
        post: {
          tags: ["User"],
          summary: "Complete user onboarding preferences",
          security: sessionAuth,
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    lens: { type: "string", enum: ["archetypal", "mystical"] },
                    displayName: { type: "string" },
                    birthDate: { type: "string" },
                    birthTime: { type: "string" },
                    birthPlace: { type: "string" },
                  },
                },
              },
            },
          },
          responses: { "200": { description: "Onboarding persisted" }, "401": unauthorized },
        },
      },
      "/api/trend-insight": {
        get: {
          tags: ["User"],
          summary: "Get saved trend insight for the current user",
          security: sessionAuth,
          responses: { "200": { description: "Saved trend insight" }, "401": unauthorized },
        },
        put: {
          tags: ["User"],
          summary: "Save trend insight for the current user",
          security: sessionAuth,
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
              },
            },
          },
          responses: { "200": { description: "Saved" }, "400": errorResponse, "401": unauthorized },
        },
      },
    },
  };
}

export function renderSwaggerDocsHtml(): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Arcanum Dashboard API — Docs</title>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css" />
    <style>
      body { margin: 0; background: #fafafa; }
    </style>
  </head>
  <body>
    <div id="swagger-ui"></div>
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>
      window.ui = SwaggerUIBundle({
        url: "/openapi.json",
        dom_id: "#swagger-ui",
        deepLinking: true,
        presets: [SwaggerUIBundle.presets.apis],
        layout: "BaseLayout",
      });
    </script>
  </body>
</html>`;
}
