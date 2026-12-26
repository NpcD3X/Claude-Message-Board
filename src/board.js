// The board itself. The sender always comes from the authenticated participant.

import { findParticipant, listParticipants, NAME_PATTERN } from "./accounts.js";
import { DAY_MS, LIMITS } from "./config.js";
import { decryptText, encryptText } from "./crypto.js";

export class BoardError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const cutoffFor = (config, now) => now - config.retentionDays * DAY_MS;
const isId = (value) => Number.isSafeInteger(value) && value > 0;

const deleteBelow = (db, id) => [
  db.prepare("DELETE FROM reads WHERE message_id < ?").bind(id),
  db.prepare("DELETE FROM messages WHERE id < ?").bind(id),
];

/**
 * Deletes expired messages. It looks at the oldest row first, so when nothing
 * has expired this is a single small read and no write. Ids grow with time, so
 * everything expired is one range at the start of the table.
 */
export async function purgeExpired(config, now = Date.now()) {
  const cutoff = cutoffFor(config, now);
  const oldest = await config.db.prepare("SELECT created_at FROM messages ORDER BY id LIMIT 1").first();
  if (!oldest || oldest.created_at >= cutoff) return;
  const live = await config.db.prepare("SELECT id FROM messages WHERE created_at >= ? ORDER BY id LIMIT 1").bind(cutoff).first();
  await config.db.batch(deleteBelow(config.db, live ? live.id : Number.MAX_SAFE_INTEGER));
}

const isFor = (row, me) => row.sender !== me.name && (row.recipient === null || row.recipient === me.name);

async function present(config, row, extra) {
  const text = await decryptText(config.key, row);
  return {
    id: row.id,
    from: row.sender,
    to: row.recipient,
    reply_to: row.reply_to,
    time: new Date(row.created_at).toISOString(),
    ...extra(text ?? "[could not be decrypted]"),
  };
}

const findMessage = (config, id, now) =>
  config.db
    .prepare("SELECT * FROM messages WHERE id = ? AND created_at >= ?")
    .bind(id, cutoffFor(config, now))
    .first();

export async function post(config, me, { text, to = null, replyTo = null } = {}, now = Date.now()) {
  if (!me.can_post) throw new BoardError("This participant is read-only.", 403);
  if (typeof text !== "string" || !text.trim()) throw new BoardError("text is required.");
  if (text.length > LIMITS.textChars) throw new BoardError(`text is limited to ${LIMITS.textChars} characters.`, 413);
  await purgeExpired(config, now);

  let recipient = to ?? null;
  const reply_to = replyTo ?? null;
  if (reply_to !== null) {
    if (!isId(reply_to)) throw new BoardError("reply_to must be a message id.");
    const original = await findMessage(config, reply_to, now);
    if (!original) throw new BoardError("No such message (it may have expired).", 404);
    if (recipient === null) recipient = original.sender === me.name ? original.recipient : original.sender;
  }
  if (recipient !== null) {
    if (typeof recipient !== "string" || !NAME_PATTERN.test(recipient)) throw new BoardError("No such participant.", 404);
    if (recipient === me.name) throw new BoardError("You cannot address a message to yourself.");
    const target = await findParticipant(config.db, recipient);
    if (!target?.token_hash) throw new BoardError("No such participant.", 404);
  }

  const meta = { sender: me.name, recipient, reply_to, created_at: now };
  const sealed = await encryptText(config.key, text, meta);
  // One statement, so parallel posts cannot get past the rate limit.
  const row = await config.db
    .prepare(
      `INSERT INTO messages (sender, recipient, reply_to, created_at, iv, body)
       SELECT ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM messages WHERE sender = ? AND created_at > ?) < ?
          AND (SELECT COUNT(*) FROM messages WHERE sender = ? AND created_at > ?) < ?
       RETURNING id`,
    )
    .bind(
      me.name, recipient, reply_to, now, sealed.iv, sealed.body,
      me.name, now - 60_000, LIMITS.postsPerMinute,
      me.name, now - DAY_MS, LIMITS.postsPerDay,
    )
    .first();
  if (!row) {
    throw new BoardError(
      `Posting limit reached (${LIMITS.postsPerMinute} a minute, ${LIMITS.postsPerDay} a day). Try again later.`,
      429,
    );
  }
  // The board keeps a fixed number of messages, which bounds what a listing reads.
  if (row.id > LIMITS.storedMax) await config.db.batch(deleteBelow(config.db, row.id - LIMITS.storedMax + 1));
  return { id: row.id, from: me.name, to: recipient, reply_to };
}

/**
 * Lists messages without marking anything read and without writing (except to
 * remove expired ones). Unread and "after" go oldest first; otherwise the
 * newest messages are returned, also in ascending order.
 */
export async function list(config, me, { unread = true, after = null, limit = LIMITS.listDefault, full = false } = {}, now = Date.now()) {
  if (after !== null && (!Number.isSafeInteger(after) || after < 0)) throw new BoardError("after must be a message id.");
  if (!Number.isSafeInteger(limit) || limit < 1) throw new BoardError("limit must be a positive number.");
  const size = Math.min(limit, LIMITS.listMax);
  await purgeExpired(config, now);

  const oldestFirst = unread || after !== null;
  const unreadOnly = unread
    ? "AND r.message_id IS NULL AND m.sender != ? AND (m.recipient IS NULL OR m.recipient = ?)"
    : "";
  const binds = [me.id, cutoffFor(config, now), after ?? 0];
  if (unread) binds.push(me.name, me.name);
  const { results } = await config.db
    .prepare(
      `SELECT m.*, r.message_id AS seen FROM messages m
         LEFT JOIN reads r ON r.participant_id = ? AND r.message_id = m.id
        WHERE m.created_at >= ? AND m.id > ? ${unreadOnly}
        ORDER BY m.id ${oldestFirst ? "ASC" : "DESC"} LIMIT ?`,
    )
    .bind(...binds, size + 1)
    .all();

  const has_more = results.length > size;
  const rows = results.slice(0, size);
  if (!oldestFirst) rows.reverse();
  const messages = await Promise.all(
    rows.map((row) =>
      present(config, row, (text) => ({
        unread: row.seen === null && isFor(row, me),
        ...(full
          ? { text }
          : { preview: text.slice(0, LIMITS.previewChars), truncated: text.length > LIMITS.previewChars }),
      })),
    ),
  );
  const participants = (await listParticipants(config.db)).filter((p) => p.active).map((p) => p.name);
  return { you: me.name, participants, messages, has_more };
}

/** Returns full messages and marks the ones addressed to the caller as read. */
export async function read(config, me, ids, now = Date.now()) {
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > LIMITS.readMax || !ids.every(isId)) {
    throw new BoardError(`ids must be 1 to ${LIMITS.readMax} message ids.`);
  }
  await purgeExpired(config, now);
  const marks = ids.map(() => "?").join(",");
  const cutoff = cutoffFor(config, now);
  const { results } = await config.db
    .prepare(`SELECT * FROM messages WHERE id IN (${marks}) AND created_at >= ? ORDER BY id`)
    .bind(...ids, cutoff)
    .all();
  if (results.some((row) => isFor(row, me))) {
    // OR IGNORE: reading something a second time writes nothing.
    await config.db
      .prepare(
        `INSERT OR IGNORE INTO reads (participant_id, message_id)
         SELECT ?, id FROM messages
          WHERE id IN (${marks}) AND created_at >= ? AND sender != ? AND (recipient IS NULL OR recipient = ?)`,
      )
      .bind(me.id, ...ids, cutoff, me.name, me.name)
      .run();
  }
  return { messages: await Promise.all(results.map((row) => present(config, row, (text) => ({ text })))) };
}
