import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/** Input formats accepted by the draft1 API. */
export const FORMATS = [
  "auto",
  "terraform",
  "docker-compose",
  "kubernetes",
  "sql",
  "mermaid",
  "plantuml",
] as const;

export type Draft1Format = (typeof FORMATS)[number];

export const DEFAULT_API_URL = "https://api.app.draft1.ai";
export const VERSION = "0.1.0";

export interface Draft1Options {
  /** API key from app.draft1.ai (account settings). */
  apiKey: string;
  /** Base URL of the draft1 API. Defaults to https://api.app.draft1.ai */
  apiUrl?: string;
  /** Injectable fetch (used by tests). Defaults to globalThis.fetch. */
  fetchImpl?: typeof globalThis.fetch;
  /** Request timeout in ms. Diagram generation can take a while; default 120s. */
  timeoutMs?: number;
}

export interface Diagram {
  id: string;
  xml: string;
  shareUrl: string;
  pngUrl: string | null;
}

class Draft1ApiError extends Error {}

async function callApi(
  opts: Draft1Options,
  method: "POST" | "PATCH",
  path: string,
  body: Record<string, unknown>,
): Promise<Diagram> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const base = (opts.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, "");
  const url = `${base}${path}`;

  let res: Response;
  try {
    res = await fetchImpl(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": opts.apiKey,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Draft1ApiError(`Could not reach the draft1 API at ${url}: ${reason}`);
  }

  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 500);
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === "string") detail = parsed.error;
    } catch {
      /* body was not JSON; keep raw text */
    }
    if (res.status === 401) {
      throw new Draft1ApiError(
        `draft1 API rejected the API key (401): ${detail} - check DRAFT1_API_KEY. You can create a key at https://app.draft1.ai (account settings).`,
      );
    }
    if (res.status === 402) {
      throw new Draft1ApiError(
        `draft1 account is out of credits (402): ${detail} - top up or upgrade at https://app.draft1.ai.`,
      );
    }
    throw new Draft1ApiError(`draft1 API error (HTTP ${res.status}): ${detail}`);
  }

  let data: Partial<Diagram>;
  try {
    data = JSON.parse(text) as Partial<Diagram>;
  } catch {
    throw new Draft1ApiError(`draft1 API returned invalid JSON (HTTP ${res.status}).`);
  }
  if (
    typeof data.id !== "string" ||
    typeof data.xml !== "string" ||
    typeof data.shareUrl !== "string"
  ) {
    throw new Draft1ApiError("draft1 API response is missing id/xml/shareUrl fields.");
  }
  return {
    id: data.id,
    xml: data.xml,
    shareUrl: data.shareUrl,
    pngUrl: typeof data.pngUrl === "string" && data.pngUrl.length > 0 ? data.pngUrl : null,
  };
}

function describeDiagram(diagram: Diagram, verb: "created" | "updated"): string {
  const elements = (diagram.xml.match(/<mxCell[\s/>]/g) ?? []).length;
  const kb = (Buffer.byteLength(diagram.xml, "utf8") / 1024).toFixed(1);
  const lines = [
    `Diagram ${verb}.`,
    "",
    `- diagram_id: ${diagram.id}`,
    `- share URL: ${diagram.shareUrl}`,
  ];
  if (diagram.pngUrl) lines.push(`- PNG: ${diagram.pngUrl}`);
  lines.push(
    `- XML: draw.io (mxGraph) document, ${elements} element(s), ${kb} KB`,
    "",
    "To view or hand-edit the diagram, open the share URL in a browser - it loads in the draft1 editor (export to PNG/SVG/.drawio from there).",
    `To keep iterating, call the edit_diagram tool with diagram_id "${diagram.id}" and a plain-English instruction, e.g. "add a redis cache between the api and the db".`,
  );
  return lines.join("\n");
}

function toolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createServer(opts: Draft1Options): McpServer {
  const server = new McpServer(
    { name: "draft1-mcp", version: VERSION },
    {
      instructions:
        "draft1.ai turns text or code into draw.io-style diagrams. Call generate_diagram with a plain-English description or raw source (Terraform, docker-compose, Kubernetes manifests, SQL, Mermaid, PlantUML), then refine the result with edit_diagram using the returned diagram_id.",
    },
  );

  server.registerTool(
    "generate_diagram",
    {
      title: "Generate a diagram",
      description:
        "Generate a draw.io-style diagram with draft1.ai from a natural-language description or from source code (Terraform, docker-compose, Kubernetes, SQL, Mermaid, PlantUML). Returns a shareable URL plus a diagram_id for follow-up edits.",
      inputSchema: {
        prompt: z
          .string()
          .min(1)
          .describe(
            "What to diagram: a plain-English description (e.g. 'a web app with a load balancer, two app servers and a postgres db') or raw source code pasted verbatim.",
          ),
        format: z
          .enum(FORMATS)
          .optional()
          .describe('Type of the input. Defaults to "auto" (the API detects the input type).'),
      },
    },
    async ({ prompt, format }) => {
      try {
        const diagram = await callApi(opts, "POST", "/api/v1/diagrams", {
          prompt,
          format: format ?? "auto",
        });
        return {
          content: [{ type: "text" as const, text: describeDiagram(diagram, "created") }],
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "edit_diagram",
    {
      title: "Edit an existing diagram",
      description:
        "Apply a plain-English change to a diagram previously created with generate_diagram (e.g. 'add a redis cache between the api and the db'). Returns the updated share URL.",
      inputSchema: {
        diagram_id: z
          .string()
          .min(1)
          .describe("The diagram_id returned by generate_diagram (or a previous edit)."),
        instruction: z
          .string()
          .min(1)
          .describe("The change to apply, in plain English."),
      },
    },
    async ({ diagram_id, instruction }) => {
      try {
        const diagram = await callApi(
          opts,
          "PATCH",
          `/api/v1/diagrams/${encodeURIComponent(diagram_id)}`,
          { instruction },
        );
        return {
          content: [{ type: "text" as const, text: describeDiagram(diagram, "updated") }],
        };
      } catch (err) {
        return toolError(err);
      }
    },
  );

  return server;
}
