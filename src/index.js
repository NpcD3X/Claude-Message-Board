import { authenticate } from "./accounts.js";
import { handleAdmin } from "./admin.js";
import { handleApi } from "./api.js";
import { ConfigError, LIMITS, loadConfig } from "./config.js";
import { handleRpc, PROTOCOL_VERSIONS } from "./mcp.js";
import { authorizationServer, handleAuthorize, handleRegister, handleToken, protectedResource } from "./oauth.js";
import { hasType, json, readBody } from "./respond.js";

async function handleMcp(request, config, me) {
  if (request.method !== "POST") return json({ error: "method_not_allowed" }, 405, { allow: "POST" });
  // Clients send the negotiated version; older ones send none or 2025-03-26.
  const version = request.headers.get("mcp-protocol-version");
  if (version && version !== "2025-03-26" && !PROTOCOL_VERSIONS.includes(version)) {
    return json({ error: "unsupported_protocol_version" }, 400);
  }
  if (!hasType(request, "application/json")) return json({ error: "unsupported_media_type" }, 415);
  const text = await readBody(request, LIMITS.bodyBytes);
  if (text === null) return json({ error: "request_too_large" }, 413);
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const reply = await handleRpc(message, config, me);
  return reply ? json(reply) : new Response(null, { status: 202 });
}

async function route(request, config) {
  const url = new URL(request.url);
  const { pathname, origin } = url;

  if (pathname === "/healthz") return json({ ok: true });
  if (pathname === "/.well-known/oauth-protected-resource" || pathname === "/.well-known/oauth-protected-resource/mcp") {
    return json(protectedResource(origin));
  }
  if (pathname === "/.well-known/oauth-authorization-server") return json(authorizationServer(origin));
  if (pathname === "/oauth/register") return handleRegister(request);
  if (pathname === "/oauth/authorize") return handleAuthorize(request, config);
  if (pathname === "/oauth/token") return handleToken(request, config);
  if (pathname === "/admin") return handleAdmin(request, config);

  if (pathname === "/mcp" || pathname.startsWith("/api/")) {
    const from = request.headers.get("origin");
    if (from && from !== origin) return json({ error: "forbidden_origin" }, 403);
    const me = await authenticate(config.db, request);
    if (!me) {
      return json({ error: "unauthorized" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      });
    }
    return pathname === "/mcp" ? handleMcp(request, config, me) : handleApi(request, url, config, me);
  }
  return json({ error: "not_found" }, 404);
}

export default {
  async fetch(request, env) {
    let config;
    try {
      config = loadConfig(env);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      return json({ error: "server_misconfigured", message: error.message }, 500);
    }
    const { protocol, hostname } = new URL(request.url);
    const local = hostname === "localhost" || hostname === "127.0.0.1";
    if (protocol !== "https:" && !local) return json({ error: "https_required" }, 403);
    try {
      const response = await route(request, config);
      if (protocol === "https:") response.headers.set("strict-transport-security", "max-age=31536000");
      return response;
    } catch (error) {
      if (/no such table/i.test(String(error?.message))) {
        return json({ error: "not_set_up", message: "Open /admin and add a participant first." }, 503);
      }
      // The message only: request data and secrets are never logged.
      console.error("request failed:", String(error?.message).slice(0, 200));
      return json({ error: "server_error" }, 500);
    }
  },
};
