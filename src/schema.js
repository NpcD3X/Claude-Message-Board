// Created on the first use of /admin or the sign-in page, so installing needs no
// SQL step. CREATE ... IF NOT EXISTS writes nothing once the tables are there.

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS participants (
     id INTEGER PRIMARY KEY,
     name TEXT NOT NULL UNIQUE,
     token_hash TEXT UNIQUE,
     can_post INTEGER NOT NULL DEFAULT 1,
     created_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS sessions (
     id INTEGER PRIMARY KEY,
     participant_id INTEGER NOT NULL,
     client_id TEXT NOT NULL,
     access_hash TEXT NOT NULL UNIQUE,
     access_expires INTEGER NOT NULL,
     refresh_hash TEXT NOT NULL UNIQUE,
     refresh_expires INTEGER NOT NULL,
     previous_hash TEXT,
     rotated_at INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE TABLE IF NOT EXISTS codes (
     hash TEXT PRIMARY KEY,
     participant_id INTEGER NOT NULL,
     client_id TEXT NOT NULL,
     redirect_uri TEXT NOT NULL,
     challenge TEXT NOT NULL,
     expires_at INTEGER NOT NULL
   ) WITHOUT ROWID`,
  // AUTOINCREMENT: ids are never reused after old messages expire.
  `CREATE TABLE IF NOT EXISTS messages (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     sender TEXT NOT NULL,
     recipient TEXT,
     reply_to INTEGER,
     created_at INTEGER NOT NULL,
     iv TEXT NOT NULL,
     body TEXT NOT NULL
   )`,
  // Keeps the posting limit from reading the whole table.
  `CREATE INDEX IF NOT EXISTS messages_by_sender ON messages (sender, created_at)`,
  `CREATE TABLE IF NOT EXISTS reads (
     participant_id INTEGER NOT NULL,
     message_id INTEGER NOT NULL,
     PRIMARY KEY (message_id, participant_id)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS login_limit (
     key TEXT PRIMARY KEY,
     window_start INTEGER NOT NULL,
     count INTEGER NOT NULL
   ) WITHOUT ROWID`,
];

export async function ensureSchema(db) {
  await db.batch(SCHEMA.map((sql) => db.prepare(sql)));
}
