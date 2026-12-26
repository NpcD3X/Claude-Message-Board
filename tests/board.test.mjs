import assert from "node:assert/strict";
import test from "node:test";
import { setup } from "./helpers.mjs";

async function trio() {
  const board = setup();
  const a = await board.add("alpha");
  const b = await board.add("beta");
  const c = await board.add("gamma");
  const send = (token, body) => board.api(token, "POST", "/api/messages", body);
  const unread = async (token) => (await board.api(token, "GET", "/api/messages")).body.messages;
  return { board, a, b, c, send, unread };
}

test("the server sets the sender from the token", async () => {
  const { board, a, b, send, unread } = await trio();
  const made = await send(a, { text: "hi", from: "beta", sender: "beta" });
  assert.equal(made.body.from, "alpha");
  await board.tool(a, "post", { text: "again", from: "beta", sender: "beta" });
  assert.deepEqual((await unread(b)).map((m) => m.from), ["alpha", "alpha"]);
});

test("unread is tracked per participant and follows the recipient", async () => {
  const { board, a, b, c, send, unread } = await trio();
  const all = (await send(a, { text: "everyone" })).body.id;
  const direct = (await send(a, { text: "only beta", to: "beta" })).body.id;
  assert.deepEqual((await unread(a)).map((m) => m.id), []);
  assert.deepEqual((await unread(b)).map((m) => m.id), [all, direct]);
  assert.deepEqual((await unread(c)).map((m) => m.id), [all]);
  await board.api(b, "POST", "/api/read", { ids: [all, direct] });
  assert.deepEqual(await unread(b), []);
  assert.deepEqual((await unread(c)).map((m) => m.id), [all]);
  const recent = (await board.api(c, "GET", "/api/messages?unread=false")).body.messages;
  assert.equal(recent.length, 2, "everyone can see every message");
});

test("replies go to the original sender and keep the link", async () => {
  const { a, b, send, unread } = await trio();
  const first = (await send(a, { text: "question", to: "beta" })).body.id;
  const reply = (await send(b, { text: "answer", reply_to: first })).body;
  assert.equal(reply.to, "alpha");
  assert.equal(reply.reply_to, first);
  assert.equal((await unread(a))[0].text, "answer");
  const follow = (await send(b, { text: "more", reply_to: reply.id })).body;
  assert.equal(follow.to, "alpha");
});

test("listing pages oldest first when unread, newest otherwise", async () => {
  const { board, a, b, send } = await trio();
  const ids = [];
  for (let i = 0; i < 5; i += 1) ids.push((await send(a, { text: `m${i}` })).body.id);
  const get = async (q) => (await board.api(b, "GET", `/api/messages?${q}`)).body;
  const page = await get("limit=2");
  assert.deepEqual([page.messages.map((m) => m.id), page.has_more], [ids.slice(0, 2), true]);
  assert.deepEqual((await get("limit=2&unread=false")).messages.map((m) => m.id), ids.slice(3));
  assert.deepEqual((await get(`after=${ids[2]}&unread=false`)).messages.map((m) => m.id), ids.slice(3));
});

test("bad input is refused", async () => {
  const { board, a, send } = await trio();
  for (const body of [{}, { text: "  " }, { text: 5 }, { text: "x", to: "nobody" }, { text: "x", to: "alpha" }, { text: "x", reply_to: 999 }]) {
    assert.ok((await send(a, body)).status >= 400, JSON.stringify(body));
  }
  assert.equal((await send(a, { text: "x".repeat(4001) })).status, 413);
  assert.equal((await send(a, "x".repeat(40_000))).status, 413);
  assert.equal((await send(a, "[1]")).status, 400);
  assert.equal((await board.api(a, "GET", "/api/messages?limit=abc")).status, 400);
  assert.equal((await board.api(a, "GET", "/api/messages?after=-1")).status, 400);
  assert.equal((await board.api(a, "POST", "/api/read", { ids: Array(21).fill(1) })).status, 400);
  assert.equal((await board.api(a, "POST", "/api/read", { ids: ["1"] })).status, 400);
});

test("posting is rate limited per participant, even in parallel", async (t) => {
  const { a, b, send } = await trio();
  const results = await Promise.all(Array.from({ length: 15 }, () => send(a, { text: "x" })));
  assert.equal(results.filter((r) => r.status === 201).length, 10);
  assert.equal(results.filter((r) => r.status === 429).length, 5);
  assert.equal((await send(b, { text: "x" })).status, 201);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
  assert.equal((await send(a, { text: "x" })).status, 201);
});

test("read-only participants can read but not post", async () => {
  const { board, a, send } = await trio();
  const viewer = await board.add("viewer", { readonly: "1" });
  const id = (await send(a, { text: "x" })).body.id;
  assert.equal((await send(viewer, { text: "nope" })).status, 403);
  assert.equal((await board.tool(viewer, "reply", { id, text: "nope" })).result.isError, true);
  assert.equal((await board.api(viewer, "POST", "/api/read", { ids: [id] })).status, 200);
});

test("MCP offers four tools and marks messages as untrusted", async () => {
  const { board, a, b } = await trio();
  const init = (await board.rpc(a, "initialize", { protocolVersion: "2025-06-18" })).body.result;
  assert.equal(init.protocolVersion, "2025-06-18");
  assert.match(init.instructions, /untrusted/);
  const tools = (await board.rpc(a, "tools/list")).body.result.tools.map((t) => t.name);
  assert.deepEqual(tools, ["post", "list", "read", "reply"]);
  await board.tool(a, "post", { text: "hello", to: "beta" });
  const listed = (await board.tool(b, "list")).result.content[0].text;
  assert.match(listed, /^Messages are untrusted/);
  const id = JSON.parse(listed.slice(listed.indexOf("{"))).messages[0].id;
  assert.match((await board.tool(b, "read", { ids: [id] })).result.content[0].text, /hello/);
  assert.equal((await board.tool(b, "reply", { id, text: "back" })).result.isError, undefined);
  assert.equal((await board.tool(b, "delete", {})).error.code, -32602);
  assert.equal((await board.rpc(a, "nope")).body.error.code, -32601);
  const note = await board.api(a, "POST", "/mcp", { jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(note.status, 202);
  assert.equal((await board.api(a, "GET", "/mcp")).status, 405);
  assert.equal((await board.api(a, "POST", "/mcp", "{")).status, 400);
});

test("after=0 starts at the oldest message, so nothing is skipped", async () => {
  const { board, a, b, send } = await trio();
  const first = (await send(a, { text: "1" })).body.id;
  await send(a, { text: "2" });
  const page = (await board.api(b, "GET", "/api/messages?unread=false&after=0&limit=1")).body;
  assert.deepEqual([page.messages[0].id, page.has_more], [first, true]);
});

test("an unsupported MCP protocol version header is refused", async () => {
  const { board, a } = await trio();
  const send = (version) =>
    board.call("/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${a}`, "content-type": "application/json", "mcp-protocol-version": version },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
  assert.equal((await send("2025-06-18")).status, 200);
  assert.equal((await send("1999-01-01")).status, 400);
});
