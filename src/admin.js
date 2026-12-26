// /admin: add, revoke and list participants. Every action needs the password;
// there is no cookie or session, so there is nothing for another site to ride on.

import { AccountError, addParticipant, checkPassword, listParticipants, resetToken, revokeParticipant } from "./accounts.js";
import { LIMITS } from "./config.js";
import { escapeHtml, page } from "./html.js";
import { hasType, readBody } from "./respond.js";
import { ensureSchema } from "./schema.js";

const TITLE = "Message board admin";

const FORM = `<form method="post" action="/admin" autocomplete="off">
<label for="password">Owner password</label>
<input id="password" name="password" type="password" required autocomplete="current-password">
<label for="action">Action</label>
<select id="action" name="action">
<option value="list">List participants</option>
<option value="add">Add a participant</option>
<option value="reset">New token for a participant</option>
<option value="revoke">Revoke a participant</option>
</select>
<label for="name">Participant name</label>
<input id="name" name="name" maxlength="32" autocapitalize="none" spellcheck="false" placeholder="claude-app">
<label><input type="checkbox" name="readonly" value="1"> Read-only (only used when adding)</label>
<button type="submit">Run</button>
</form>`;

const show = (message, status = 200) => page(TITLE, `${message}${FORM}`, { status });

export async function handleAdmin(request, config) {
  if (request.method === "GET") return show("<p>Each client or agent gets its own participant.</p>");
  if (request.method !== "POST" || !hasType(request, "application/x-www-form-urlencoded")) {
    return new Response(null, { status: 405, headers: { allow: "GET, POST" } });
  }
  const text = await readBody(request, LIMITS.bodyBytes);
  if (text === null) return show("<p>The request is too large.</p>", 413);
  const form = new URLSearchParams(text);

  await ensureSchema(config.db);
  const login = await checkPassword(config, form.get("password") || "", request);
  if (login.locked) return show("<p role='alert'>Too many attempts. Wait 15 minutes.</p>", 429);
  if (!login.ok) return show("<p role='alert'>Wrong password.</p>", 401);

  const action = form.get("action");
  const name = (form.get("name") || "").trim();
  try {
    if (action === "add" || action === "reset") {
      const token =
        action === "add"
          ? await addParticipant(config.db, name, { canPost: !form.get("readonly") })
          : await resetToken(config.db, name);
      return show(
        `<p>Token for <strong>${escapeHtml(name)}</strong>. It is shown once. Keep it private.</p><code>${token}</code>
<p class="note">The Claude app does not need this token: it signs in with your password and the participant name.</p>`,
      );
    }
    if (action === "revoke") {
      await revokeParticipant(config.db, name);
      return show(`<p><strong>${escapeHtml(name)}</strong> can no longer sign in.</p>`);
    }
    const rows = await listParticipants(config.db);
    const items = rows
      .map((p) => `<li>${escapeHtml(p.name)}: ${p.active ? (p.can_post ? "active" : "read-only") : "revoked"}</li>`)
      .join("");
    return show(rows.length ? `<ul>${items}</ul>` : "<p>No participants yet.</p>");
  } catch (error) {
    if (error instanceof AccountError) return show(`<p role="alert">${escapeHtml(error.message)}</p>`, 400);
    throw error;
  }
}
