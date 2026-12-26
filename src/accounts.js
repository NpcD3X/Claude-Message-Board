// Participants, bearer tokens and the password guess limit.

import { LIMITS } from "./config.js";
import { randomToken, secretEquals, sha256 } from "./crypto.js";

export const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export class AccountError extends Error {}

// Cloudflare sets CF-Connecting-IP itself. An IPv6 user usually holds a whole
// /64, so that is counted as one source.
export function sourceOf(request) {
  const ip = request.headers.get("cf-connecting-ip") || "local";
  if (!ip.includes(":")) return ip;
  const [head, tail] = ip.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const groups = [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return groups.slice(0, 4).join(":");
}

// Counts one attempt in a single statement. Returns null, writing nothing, when full.
const reserve = (db, key, limit, now) => {
  const cutoff = now - LIMITS.loginWindowMs;
  return db
    .prepare(
      `INSERT INTO login_limit (key, window_start, count) VALUES (?, ?, 1)
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN window_start <= ? THEN 1 ELSE count + 1 END,
         window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END
       WHERE count < ? OR window_start <= ?
       RETURNING count`,
    )
    .bind(key, now, cutoff, cutoff, limit, cutoff)
    .first();
};

/**
 * Checks the owner password. Attempts are limited for each source address, so
 * one address cannot lock the owner out, and in total, which bounds both
 * guessing and database writes. An attempt is counted before the comparison,
 * so parallel requests cannot exceed the limits.
 */
export async function checkPassword(config, candidate, request, now = Date.now()) {
  const cutoff = now - LIMITS.loginWindowMs;
  const total = await config.db.prepare("SELECT window_start, count FROM login_limit WHERE key = 'all'").first();
  if (total && total.window_start > cutoff && total.count >= LIMITS.loginAttemptsAll) return { ok: false, locked: true };
  const source = `ip:${await sha256(sourceOf(request))}`;
  if (!(await reserve(config.db, source, LIMITS.loginAttempts, now))) return { ok: false, locked: true };
  const slot = await reserve(config.db, "all", LIMITS.loginAttemptsAll, now);
  if (!slot) return { ok: false, locked: true };
  // Once a window, forget sources from earlier windows.
  if (slot.count === 1) await config.db.prepare("DELETE FROM login_limit WHERE window_start <= ?").bind(cutoff).run();
  if (!(await secretEquals(candidate, config.password))) return { ok: false, locked: false };
  await config.db.prepare("DELETE FROM login_limit WHERE key IN (?, 'all')").bind(source).run();
  return { ok: true, locked: false };
}

const requireName = (name) => {
  if (!NAME_PATTERN.test(name)) {
    throw new AccountError("Names use a-z, 0-9, _ and -, up to 32 characters.");
  }
};

export function findParticipant(db, name) {
  return db.prepare("SELECT id, name, token_hash, can_post FROM participants WHERE name = ?").bind(name).first();
}

export async function listParticipants(db) {
  const { results } = await db
    .prepare("SELECT name, can_post, token_hash IS NOT NULL AS active FROM participants ORDER BY name")
    .all();
  return results;
}

const signOut = (db, id) => [
  db.prepare("DELETE FROM sessions WHERE participant_id = ?").bind(id),
  db.prepare("DELETE FROM codes WHERE participant_id = ?").bind(id),
];

/** Adds a participant (or restores a revoked one) and returns its token once. */
export async function addParticipant(db, name, { canPost = true, now = Date.now() } = {}) {
  requireName(name);
  const existing = await findParticipant(db, name);
  if (existing?.token_hash) throw new AccountError(`${name} already exists. Use "new token" to replace its token.`);
  const token = randomToken("mbp_");
  const row = await db
    .prepare(
      `INSERT INTO participants (name, token_hash, can_post, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET token_hash = excluded.token_hash, can_post = excluded.can_post
       RETURNING id`,
    )
    .bind(name, await sha256(token), canPost ? 1 : 0, now)
    .first();
  await db.batch(signOut(db, row.id));
  return token;
}

/** Replaces a token and signs out every Claude sign-in of that participant. */
export async function resetToken(db, name) {
  requireName(name);
  const existing = await findParticipant(db, name);
  if (!existing?.token_hash) throw new AccountError(`${name} is not an active participant.`);
  const token = randomToken("mbp_");
  await db.batch([
    db.prepare("UPDATE participants SET token_hash = ? WHERE id = ?").bind(await sha256(token), existing.id),
    ...signOut(db, existing.id),
  ]);
  return token;
}

export async function revokeParticipant(db, name) {
  requireName(name);
  const existing = await findParticipant(db, name);
  if (!existing?.token_hash) throw new AccountError(`${name} is not an active participant.`);
  await db.batch([
    db.prepare("UPDATE participants SET token_hash = NULL WHERE id = ?").bind(existing.id),
    ...signOut(db, existing.id),
  ]);
}

/** Resolves "Authorization: Bearer ..." to a participant. Reads only. */
export async function authenticate(db, request, now = Date.now()) {
  const match = /^Bearer[ \t]+(\S{1,200})$/i.exec(request.headers.get("authorization") || "");
  if (!match) return null;
  const hash = await sha256(match[1]);
  return db
    .prepare(
      `SELECT id, name, can_post FROM participants WHERE token_hash = ?
       UNION ALL
       SELECT p.id, p.name, p.can_post FROM sessions s JOIN participants p ON p.id = s.participant_id
        WHERE s.access_hash = ? AND s.access_expires > ? AND p.token_hash IS NOT NULL
       LIMIT 1`,
    )
    .bind(hash, hash, now)
    .first();
}
