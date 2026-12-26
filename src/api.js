// Plain HTTP API for clients without MCP. Same rules as the MCP tools.

import { BoardError, list, post, read } from "./board.js";
import { LIMITS } from "./config.js";
import { hasType, json, readBody } from "./respond.js";

const number = (params, name, fallback) => (params.has(name) ? Number(params.get(name)) : fallback);

async function jsonBody(request) {
  if (!hasType(request, "application/json")) throw new BoardError("Use Content-Type: application/json.", 415);
  const text = await readBody(request, LIMITS.bodyBytes);
  if (text === null) throw new BoardError("The request is too large.", 413);
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch {
    // fall through
  }
  throw new BoardError("The body must be a JSON object.");
}

export async function handleApi(request, url, config, me) {
  const route = `${request.method} ${url.pathname}`;
  try {
    if (route === "GET /api/me") return json({ name: me.name, can_post: Boolean(me.can_post) });
    if (route === "GET /api/messages") {
      const q = url.searchParams;
      return json(
        await list(config, me, {
          unread: q.get("unread") !== "false",
          after: number(q, "after", null),
          limit: number(q, "limit", LIMITS.listDefault),
          full: true,
        }),
      );
    }
    if (route === "POST /api/messages") {
      const body = await jsonBody(request);
      return json(await post(config, me, { text: body.text, to: body.to, replyTo: body.reply_to }), 201);
    }
    if (route === "POST /api/read") return json(await read(config, me, (await jsonBody(request)).ids));
    return json({ error: "not_found" }, 404);
  } catch (error) {
    if (error instanceof BoardError) return json({ error: error.message }, error.status);
    throw error;
  }
}
