// Web Crypto only: random tokens, SHA-256 hashes and AES-256-GCM.

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function toBase64(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(text) {
  const normal = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normal + "=".repeat((4 - (normal.length % 4)) % 4));
  // A plain loop: Uint8Array.from with a callback is far slower, and CPU time is limited.
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export const toBase64Url = (bytes) => toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function randomToken(prefix = "") {
  return prefix + toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
}

const digest = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));

export async function sha256(text) {
  return toBase64Url(await digest(text));
}

/** Compares two strings without leaking where they differ. */
export async function secretEquals(a, b) {
  const [left, right] = await Promise.all([digest(String(a)), digest(String(b))]);
  let difference = 0;
  for (let i = 0; i < left.length; i += 1) difference |= left[i] ^ right[i];
  return difference === 0;
}

const aesKey = (raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

// The sender, recipient, reply link and time are authenticated with the text:
// changing one of them, or pairing the text with another row's fields, fails.
const additionalData = (m) => encoder.encode(JSON.stringify([1, m.sender, m.recipient, m.reply_to, m.created_at]));

export async function encryptText(rawKey, text, meta) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(meta) },
    await aesKey(rawKey),
    encoder.encode(text),
  );
  return { iv: toBase64(iv), body: toBase64(sealed) };
}

/** Returns the text, or null if the key is wrong or the row was altered. */
export async function decryptText(rawKey, row) {
  try {
    const plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64(row.iv), additionalData: additionalData(row) },
      await aesKey(rawKey),
      fromBase64(row.body),
    );
    return decoder.decode(plain);
  } catch {
    return null;
  }
}
