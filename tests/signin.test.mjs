import assert from "node:assert/strict";
import test from "node:test";
import { authorizeFields, pkce, PASSWORD, REDIRECT, setup, signIn } from "./helpers.mjs";

test("discovery points Claude at the sign-in endpoints", async () => {
  const board = setup();
  const denied = await board.call("/mcp", { method: "POST" });
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get("www-authenticate"), /resource_metadata="https:\/\/board\.example\/\.well-known/);
  const resource = await (await board.call("/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(resource.resource, "https://board.example/mcp");
  const server = await (await board.call("/.well-known/oauth-authorization-server")).json();
  assert.deepEqual(server.code_challenge_methods_supported, ["S256"]);
});

test("registration allows only Claude and loopback redirects", async () => {
  const board = setup();
  const register = (uris) =>
    board.call("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: uris }) });
  for (const good of [REDIRECT, "http://localhost:3118/callback", "http://127.0.0.1/callback"]) {
    assert.equal((await register([good])).status, 201, good);
  }
  for (const bad of [
    "https://evil.example/callback",
    "http://localhost.evil.example/callback",
    "http://localhost@evil.example/callback",
    "http://localhost:999999/callback",
    "http://localhost/callback?x=1",
    "javascript:alert(1)",
    REDIRECT + "/x",
  ]) {
    assert.equal((await register([bad])).status, 400, bad);
  }
  assert.equal(board.db.log.length, 0, "registration must not touch the database");
});

test("sign-in gives tokens that act as the chosen participant", async () => {
  const board = setup();
  await board.add("claude-app");
  const session = await signIn(board, "claude-app");
  const me = await board.api(session.access_token, "GET", "/api/me");
  assert.equal(me.body.name, "claude-app");
});

test("the authorization code is single use and bound to PKCE, client and redirect", async () => {
  const board = setup();
  await board.add("claude-app");
  const session = await signIn(board, "claude-app");
  assert.equal((await board.form("/oauth/token", session.fields)).status, 400);

  for (const change of [{ code_verifier: "a".repeat(43) }, { client_id: "other" }, { redirect_uri: "http://localhost/callback" }]) {
    const { verifier, challenge } = pkce();
    const response = await board.form("/oauth/authorize", { ...authorizeFields(challenge), name: "claude-app", password: PASSWORD });
    const code = new URL(response.headers.get("location")).searchParams.get("code");
    const good = { grant_type: "authorization_code", client_id: "mbc_test", redirect_uri: REDIRECT, code, code_verifier: verifier };
    assert.equal((await board.form("/oauth/token", { ...good, ...change })).status, 400);
    assert.equal((await board.form("/oauth/token", good)).status, 400, "a failed try burns the code");
  }
});

test("an expired code is refused", async (t) => {
  const board = setup();
  await board.add("claude-app");
  const { verifier, challenge } = pkce();
  const response = await board.form("/oauth/authorize", { ...authorizeFields(challenge), name: "claude-app", password: PASSWORD });
  const code = new URL(response.headers.get("location")).searchParams.get("code");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 6 * 60_000 });
  const fields = { grant_type: "authorization_code", client_id: "mbc_test", redirect_uri: REDIRECT, code, code_verifier: verifier };
  assert.equal((await board.form("/oauth/token", fields)).status, 400);
});

const refresh = (board, token, client = "mbc_test") =>
  board.form("/oauth/token", { grant_type: "refresh_token", refresh_token: token, client_id: client });

test("refresh tokens rotate and the old pair stops working", async () => {
  const board = setup();
  await board.add("claude-app");
  const first = await signIn(board, "claude-app");
  assert.equal((await refresh(board, first.refresh_token, "other")).status, 400);
  const response = await refresh(board, first.refresh_token);
  assert.equal(response.status, 200);
  const second = await response.json();
  assert.equal((await board.api(first.access_token, "GET", "/api/me")).status, 401);
  assert.equal((await board.api(second.access_token, "GET", "/api/me")).status, 200);
  // Straight afterwards: a retry. Refused, but the sign-in survives.
  assert.equal((await refresh(board, first.refresh_token)).status, 400);
  assert.equal((await board.api(second.access_token, "GET", "/api/me")).status, 200);
  const before = board.db.written();
  assert.equal((await refresh(board, second.refresh_token)).status, 429, "rotation is at most once a minute");
  assert.equal(board.db.written(), before);
});

test("reusing a replaced refresh token later ends that sign-in", async (t) => {
  const board = setup();
  await board.add("claude-app");
  const first = await signIn(board, "claude-app");
  const second = await (await refresh(board, first.refresh_token)).json();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 120_000 });
  assert.equal((await refresh(board, first.refresh_token)).status, 400);
  assert.equal((await board.api(second.access_token, "GET", "/api/me")).status, 401);
  assert.equal((await refresh(board, second.refresh_token)).status, 400);
});

test("access tokens expire after a day", async (t) => {
  const board = setup();
  await board.add("claude-app");
  const session = await signIn(board, "claude-app");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 3600_000 });
  assert.equal((await board.api(session.access_token, "GET", "/api/me")).status, 401);
});

const from = (ip) => ({ "cf-connecting-ip": ip });
const guess = (board, password, ip) => board.form("/admin", { password, action: "list" }, from(ip));

test("one address cannot lock the owner out, and a locked address writes nothing", async (t) => {
  const board = setup();
  await board.add("claude-app");
  for (let i = 0; i < 5; i += 1) assert.equal((await guess(board, "wrong", "203.0.113.1")).status, 401);
  const before = board.db.written();
  for (let i = 0; i < 20; i += 1) assert.equal((await guess(board, PASSWORD, "203.0.113.1")).status, 429);
  assert.equal(board.db.written(), before);
  assert.equal((await guess(board, PASSWORD, "198.51.100.9")).status, 200);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 16 * 60_000 });
  assert.equal((await guess(board, PASSWORD, "203.0.113.1")).status, 200);
});

test("many addresses together stop at the total limit, then writing stops", async () => {
  const board = setup();
  await board.add("claude-app");
  for (let i = 0; i < 20; i += 1) assert.equal((await guess(board, "wrong", `203.0.113.${i}`)).status, 401);
  const before = board.db.written();
  for (let i = 20; i < 60; i += 1) assert.equal((await guess(board, PASSWORD, `203.0.113.${i}`)).status, 429);
  const { challenge } = pkce();
  const oauth = await board.form("/oauth/authorize", { ...authorizeFields(challenge), name: "claude-app", password: PASSWORD });
  assert.equal(oauth.status, 429);
  assert.equal(board.db.written(), before);
});

test("an IPv6 /64 counts as one address", async () => {
  const board = setup();
  for (let i = 1; i <= 5; i += 1) await guess(board, "wrong", `2001:db8:1:2::${i}`);
  assert.equal((await guess(board, PASSWORD, "2001:db8:1:2:ffff::9")).status, 429);
  assert.equal((await guess(board, PASSWORD, "2001:db8:1:3::1")).status, 200);
});

test("parallel guesses cannot exceed the limit", async () => {
  const board = setup();
  await board.add("claude-app");
  const responses = await Promise.all(Array.from({ length: 30 }, () => board.form("/admin", { password: "no", action: "list" })));
  assert.equal(responses.filter((r) => r.status === 401).length, 5);
  assert.equal(responses.filter((r) => r.status === 429).length, 25);
});

test("the sign-in page is escaped, locked down and warns for loopback", async () => {
  const board = setup();
  const { challenge } = pkce();
  const query = new URLSearchParams(authorizeFields(challenge, { state: '"><script>x</script>' }));
  const response = await board.call(`/oauth/authorize?${query}`);
  const html = await response.text();
  assert.ok(!html.includes("<script>"));
  assert.match(response.headers.get("content-security-policy"), /default-src 'none'/);
  assert.match(html, /your own Claude/);
  assert.ok(!html.includes("your own computer"));
  query.set("redirect_uri", "http://localhost:3118/callback");
  assert.match(await (await board.call(`/oauth/authorize?${query}`)).text(), /your own computer/);
  query.set("redirect_uri", "https://evil.example/");
  assert.equal((await board.call(`/oauth/authorize?${query}`)).status, 400);
  query.set("redirect_uri", REDIRECT);
  query.set("code_challenge_method", "plain");
  assert.equal((await board.call(`/oauth/authorize?${query}`)).status, 400);
});

test("missing or weak settings are reported by name, never by value", async () => {
  for (const extra of [{ OWNER_PASSWORD: "short-pw" }, { ENCRYPTION_KEY: "bm90IGxvbmcgZW5vdWdo" }, { ENCRYPTION_KEY: undefined }, { RETENTION_DAYS: "0" }]) {
    const response = await setup(extra).call("/healthz");
    assert.equal(response.status, 500);
    const text = await response.text();
    for (const value of Object.values(extra).filter((v) => v && v.length > 3)) assert.ok(!text.includes(value));
  }
});

test("plain HTTP is refused away from localhost, and HTTPS sets HSTS", async () => {
  const board = setup();
  const { default: worker } = await import("../src/index.js");
  assert.equal((await worker.fetch(new Request("http://board.example/healthz"), board.env)).status, 403);
  assert.equal((await worker.fetch(new Request("http://127.0.0.1:8787/healthz"), board.env)).status, 200);
  assert.match((await board.call("/healthz")).headers.get("strict-transport-security"), /max-age/);
});
