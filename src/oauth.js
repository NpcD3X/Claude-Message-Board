// OAuth 2.0 authorization code flow with PKCE, for Claude's connectors.
// https://claude.com/docs/connectors/building/authentication
//
// Registration is stateless: the only protection a client id would add is
// already given by the fixed redirect allow-list, so nothing is stored.

import { checkPassword, findParticipant } from "./accounts.js";
import { LIMITS } from "./config.js";
import { randomToken, secretEquals, sha256 } from "./crypto.js";
import { escapeHtml, page } from "./html.js";
import { hasType, json, readBody } from "./respond.js";
import { ensureSchema } from "./schema.js";

export const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const FORM_ACTION = "'self' https://claude.ai http://localhost:* http://127.0.0.1:*";

/** Claude's hosted callback, or a loopback /callback on any port (Claude Code). */
export function isAllowedRedirect(uri) {
  if (typeof uri !== "string" || uri.length > 512) return false;
  if (uri === CLAUDE_REDIRECT) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/callback$/.test(uri) && URL.canParse(uri);
}

const oauthError = (error, description, status = 400) => json({ error, error_description: description }, status);

export function protectedResource(origin) {
  return { resource: `${origin}/mcp`, authorization_servers: [origin], bearer_methods_supported: ["header"] };
}

export function authorizationServer(origin) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  };
}

export async function handleRegister(request) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  const text = await readBody(request, LIMITS.bodyBytes);
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(isAllowedRedirect)) {
    return oauthError("invalid_redirect_uri", `Only ${CLAUDE_REDIRECT} and loopback /callback URIs are allowed.`);
  }
  return json(
    {
      client_id: randomToken("mbc_"),
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

const FIELDS = ["client_id", "redirect_uri", "response_type", "code_challenge", "code_challenge_method", "state"];
const readParams = (source) => Object.fromEntries(FIELDS.map((f) => [f, source.get(f) || ""]));

function invalidReason(p) {
  if (!p.client_id || p.client_id.length > 512) return "Unknown client.";
  if (!isAllowedRedirect(p.redirect_uri)) return "This redirect address is not allowed.";
  if (p.response_type !== "code") return "Only response_type=code is supported.";
  if (p.code_challenge_method !== "S256") return "PKCE with S256 is required.";
  if (!/^[A-Za-z0-9_-]{43}$/.test(p.code_challenge)) return "The code challenge is invalid.";
  if (p.state.length > 1024) return "state is too long.";
  return null;
}

const problem = (message) =>
  page("Sign-in problem", `<p>${escapeHtml(message)}</p><p>Close this tab and start again from Claude.</p>`, {
    status: 400,
  });

function loginPage(params, { error = "", status = 200 } = {}) {
  const url = new URL(params.redirect_uri);
  const hidden = FIELDS.map((f) => `<input type="hidden" name="${f}" value="${escapeHtml(params[f])}">`).join("");
  const warning =
    "<p><strong>Continue only if you just started connecting from your own Claude.</strong> If someone sent you this link, close it.</p>" +
    (url.protocol === "http:" ? "<p>This sends access to a program on your own computer.</p>" : "");
  return page(
    "Connect to your message board",
    `<p>After signing in you return to <strong>${escapeHtml(url.host)}</strong>.</p>${warning}
${error ? `<p role="alert">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">${hidden}
<label for="name">Participant name</label>
<input id="name" name="name" required maxlength="32" autocapitalize="none" spellcheck="false">
<label for="password">Owner password</label>
<input id="password" name="password" type="password" required autocomplete="current-password">
<button type="submit">Sign in</button></form>`,
    { status, formAction: FORM_ACTION },
  );
}

async function authorizePost(request, config) {
  if (!hasType(request, "application/x-www-form-urlencoded")) return problem("Unexpected request.");
  const text = await readBody(request, LIMITS.bodyBytes);
  if (text === null) return problem("The request is too large.");
  const form = new URLSearchParams(text);
  const params = readParams(form);
  const invalid = invalidReason(params);
  if (invalid) return problem(invalid);

  await ensureSchema(config.db);
  const login = await checkPassword(config, form.get("password") || "", request);
  if (login.locked) return loginPage(params, { error: "Too many attempts. Wait 15 minutes.", status: 429 });
  if (!login.ok) return loginPage(params, { error: "Wrong password.", status: 401 });

  const participant = await findParticipant(config.db, (form.get("name") || "").trim());
  if (!participant?.token_hash) {
    return loginPage(params, { error: "No such participant. Add it on /admin first.", status: 400 });
  }

  const code = randomToken();
  const now = Date.now();
  await config.db.batch([
    config.db.prepare("DELETE FROM codes WHERE expires_at < ?").bind(now),
    config.db
      .prepare("INSERT INTO codes (hash, participant_id, client_id, redirect_uri, challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(await sha256(code), participant.id, params.client_id, params.redirect_uri, params.code_challenge, now + LIMITS.codeTtlMs),
  ]);
  const target = new URL(params.redirect_uri);
  target.searchParams.set("code", code);
  if (params.state) target.searchParams.set("state", params.state);
  return new Response(null, { status: 303, headers: { location: target.toString(), "cache-control": "no-store" } });
}

export async function handleAuthorize(request, config) {
  if (request.method === "POST") return authorizePost(request, config);
  if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  const params = readParams(new URL(request.url).searchParams);
  const invalid = invalidReason(params);
  return invalid ? problem(invalid) : loginPage(params);
}

const newPair = async (now) => {
  const access = randomToken("mba_");
  const refresh = randomToken("mbr_");
  return {
    values: [await sha256(access), now + LIMITS.accessTtlMs, await sha256(refresh), now + LIMITS.refreshTtlMs],
    response: {
      access_token: access,
      token_type: "Bearer",
      expires_in: LIMITS.accessTtlMs / 1000,
      refresh_token: refresh,
    },
  };
};

const badGrant = () => oauthError("invalid_grant", "The code or refresh token is invalid or expired.");

async function exchangeCode(config, form) {
  const code = form.get("code") || "";
  const verifier = form.get("code_verifier") || "";
  if (!code) return badGrant();
  // Single use: deleted and returned in one statement, whatever happens next.
  const record = await config.db.prepare("DELETE FROM codes WHERE hash = ? RETURNING *").bind(await sha256(code)).first();
  const now = Date.now();
  if (
    !record ||
    record.expires_at <= now ||
    record.client_id !== form.get("client_id") ||
    record.redirect_uri !== form.get("redirect_uri") ||
    !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
    !(await secretEquals(await sha256(verifier), record.challenge))
  ) {
    return badGrant();
  }
  const pair = await newPair(now);
  await config.db.batch([
    config.db.prepare("DELETE FROM sessions WHERE refresh_expires < ?").bind(now),
    config.db
      .prepare(
        "INSERT INTO sessions (participant_id, client_id, access_hash, access_expires, refresh_hash, refresh_expires) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(record.participant_id, record.client_id, ...pair.values),
  ]);
  return json(pair.response);
}

async function refreshSession(config, form) {
  const token = form.get("refresh_token") || "";
  if (!token) return badGrant();
  const now = Date.now();
  const hash = await sha256(token);
  const clientId = form.get("client_id") || "";
  const pair = await newPair(now);
  // Rotation in one statement: of two uses of the same token only one succeeds.
  const row = await config.db
    .prepare(
      `UPDATE sessions SET access_hash = ?, access_expires = ?, refresh_hash = ?, refresh_expires = ?,
              previous_hash = refresh_hash, rotated_at = ?
        WHERE refresh_hash = ? AND client_id = ? AND refresh_expires > ? AND rotated_at <= ? RETURNING id`,
    )
    .bind(...pair.values, now, hash, clientId, now, now - LIMITS.refreshGapMs)
    .first();
  if (row) return json(pair.response);

  const current = await config.db.prepare("SELECT rotated_at FROM sessions WHERE refresh_hash = ?").bind(hash).first();
  if (current && current.rotated_at > now - LIMITS.refreshGapMs) {
    return oauthError("temporarily_unavailable", "Refreshed a moment ago. Try again in a minute.", 429);
  }
  // A token that was already replaced, used again later, means two holders:
  // end the sign-in. Soon after rotation it is more likely a network retry.
  await config.db
    .prepare("DELETE FROM sessions WHERE previous_hash = ? AND rotated_at <= ?")
    .bind(hash, now - LIMITS.refreshGapMs)
    .run();
  return badGrant();
}

export async function handleToken(request, config) {
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
  if (!hasType(request, "application/x-www-form-urlencoded")) {
    return oauthError("invalid_request", "Use application/x-www-form-urlencoded.");
  }
  const text = await readBody(request, LIMITS.bodyBytes);
  if (text === null) return oauthError("invalid_request", "The request is too large.", 413);
  const form = new URLSearchParams(text);
  const grant = form.get("grant_type");
  if (grant === "authorization_code") return exchangeCode(config, form);
  if (grant === "refresh_token") return refreshSession(config, form);
  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}
