import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import worker from "../src/index.js";
import { createD1 } from "./d1.mjs";

export const ORIGIN = "https://board.example";
export const PASSWORD = "test-password-not-real";
export const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

export function setup(extra = {}) {
  const env = { DB: createD1(), OWNER_PASSWORD: PASSWORD, ENCRYPTION_KEY: randomBytes(32).toString("base64"), ...extra };
  const call = (path, init) => worker.fetch(new Request(ORIGIN + path, init), env);

  const form = (path, fields, headers = {}) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    });

  const admin = (action, name = "", more = {}) => form("/admin", { password: PASSWORD, action, name, ...more });

  async function add(name, more) {
    const response = await admin("add", name, more);
    const html = await response.text();
    assert.equal(response.status, 200, html);
    return html.match(/mbp_[A-Za-z0-9_-]{43}/)[0];
  }

  const api = async (token, method, path, body) => {
    const response = await call(path, {
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : null };
  };

  const rpc = (token, method, params, id = 1) => api(token, "POST", "/mcp", { jsonrpc: "2.0", id, method, params });
  const tool = async (token, name, args = {}) => (await rpc(token, "tools/call", { name, arguments: args })).body;

  return { env, db: env.DB, call, form, admin, add, api, rpc, tool };
}

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export function authorizeFields(challenge, more = {}) {
  return {
    client_id: "mbc_test",
    redirect_uri: REDIRECT,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    ...more,
  };
}

/** Full sign-in as the Claude app would do it. */
export async function signIn(board, name) {
  const { verifier, challenge } = pkce();
  const response = await board.form("/oauth/authorize", { ...authorizeFields(challenge), name, password: PASSWORD });
  assert.equal(response.status, 303, await response.clone().text());
  const code = new URL(response.headers.get("location")).searchParams.get("code");
  const fields = { grant_type: "authorization_code", client_id: "mbc_test", redirect_uri: REDIRECT, code, code_verifier: verifier };
  const token = await board.form("/oauth/token", fields);
  assert.equal(token.status, 200);
  return { ...(await token.json()), code, verifier, fields };
}
