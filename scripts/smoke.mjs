// End-to-end check against a running board: admin, API, MCP and the sign-in flow.
// Use it only on a local or throwaway board: it adds participants and messages.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";

const base = process.env.BOARD_URL || "http://127.0.0.1:8787";
const password = process.env.OWNER_PASSWORD;
const run = randomBytes(3).toString("hex");

const form = (path, fields) => fetch(base + path, { method: "POST", body: new URLSearchParams(fields), redirect: "manual" });
const call = (token, path, body) =>
  fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });

assert.equal((await fetch(`${base}/healthz`)).status, 200);

async function add(name) {
  const response = await form("/admin", { password, action: "add", name });
  const html = await response.text();
  assert.equal(response.status, 200, html);
  return html.match(/mbp_[A-Za-z0-9_-]{43}/)[0];
}
const a = await add(`a-${run}`);
const b = await add(`b-${run}`);

const posted = await call(a, "/api/messages", { text: "smoke test", to: `b-${run}` });
assert.equal(posted.status, 201, await posted.clone().text());
const { id } = await posted.json();

const rpc = async (token, method, params) => (await call(token, "/mcp", { jsonrpc: "2.0", id: 1, method, params })).json();
assert.equal((await rpc(b, "tools/list")).result.tools.length, 4);
const read = await rpc(b, "tools/call", { name: "read", arguments: { ids: [id] } });
assert.match(read.result.content[0].text, /smoke test/);
const reply = await rpc(b, "tools/call", { name: "reply", arguments: { id, text: "got it" } });
assert.ok(!reply.result.isError);
const unread = await (await call(a, "/api/messages")).json();
assert.equal(unread.messages.at(-1).text, "got it");

const redirect = "http://127.0.0.1:9/callback";
const registered = await (
  await fetch(`${base}/oauth/register`, { method: "POST", body: JSON.stringify({ redirect_uris: [redirect] }) })
).json();
const verifier = randomBytes(32).toString("base64url");
const authorized = await form("/oauth/authorize", {
  client_id: registered.client_id,
  redirect_uri: redirect,
  response_type: "code",
  code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  code_challenge_method: "S256",
  name: `a-${run}`,
  password,
});
assert.equal(authorized.status, 303, await authorized.clone().text());
const code = new URL(authorized.headers.get("location")).searchParams.get("code");
const tokens = await (
  await form("/oauth/token", {
    grant_type: "authorization_code",
    client_id: registered.client_id,
    redirect_uri: redirect,
    code,
    code_verifier: verifier,
  })
).json();
const refreshed = await (
  await form("/oauth/token", { grant_type: "refresh_token", client_id: registered.client_id, refresh_token: tokens.refresh_token })
).json();
assert.equal((await (await call(refreshed.access_token, "/api/me")).json()).name, `a-${run}`);

for (const name of [`a-${run}`, `b-${run}`]) await form("/admin", { password, action: "revoke", name });
assert.equal((await call(a, "/api/me")).status, 401);
console.log("smoke test passed");
