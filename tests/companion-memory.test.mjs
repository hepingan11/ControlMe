import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { AutoReplyService, DEFAULT_CONFIG } from "../src/core/auto-reply.mjs";
import { CompanionMemory, companionSession } from "../src/core/companion-memory.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";

const playerUuid = "5da4fefa-ba51-4b12-87c1-dec9164f4a35";
const multiplayer = { connected: true, playerUuid, serverAddress: "mc.example.test" };
const modelReply = (content) => ({ choices: [{ message: { content } }] });

async function fixture(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "companion-memory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return { directory, memory: new CompanionMemory(directory) };
}

function companion(memory, { window = { id: "window-1" }, state = multiplayer, getLogPath } = {}) {
  const registry = new ToolRegistry().register({
    name: "minecraft_observe",
    description: "观察世界",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => ({ ok: true, position: "白桦林", token: "bridge-secret" }),
  });
  const replies = [];
  const service = new AutoReplyService({
    companionMemory: memory,
    stateReader: async () => state,
    getLogPath,
    toolRegistry: registry,
    chatSender: async (selected, reply) => { replies.push({ id: selected.id, reply }); },
  });
  service.config = { ...DEFAULT_CONFIG, enabled: true, apiKey: "test-api-key", windowId: window.id };
  service.selectTargetWindow = async () => window;
  const speak = async (text, time = "12:00:00") => {
    service.lastReplyAt = 0;
    await service.processChatEvent({ time, text });
  };
  return { service, replies, speak };
}

function promptData(payload) {
  return JSON.parse(payload.messages.at(-1).content.split("\n").at(-1));
}

test("跨窗口恢复同一伙伴记忆，隔离服务器、其他账号、玩家和私聊", async (t) => {
  const { memory } = await fixture(t);
  const first = companion(memory);
  first.service.requestModel = async (state) => state.messages.length === 2
    ? { choices: [{ message: { content: null, tool_calls: [{ id: "call_observe", type: "function", function: { name: "minecraft_observe", arguments: "{}" } }] } }] }
    : modelReply("我们到白桦林了");
  await first.speak("<Alex> @ControlMe 观察一下");
  assert.equal(first.replies[0].reply, "我们到白桦林了");

  const second = companion(new CompanionMemory(memory.directory), { window: { id: "restarted" }, state: { ...multiplayer, serverAddress: "MC.EXAMPLE.TEST:25565" } });
  const prompts = [];
  second.service.requestModel = async (state) => { prompts.push(promptData(state)); return modelReply("记得"); };
  await second.speak("<Alex> @ControlMe 上次在哪");
  const recalled = prompts.at(-1).companionHistory.recent[0];
  assert.deepEqual(recalled.tools.map((item) => item.name), ["minecraft_observe"]);
  assert.match(recalled.tools[0].result, /白桦林/u);
  assert.doesNotMatch(recalled.tools[0].result, /bridge-secret/u);
  await second.speak("<Steve> @ControlMe 上次在哪");
  assert.deepEqual(prompts.at(-1).companionHistory.recent, []);
  await second.speak("[Alex -> me] @ControlMe 私聊");
  assert.equal(prompts.at(-1).companionHistory, null);

  for (const state of [{ ...multiplayer, serverAddress: "other.example.test" }, { ...multiplayer, playerUuid: "4870b1ac-abbf-40a3-8d3f-cd72da2e8f03" }]) {
    const different = companion(memory, { state });
    different.service.requestModel = async (payload) => { prompts.push(promptData(payload)); return modelReply("你好"); };
    await different.speak("<Alex> @ControlMe 上次在哪");
    assert.deepEqual(prompts.at(-1).companionHistory.recent, []);
  }
});

test("长历史先摘要，摘要失败保留原文并允许继续回复", async (t) => {
  const { memory } = await fixture(t);
  const session = companionSession(multiplayer);
  const turns = Array.from({ length: 12 }, (_, index) => ({ user: "任务-" + index, assistant: "记录-" + index, tools: [] }));
  await memory.save(session, "alex", { summary: "偏好蓝色", turns });
  const { service, speak, replies } = companion(memory);
  const calls = [];
  let failCompaction = true;
  service.requestModel = async (state, tools, options) => {
    calls.push(options?.purpose || "reply");
    if (options?.purpose === "memory") {
      assert.deepEqual(tools, []);
      const input = JSON.parse(state.messages.at(-1).content);
      assert.equal(input.previousSummary, "偏好蓝色");
      assert.equal(input.older[0].user, "任务-0");
      assert.ok(input.older.every((turn) => turn.user !== "任务-11"));
      if (failCompaction) throw new Error("模型暂时不可用");
      return modelReply("偏好蓝色，已经处理早期委托");
    }
    const history = promptData(state).companionHistory;
    assert.match(history.summary, /偏好蓝色/u);
    assert.ok(history.recent.some((turn) => turn.user === "任务-11"));
    return modelReply("收到");
  };
  await speak("<Alex> @ControlMe 第一条新消息");
  let saved = await memory.load(session, "alex");
  assert.equal(saved.turns.length, 13);
  assert.equal(saved.turns[0].user, "任务-0");
  assert.equal(replies.length, 1);

  failCompaction = false;
  await speak("<Alex> @ControlMe 第二条新消息");
  saved = await memory.load(session, "alex");
  assert.equal(saved.summary, "偏好蓝色，已经处理早期委托");
  assert.equal(saved.turns.length, 7);
  assert.equal(saved.turns[0].user, "任务-7");
  assert.deepEqual(calls, ["memory", "reply", "memory", "reply"]);
});

test("双开只读取伴侣日志并向伴侣窗口发送回复", async (t) => {
  const { directory, memory } = await fixture(t);
  const playerLog = path.join(directory, "player.log");
  const logPath = path.join(directory, "companion.log");
  await Promise.all([writeFile(playerLog, "", "utf8"), writeFile(logPath, "", "utf8")]);
  const { service, replies } = companion(memory, { window: { id: "companion", logPath }, getLogPath: (window) => window.logPath });
  service.requestModel = async (state) => {
    assert.match(promptData(state).currentMessage, /伴侣收到的消息/u);
    return modelReply("收到消息");
  };
  await service.poll();
  await appendFile(playerLog, "[12:00:00] [Render thread/INFO]: [CHAT] <Alex> @ControlMe 主账号收到的消息\n", "utf8");
  await service.poll();
  assert.deepEqual(replies, []);
  await appendFile(logPath, "[12:00:01] [Render thread/INFO]: [CHAT] <Alex> @ControlMe 伴侣收到的消息\n", "utf8");
  await service.poll();
  assert.deepEqual(replies, [{ id: "companion", reply: "收到消息" }]);
});

test("按日志原始字节解码 GB18030 和 UTF-8，保留跨轮询的半行", async (t) => {
  const { directory, memory } = await fixture(t);
  const logPath = path.join(directory, "companion.log");
  const legacyBytes = Buffer.from("bfaacabcbfb3caf7", "hex");
  const historyPrefix = Buffer.from("[12:00:00] [Render thread/INFO]: [CHAT] <Alex> ");
  await writeFile(logPath, Buffer.concat([historyPrefix, legacyBytes, Buffer.from("\r\n")]));
  const { service } = companion(memory, { window: { id: "companion", logPath }, getLogPath: (window) => window.logPath });
  await service.pollChat();
  assert.equal(service.chatContext[0].text, "<Alex> 开始砍树");
  assert.deepEqual(service.eventQueue.drain(), []);

  const prefix = Buffer.from("[12:00:01] [Render thread/INFO]: [CHAT] <Alex> @ControlMe ");
  await appendFile(logPath, Buffer.concat([prefix, legacyBytes.subarray(0, 3)]));
  await service.pollChat();
  assert.deepEqual(service.eventQueue.drain(), []);

  const next = Buffer.from("\r\n[12:00:02] [Render thread/INFO]: [CHAT] <Alex> 白桦原木\n");
  await appendFile(logPath, Buffer.concat([legacyBytes.subarray(3), next]));
  await service.pollChat();
  assert.deepEqual(service.eventQueue.drain().map((event) => event.data.chat.text), [
    "<Alex> @ControlMe 开始砍树",
    "<Alex> 白桦原木",
  ]);
});

test("账号绑定随窗口重启恢复，伴侣离线时不会切到主账号", async (t) => {
  const { directory } = await fixture(t);
  const previousRegistry = process.env.CONTROLME_REGISTRY_DIR;
  process.env.CONTROLME_REGISTRY_DIR = directory;
  t.after(() => {
    if (previousRegistry === undefined) delete process.env.CONTROLME_REGISTRY_DIR;
    else process.env.CONTROLME_REGISTRY_DIR = previousRegistry;
  });
  const otherUuid = "4870b1ac-abbf-40a3-8d3f-cd72da2e8f03";
  const mod = createServer((request, response) => {
    const accountId = request.headers.authorization === "Bearer companion-token" ? playerUuid : otherUuid;
    response.end(JSON.stringify({ ok: true, connected: true, accountId }));
  });
  mod.listen(0, "127.0.0.1");
  await once(mod, "listening");
  t.after(() => new Promise((resolve) => mod.close(resolve)));
  const register = (id, token) => writeFile(path.join(directory, id + ".json"), JSON.stringify({ id, port: mod.address().port, token }), "utf8");
  await register("main-window", "main-token");
  await register("restarted-window", "companion-token");
  const configFile = path.join(directory, "config.json");
  const initial = new AutoReplyService({ getConfigPath: () => configFile });
  await initial.update({ windowId: "old-window", companionAccountId: otherUuid }, { accountId: playerUuid });
  const logPath = path.join(directory, "companion.log");
  await writeFile(logPath, "", "utf8");
  const service = new AutoReplyService({ getConfigPath: () => configFile, getLogPath: () => logPath });
  await service.loadConfiguration();
  assert.equal((await service.selectTargetWindow()).id, "restarted-window");
  await service.pollChat();
  assert.equal(service.status.chatWindowId, "restarted-window");
  await rm(path.join(directory, "restarted-window.json"));
  await assert.rejects(service.selectTargetWindow(), /伴侣账号/u);
  await service.pollChat();
  assert.equal(service.status.chatWindowId, null);
  assert.match(service.status.chatError, /伴侣账号/u);
  assert.deepEqual(service.eventQueue.drain(), []);
  await register("restarted-again", "companion-token");
  await service.pollChat();
  assert.equal(service.status.chatWindowId, "restarted-again");
  assert.equal(service.status.chatError, null);
  await appendFile(logPath, "[12:00:00] [Render thread/INFO]: [Not Secure] [CHAT] <Alex> @ControlMe hi\n", "utf8");
  await service.pollChat();
  assert.equal(service.eventQueue.drain()[0]?.data.chat.text, "<Alex> @ControlMe hi");
});
