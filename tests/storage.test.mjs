// Encryption, expiry and write counts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { setup } from "./helpers.mjs";

const DAY = 86_400_000;

async function pair(extra) {
  const board = setup(extra);
  const a = await board.add("alpha");
  const b = await board.add("beta");
  const send = (body, token = a) => board.api(token, "POST", "/api/messages", body);
  const all = async () => (await board.api(b, "GET", "/api/messages?unread=false")).body.messages;
  const count = (table) => board.db.sqlite.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { board, a, b, send, all, count };
}

test("each message has its own nonce and round-trips", async () => {
  const { board, send, all } = await pair();
  await send({ text: "same ✓" });
  await send({ text: "same ✓" });
  const rows = board.db.sqlite.prepare("SELECT iv, body FROM messages").all();
  assert.notEqual(rows[0].iv, rows[1].iv);
  assert.notEqual(rows[0].body, rows[1].body);
  assert.deepEqual((await all()).map((m) => m.text), ["same ✓", "same ✓"]);
});

test("a wrong key or an altered row does not decrypt", async () => {
  const { board, send, all } = await pair();
  await send({ text: "one" });
  await send({ text: "two" });
  const sql = board.db.sqlite;
  // Two posts can share a millisecond; make the rows' authenticated fields differ.
  sql.exec("UPDATE messages SET created_at = created_at + 1000 WHERE id = 2");
  sql.exec("UPDATE messages SET sender = 'beta' WHERE id = 1");
  sql.exec("UPDATE messages SET body = (SELECT body FROM messages WHERE id = 1), iv = (SELECT iv FROM messages WHERE id = 1) WHERE id = 2");
  assert.deepEqual((await all()).map((m) => m.text), ["[could not be decrypted]", "[could not be decrypted]"]);
  sql.exec("DELETE FROM messages");
  await send({ text: "three" });
  board.env.ENCRYPTION_KEY = randomBytes(32).toString("base64");
  assert.equal((await all())[0].text, "[could not be decrypted]");
});

test("messages disappear after 30 days, with their read marks, and ids are not reused", async (t) => {
  const { board, b, send, all, count } = await pair();
  const first = (await send({ text: "old" })).body.id;
  await board.api(b, "POST", "/api/read", { ids: [first] });
  assert.equal(count("reads"), 1);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 30 * DAY + 1000 });
  assert.deepEqual(await all(), []);
  assert.equal(count("messages"), 0);
  assert.equal(count("reads"), 0);
  assert.ok((await send({ text: "new" })).body.id > first);
});

test("the retention period is configurable and an expired message cannot be read or replied to", async (t) => {
  const { board, b, send } = await pair({ RETENTION_DAYS: "2" });
  const id = (await send({ text: "short-lived" })).body.id;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 2 * DAY + 1000 });
  assert.deepEqual((await board.api(b, "POST", "/api/read", { ids: [id] })).body.messages, []);
  assert.equal((await send({ text: "late", reply_to: id }, b)).status, 404);
});

test("checking the board writes nothing", async () => {
  const { board, a, b, send } = await pair();
  const id = (await send({ text: "x" })).body.id;
  await board.api(b, "POST", "/api/read", { ids: [id] });
  const before = board.db.written();
  for (let i = 0; i < 3; i += 1) {
    await board.api(b, "GET", "/api/messages");
    await board.api(b, "GET", "/api/messages?unread=false");
    await board.api(b, "GET", "/api/me");
    await board.api(b, "POST", "/api/read", { ids: [id] });
    await board.api(a, "POST", "/api/read", { ids: [id] });
    await board.tool(b, "list");
    await board.rpc(b, "initialize");
    await board.rpc(b, "tools/list");
  }
  assert.equal(board.db.written(), before);
  assert.ok(!board.db.log.slice(-8).some((e) => /^\s*(DELETE|UPDATE|INSERT|CREATE)/i.test(e.sql)));
});

test("a post changes one row and a first read one row per message", async () => {
  const { board, b, send } = await pair();
  let before = board.db.written();
  const id = (await send({ text: "x" })).body.id;
  assert.equal(board.db.written() - before, 1);
  before = board.db.written();
  await board.api(b, "POST", "/api/read", { ids: [id] });
  assert.equal(board.db.written() - before, 1);
});

test("unauthenticated requests cannot make the database write", async () => {
  const { board } = await pair();
  const before = board.db.written();
  await board.api(null, "GET", "/api/messages");
  await board.api("mbp_wrong", "POST", "/api/messages", { text: "x" });
  await board.form("/oauth/token", { grant_type: "authorization_code", code: "nope", client_id: "x" });
  await board.form("/oauth/token", { grant_type: "refresh_token", refresh_token: "nope", client_id: "x" });
  await board.call("/admin");
  assert.equal(board.db.written(), before);
});

test("a fresh database answers with a setup hint", async () => {
  const board = setup();
  const response = await board.api("mbp_x", "GET", "/api/me");
  assert.equal(response.status, 503);
  assert.equal(response.body.error, "not_set_up");
});

test("the board keeps the newest 1000 messages", async () => {
  const { board, b, send, count } = await pair();
  const insert = board.db.sqlite.prepare("INSERT INTO messages (sender, created_at, iv, body) VALUES ('old', ?, 'x', 'x')");
  for (let i = 0; i < 1000; i += 1) insert.run(Date.now());
  board.db.sqlite.exec("INSERT INTO reads VALUES (99, 1)");
  const id = (await send({ text: "one more" })).body.id;
  assert.equal(id, 1001);
  assert.equal(count("messages"), 1000);
  assert.equal(count("reads"), 0);
  await board.api(b, "POST", "/api/read", { ids: [id] });
});

test("limits and cleanup use an index or a key range, not a table scan", async () => {
  const { board } = await pair();
  const plan = (sql) => board.db.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join(" ");
  assert.match(plan("SELECT COUNT(*) FROM messages WHERE sender = 'a' AND created_at > 1"), /messages_by_sender/);
  assert.match(plan("DELETE FROM reads WHERE message_id < 5"), /SEARCH/);
  assert.match(plan("DELETE FROM messages WHERE id < 5"), /SEARCH/);
});
