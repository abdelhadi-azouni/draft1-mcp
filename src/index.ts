#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, VERSION } from "./server.js";

const apiKey = process.env.DRAFT1_API_KEY;
if (!apiKey) {
  console.error(
    [
      "draft1-mcp: the DRAFT1_API_KEY environment variable is not set.",
      "Create an API key at https://app.draft1.ai (account settings), then configure it, e.g.:",
      "  claude mcp add draft1 --env DRAFT1_API_KEY=YOUR_KEY -- npx -y github:abdelhadi-azouni/draft1-mcp",
    ].join("\n"),
  );
  process.exit(1);
}

const server = createServer({
  apiKey,
  apiUrl: process.env.DRAFT1_API_URL || undefined,
});

await server.connect(new StdioServerTransport());
// stdout is reserved for the MCP protocol; log to stderr only.
console.error(`draft1-mcp ${VERSION} ready (stdio)`);
