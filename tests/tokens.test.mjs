import assert from "node:assert/strict";
import test from "node:test";
import { setup, signIn } from "./helpers.mjs";

const dump = (db) =>
  JSON.stringify(
    ["participants", "sessions", "codes", "messages"].map((t) => db.sqlite.prepare(`SELECT * FROM ${t}`).all()),
  );

test("tokens, codes and message text are never stored in clear", async () => {
  const board = setup();
  const token = await board.add("claude-app");
  const session = await signIn(board, "claude-app");
  await board.add("agent");
  await board.api(token, "POST", "/api/messages", { text: "very-findable-plaintext" });
  const stored = dump(board.db);
  for (const secret of [token, session.access_token, session.refresh_token, session.code, "very-findable-plaintext"]) {
    assert.ok(!stored.includes(secret));
  }
});

test("revoking ends the token and every sign-in; adding again gives a new token", async () => {
  const board = setup();
  const token = await board.add("claude-app");
  const session = await signIn(board, "claude-app");
  assert.equal((await board.admin("revoke", "claude-app")).status, 200);
  assert.equal((await board.api(token, "GET", "/api/me")).status, 401);
  assert.equal((await board.api(session.access_token, "GET", "/api/me")).status, 401);
  const refresh = { grant_type: "refresh_token", refresh_token: session.refresh_token, client_id: "mbc_test" };
  assert.equal((await board.form("/oauth/token", refresh)).status, 400);
  const next = await board.add("claude-app");
  assert.notEqual(next, token);
  assert.equal((await board.api(next, "GET", "/api/me")).status, 200);
});

test("a new token replaces the old one", async () => {
  const board = setup();
  const old = await board.add("agent");
  assert.equal((await board.admin("add", "agent")).status, 400, "add must not replace a live token");
  const html = await (await board.admin("reset", "agent")).text();
  const next = html.match(/mbp_[A-Za-z0-9_-]{43}/)[0];
  assert.equal((await board.api(old, "GET", "/api/me")).status, 401);
  assert.equal((await board.api(next, "GET", "/api/me")).status, 200);
});

test("revoking one participant leaves the others alone", async () => {
  const board = setup();
  const a = await board.add("a");
  const b = await board.add("b");
  await board.admin("revoke", "a");
  assert.equal((await board.api(a, "GET", "/api/me")).status, 401);
  assert.equal((await board.api(b, "GET", "/api/me")).status, 200);
});

test("admin needs the password and checks names", async () => {
  const board = setup();
  const refused = await board.form("/admin", { password: "wrong-password-here", action: "add", name: "x" });
  assert.equal(refused.status, 401);
  assert.ok(!(await refused.text()).includes("mbp_"));
  for (const name of ["", "Has Space", "<b>", "a".repeat(33), "-x"]) {
    assert.equal((await board.admin("add", name)).status, 400, name);
  }
});

test("bad or misplaced tokens are refused", async () => {
  const board = setup();
  const token = await board.add("a");
  assert.equal((await board.api("mbp_nope", "GET", "/api/me")).status, 401);
  assert.equal((await board.api(null, "GET", `/api/me?access_token=${token}`)).status, 401);
  const cross = await board.call("/api/me", { headers: { authorization: `Bearer ${token}`, origin: "https://evil.example" } });
  assert.equal(cross.status, 403);
});
