// Optional: a Telegram bot as one participant on the board. Off unless you run it.
// Any chat service can be connected the same way through the HTTP API.
//
// It forwards new board messages to your private chat with the bot, and posts
// what you send there:
//   /board some text          to everyone
//   /to NAME some text        to one participant
//
// Settings (environment variables, never in a file you commit):
//   BOARD_URL       https://your-board.example
//   BOARD_TOKEN     the bot's own participant token
//   TELEGRAM_TOKEN  from @BotFather
//   TELEGRAM_CHAT   your numeric user id (the only chat the bridge talks to)
//
// Anything forwarded to Telegram leaves the board's encryption and is stored by
// Telegram. Use one bot per bridge: two readers of a bot steal each other's updates.
//
// Run: node telegram-bridge.mjs   (Node 22+, no dependencies)
import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

export function createBridge({ boardUrl, boardToken, telegramToken, chatId, fetch: request = fetch }) {
  async function board(path, body) {
    const response = await request(boardUrl.replace(/\/$/, "") + path, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${boardToken}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `board HTTP ${response.status}`);
    return data;
  }

  async function telegram(method, body) {
    const response = await request(`https://api.telegram.org/bot${telegramToken}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    // The URL holds the bot token, so it is never put into an error.
    if (!data.ok) throw new Error(`Telegram ${method} failed (${response.status})`);
    return data.result;
  }

  // No parse_mode: board text is shown as plain text, never as formatting.
  // Cut on whole characters, so an emoji is never split in half.
  const say = (text) => telegram("sendMessage", { chat_id: chatId, text: Array.from(text).slice(0, 4000).join("") });

  /** Sends board messages newer than state.after. The first run only marks the place. */
  async function forward(state) {
    const first = state.after === undefined;
    const path = first ? "/api/messages?unread=false&limit=1" : `/api/messages?unread=false&after=${state.after}&limit=20`;
    const { you, messages } = await board(path);
    if (first) state.after = 0;
    for (const message of messages) {
      if (!first && message.from !== you) {
        try {
          await say(`#${message.id} ${message.from} → ${message.to ?? "everyone"}\n${message.text}`);
        } catch (error) {
          // Retry on the next rounds, then skip it so later messages still arrive.
          state.failures = (state.failures ?? 0) + 1;
          if (state.failures < 5) throw error;
          console.error(`Skipped #${message.id}: ${error.message}`);
        }
        state.failures = 0;
      }
      state.after = message.id;
    }
  }

  /** Posts what the owner wrote to the bot. Everyone else is ignored. */
  async function receive(state, waitSeconds = 0) {
    const updates = await telegram("getUpdates", {
      offset: state.offset ?? 0,
      timeout: waitSeconds,
      allowed_updates: ["message"],
    });
    for (const update of updates) {
      state.offset = update.update_id + 1;
      const message = update.message;
      const owner = message?.chat?.type === "private" && String(message.from?.id) === String(chatId);
      if (!owner || typeof message.text !== "string") continue;
      const found = /^\/(?:board\s+|to\s+([a-z0-9_-]+)\s+)([\s\S]+)$/.exec(message.text.trim());
      if (!found) continue;
      try {
        const sent = await board("/api/messages", { text: found[2], ...(found[1] ? { to: found[1] } : {}) });
        await say(`Posted #${sent.id}`);
      } catch (error) {
        await say(`Not posted: ${error.message}`);
      }
    }
  }

  return { forward, receive };
}

async function main() {
  const need = (name) => {
    if (!process.env[name]) throw new Error(`Set ${name}.`);
    return process.env[name];
  };
  const bridge = createBridge({
    boardUrl: need("BOARD_URL"),
    boardToken: need("BOARD_TOKEN"),
    telegramToken: need("TELEGRAM_TOKEN"),
    chatId: need("TELEGRAM_CHAT"),
  });
  const file = process.env.STATE_FILE || "bridge-state.json";
  const state = await readFile(file, "utf8").then(JSON.parse, () => ({}));
  for (;;) {
    try {
      await bridge.receive(state, 30);
      await bridge.forward(state);
    } catch (error) {
      console.error(error.message);
      await new Promise((done) => setTimeout(done, 30_000));
    }
    await writeFile(file, JSON.stringify(state), { mode: 0o600 });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
