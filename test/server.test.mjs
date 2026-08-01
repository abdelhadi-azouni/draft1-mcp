// Tests run against the compiled output (dist/) with a mocked fetch.
// `npm test` builds first, then runs `node --test test/`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, FORMATS } from "../dist/server.js";

const SAMPLE = {
  id: "dgm_42",
  xml: '<mxfile><diagram><mxGraphModel><root><mxCell id="0"/><mxCell id="1"/><mxCell id="2" value="api"/></root></mxGraphModel></diagram></mxfile>',
  shareUrl: "https://app.draft1.ai/d/abc123",
  pngUrl: null,
};

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function recordingFetch(respond) {
  const calls = [];
  const impl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return respond(String(url), init);
  };
  impl.calls = calls;
  return impl;
}

async function connectedClient(fetchImpl) {
  const server = createServer({
    apiKey: "test-key-123",
    apiUrl: "https://api.example.test",
    fetchImpl,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

test("exposes generate_diagram and edit_diagram with the expected schemas", async () => {
  const client = await connectedClient(recordingFetch(() => jsonResponse(SAMPLE)));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["edit_diagram", "generate_diagram"]);

  const gen = tools.find((t) => t.name === "generate_diagram");
  assert.equal(gen.inputSchema.type, "object");
  assert.ok(gen.inputSchema.properties.prompt, "generate_diagram has a prompt property");
  assert.deepEqual(gen.inputSchema.required, ["prompt"]);
  assert.deepEqual(gen.inputSchema.properties.format.enum, [...FORMATS]);

  const edit = tools.find((t) => t.name === "edit_diagram");
  assert.deepEqual([...edit.inputSchema.required].sort(), ["diagram_id", "instruction"]);
  assert.ok(edit.inputSchema.properties.instruction);
  await client.close();
});

test("generate_diagram happy path: POST /api/v1/diagrams with X-API-Key", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(SAMPLE));
  const client = await connectedClient(fetchImpl);

  const result = await client.callTool({
    name: "generate_diagram",
    arguments: { prompt: "an api behind a load balancer with a postgres db", format: "terraform" },
  });

  assert.ok(!result.isError, "tool call should succeed");
  const text = result.content[0].text;
  assert.match(text, /created/i);
  assert.ok(text.includes(SAMPLE.shareUrl), "reports the share URL");
  assert.ok(text.includes(SAMPLE.id), "reports the diagram id");
  assert.ok(text.includes("edit_diagram"), "tells the caller how to iterate");
  assert.match(text, /3 element/, "summarizes the XML (3 mxCells)");

  assert.equal(fetchImpl.calls.length, 1);
  const call = fetchImpl.calls[0];
  assert.equal(call.url, "https://api.example.test/api/v1/diagrams");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers["X-API-Key"], "test-key-123");
  assert.deepEqual(JSON.parse(call.init.body), {
    prompt: "an api behind a load balancer with a postgres db",
    format: "terraform",
  });
  await client.close();
});

test("generate_diagram defaults format to auto", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse(SAMPLE));
  const client = await connectedClient(fetchImpl);
  await client.callTool({ name: "generate_diagram", arguments: { prompt: "two services" } });
  assert.equal(JSON.parse(fetchImpl.calls[0].init.body).format, "auto");
  await client.close();
});

test("edit_diagram happy path: PATCH /api/v1/diagrams/:id", async () => {
  const png = "https://cdn.draft1.ai/d/abc123.png";
  const fetchImpl = recordingFetch(() => jsonResponse({ ...SAMPLE, pngUrl: png }));
  const client = await connectedClient(fetchImpl);

  const result = await client.callTool({
    name: "edit_diagram",
    arguments: { diagram_id: "dgm_42", instruction: "add a redis cache between api and db" },
  });

  assert.ok(!result.isError);
  const text = result.content[0].text;
  assert.match(text, /updated/i);
  assert.ok(text.includes(SAMPLE.shareUrl));
  assert.ok(text.includes(png), "reports the PNG url when present");

  const call = fetchImpl.calls[0];
  assert.equal(call.url, "https://api.example.test/api/v1/diagrams/dgm_42");
  assert.equal(call.init.method, "PATCH");
  assert.equal(call.init.headers["X-API-Key"], "test-key-123");
  assert.deepEqual(JSON.parse(call.init.body), {
    instruction: "add a redis cache between api and db",
  });
  await client.close();
});

test("out of credits (402) surfaces as a tool error, not a crash", async () => {
  const fetchImpl = recordingFetch(() =>
    jsonResponse({ error: "You are out of credits." }, 402),
  );
  const client = await connectedClient(fetchImpl);
  const result = await client.callTool({
    name: "generate_diagram",
    arguments: { prompt: "x" },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /402/);
  assert.match(result.content[0].text, /credit/i);
  assert.ok(result.content[0].text.includes("You are out of credits."));
  await client.close();
});

test("bad key (401) surfaces as a tool error pointing at DRAFT1_API_KEY", async () => {
  const fetchImpl = recordingFetch(() => jsonResponse({ error: "Invalid API key" }, 401));
  const client = await connectedClient(fetchImpl);
  const result = await client.callTool({
    name: "edit_diagram",
    arguments: { diagram_id: "dgm_42", instruction: "rename the db" },
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /401/);
  assert.match(result.content[0].text, /DRAFT1_API_KEY/);
  await client.close();
});
