import { fromBase64 } from "./crypto.js";

export const LIMITS = Object.freeze({
  textChars: 4000,
  bodyBytes: 32 * 1024,
  postsPerMinute: 10,
  postsPerDay: 200,
  listDefault: 20,
  listMax: 50,
  readMax: 20,
  previewChars: 160,
  storedMax: 1000,
  loginAttempts: 5,
  loginAttemptsAll: 20,
  refreshGapMs: 60 * 1000,
  loginWindowMs: 15 * 60 * 1000,
  codeTtlMs: 5 * 60 * 1000,
  accessTtlMs: 24 * 60 * 60 * 1000,
  refreshTtlMs: 90 * 24 * 60 * 60 * 1000,
});

export const MIN_PASSWORD_CHARS = 12;
export const DAY_MS = 24 * 60 * 60 * 1000;

export class ConfigError extends Error {}

/** Reads settings from the Worker environment. Errors name a variable, never its value. */
export function loadConfig(env) {
  if (!env.DB) throw new ConfigError("The D1 binding DB is missing.");
  const password = env.OWNER_PASSWORD;
  if (typeof password !== "string" || password.length < MIN_PASSWORD_CHARS) {
    throw new ConfigError(`Set the OWNER_PASSWORD secret (at least ${MIN_PASSWORD_CHARS} characters).`);
  }
  let key = null;
  try {
    key = fromBase64(env.ENCRYPTION_KEY.trim());
  } catch {
    key = null;
  }
  if (!key || key.length !== 32) {
    throw new ConfigError("Set the ENCRYPTION_KEY secret (32 random bytes, base64).");
  }
  const raw = env.RETENTION_DAYS ?? "30";
  const retentionDays = Number(raw);
  if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
    throw new ConfigError("RETENTION_DAYS must be a whole number from 1 to 365.");
  }
  return { db: env.DB, password, key, retentionDays };
}
