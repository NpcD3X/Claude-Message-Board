import assert from "node:assert/strict";
import test from "node:test";
import { createBridge } from "../examples/telegram-bridge.mjs";
import { ORIGIN, setup } from "./helpers.mjs";

async function rig() {
  const board = setup();
  const bot = await board.add("bot");
  const agent = await board.add("agent");
  const sent = [];
  let updates = [];
  const fakeFetch = async (url, init) => {
    if (url.startsWith(ORIGIN)) return board.call(url.slice(ORIGIN.length), init);
    const body = JSON.parse(init.body);
    if (url.endsWith("/sendMessage")) sent.push(body);
    const result = url.endsWith("/getUpdates") ? updates.filter((u) => u.update_id >= body.offset) : {};
    return new Response(JSON.stringify({ ok: true, result }));
  };
  const bridge = createBridge({ boardUrl: ORIGIN, boardToken: bot, telegramToken: "t", chatId: "7", fetch: fakeFetch });
  const post = (text) => board.api(agent, "POST", "/api/messages", { text });
  const incoming = (...list) => (updates = list);
  return { board, bridge, agent, sent, post, incoming };
}

const update = (update_id, from, text, type = "private") => ({
  update_id,
  message: { text, from: { id: from }, chat: { id: from, type } },
});

test("the bridge forwards only new messages, once, without writing to the board", async () => {
  const { board, bridge, sent, post } = await rig();
  await post("old");
  const state = {};
  await bridge.forward(state);
  assert.equal(sent.length, 0);
  await post("fresh <b>");
  const before = board.db.written();
  await bridge.forward(state);
  await bridge.forward(state);
  assert.equal(board.db.written(), before);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /fresh <b>/);
  assert.equal(sent[0].parse_mode, undefined);
});

test("an empty board at the first run still forwards what comes next", async () => {
  const { bridge, sent, post } = await rig();
  const state = {};
  await bridge.forward(state);
  await post("first ever");
  await bridge.forward(state);
  assert.equal(sent.length, 1);
});

test("only the owner's private chat can post through the bridge", async () => {
  const { board, bridge, agent, incoming } = await rig();
  incoming(
    update(1, 8, "/board from a stranger"),
    update(2, 7, "/board from a group", "group"),
    update(3, 7, "plain chat"),
    update(4, 7, "/to agent do the thing"),
  );
  const state = {};
  await bridge.receive(state);
  await bridge.receive(state);
  const { body } = await board.api(agent, "GET", "/api/messages?unread=false");
  assert.deepEqual(body.messages.map((m) => [m.from, m.to, m.text]), [["bot", "agent", "do the thing"]]);
});
