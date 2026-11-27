import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { ToolRegistry } from "../src/core/tool-registry.mjs";
import { createToolRouting } from "../src/core/minecraft-tool-routing.mjs";
import { AutoReplyService, DEFAULT_CONFIG } from "../src/core/auto-reply.mjs";
import { MinecraftEventSource } from "../src/minecraft/minecraft-event-source.mjs";
import { registerCombatTools } from "../src/skills/minecraft-combat-tools.mjs";
import { attackEntity, claimLocalDuelChat } from "../src/minecraft/minecraft-mod-api.mjs";

const target = {
  entityId: 42,
  entityUuid: "11111111-1111-4111-8111-111111111111",
  dimension: "minecraft:overworld",
};
const otherTarget = {
  entityId: 43,
  entityUuid: "22222222-2222-4222-8222-222222222222",
};

async function fakeMod(t, { hold = false, targets = [target], duelMessage, outgoingChat } = {}) {
  const requests = [];
  let combat;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ path: req.url, body });
    let result;
    if (req.url === "/combat/targets") result = { ok: true, dimension: target.dimension, targets };
    if (req.url === "/combat/defense") result = { ok: true, defenseArmed: true };
    if (req.url === "/combat/duel/chat") {
      result = { ok: true, ...(duelMessage === body.message && body.sender === "Challenger" ? { invitationId: target.entityUuid } : {}) };
    }
    if (req.url === "/combat/duel/start") result = { ok: true, sent: body.opening, combat: { id: body.invitationId, active: true } };
    if (req.url === "/combat/duel/outgoing") {
      result = { ok: true, ...(body.message === outgoingChat?.message ? outgoingChat : {}) };
    }
    if (req.url === "/combat/duel/local") result = { ok: true, invitationId: target.entityUuid };
    if (req.url === "/combat/start") combat = { id: body.taskId, active: true, state: "pursuing" };
    if (req.url === "/combat/status" && !hold) combat = { ...combat, active: false, state: "completed", strikes: 3 };
    if (req.url === "/combat/stop" && combat?.id === body.taskId) combat = { ...combat, active: false, state: "cancelled" };
    res.end(JSON.stringify(result ?? { ok: true, combat }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { requests, window: { id: "test", host: "127.0.0.1", port: server.address().port, token: "test-token", semanticDuel: Boolean(duelMessage) } };
}

test("modified server chat requires the same message from one local sender", async (t) => {
  const { requests, window } = await fakeMod(t);
  const message = "@ControlMe 来跟我单挑";
  const senderUuid = otherTarget.entityUuid;
  const externalServer = "example.test:25565";
  const source = await fakeMod(t, {
    outgoingChat: { message, sender: "Challenger", senderUuid, server: externalServer, dimension: target.dimension },
  });
  const candidate = { ...source.window, id: "sender", connected: true, localDuelChat: true };
  assert.equal(await claimLocalDuelChat(window, [candidate], "SomeoneElse", message), null);
  assert.equal(await claimLocalDuelChat(window, [candidate], null, "@ControlMe 另一条消息"), null);
  assert.deepEqual(requests, []);
  const result = await claimLocalDuelChat(window, [candidate], null, message);
  assert.equal(result.verifiedSender, "Challenger");
  assert.equal(result.invitationId, target.entityUuid);
  assert.deepEqual(requests, [{
    path: "/combat/duel/local", body: { senderUuid, server: externalServer, dimension: target.dimension, message },
  }]);
});

for (const outcome of ["win", "loss"]) {
  test(`interprets a verified colloquial invitation and writes a personalized ${outcome} message once`, async (t) => {
    const message = "@ControlMe 来跟我打一架";
    const { requests, window } = await fakeMod(t, { duelMessage: message });
    const sent = [];
    const service = new AutoReplyService({ chatSender: async (_, message) => sent.push(message) });
    t.after(() => service.stop());
    service.config = { ...DEFAULT_CONFIG, enabled: true, apiKey: "test", systemPrompt: "你说话俏皮，称对方为队长。" };
    service.selectTargetWindow = async () => window;
    service.rememberChat({ time: "earlier", text: "<Challenger> 我擅长剑术" });
    service.requestModel = async (state, tools, { purpose }) => {
      assert.deepEqual(tools, []);
      assert.match(JSON.stringify(state), /你说话俏皮/u);
      if (purpose === "duel_intent") {
        assert.match(JSON.stringify(state), /来跟我打一架/u);
        assert.match(JSON.stringify(state), /我擅长剑术/u);
        return { choices: [{ message: { content: JSON.stringify({ action: "duel", mode: "melee", opening: "队长，亮剑吧！" }) } }] };
      }
      assert.equal(purpose, "duel_result");
      assert.match(JSON.stringify(state), new RegExp(outcome === "win" ? "胜利" : "落败", "u"));
      assert.match(JSON.stringify(state), /队长，亮剑吧/u);
      return { choices: [{ message: { content: outcome === "win" ? "队长，这回我赢啦！" : "队长，今天这局算我输！" } }] };
    };
    const sender = outcome === "win" ? "<[Challenger head]Challenger>" : "<Challenger>";
    await service.processChatEvent({ time: "1", text: `${sender} ${message}` });
    assert.deepEqual(requests, [
      { path: "/combat/duel/chat", body: { sender: "Challenger", message } },
      { path: "/combat/duel/start", body: { invitationId: target.entityUuid, opening: "队长，亮剑吧！", mode: "melee" } },
    ]);
    assert.deepEqual(sent, [], "Mod sends the opening itself");
    const eventSource = new MinecraftEventSource({ queue: service.eventQueue });
    const observation = { state: { duelResult: { id: target.entityUuid, outcome } } };
    eventSource.publishObservation(window, observation);
    eventSource.publishObservation(window, observation);
    await service.drainEvents();
    assert.deepEqual(sent, [outcome === "win" ? "队长，这回我赢啦！" : "队长，今天这局算我输！"]);
  });
}

test("a model can decline a verified question about PvP without starting combat", async (t) => {
  const message = "@ControlMe 你会跟人切磋吗？";
  const { requests, window } = await fakeMod(t, { duelMessage: message });
  const service = new AutoReplyService({ chatSender: async () => {} });
  t.after(() => service.stop());
  service.config = { ...DEFAULT_CONFIG, enabled: true, apiKey: "test" };
  service.selectTargetWindow = async () => window;
  service.requestModel = async (_state, _tools, options) => ({ choices: [{ message: {
    content: options?.purpose === "duel_intent" ? '{"action":"none"}' : "我会。",
  } }] });
  await service.processChatEvent({ time: "1", text: `<Challenger> ${message}` });
  assert.deepEqual(requests.map((request) => request.path), ["/combat/duel/chat"]);
});

test("requires a live matching entity ID, UUID and dimension before sending an attack", async (t) => {
  const { requests, window } = await fakeMod(t);
  await assert.rejects(attackEntity(window, { ...target, entityId: 43 }), /不可攻击/u);
  await assert.rejects(attackEntity(window, { ...target, dimension: "minecraft:the_nether" }), /不可攻击/u);
  await assert.rejects(attackEntity(window, { ...target, entityUuid: "22222222-2222-4222-8222-222222222222" }), /不可攻击/u);
  await assert.rejects(attackEntity(window, { ...target, entityId: 42.5 }), /entityId/u);
  assert.deepEqual(requests.map((item) => item.path), Array(3).fill("/combat/targets"));
});

test("submits a verified group in one combat operation and rejects stale or duplicate members", async (t) => {
  const { requests, window } = await fakeMod(t, { targets: [target, otherTarget] });
  const targets = [{ entityId: target.entityId, entityUuid: target.entityUuid }, otherTarget];
  const args = { targets, dimension: target.dimension, mode: "melee" };
  await assert.rejects(attackEntity(window, { ...args, targets: [targets[0], targets[0]] }), /重复/u);
  assert.deepEqual(requests, []);
  await assert.rejects(attackEntity(window, { ...args, targets: [targets[0], { ...otherTarget, entityId: 99 }] }), /不可攻击/u);
  assert.deepEqual(requests.map(({ path }) => path), ["/combat/targets"]);

  const registry = registerCombatTools(new ToolRegistry());
  const result = await registry.invoke("minecraft_attack_entity", args, { window });
  assert.equal(result.combat.state, "completed");
  assert.deepEqual(requests.filter(({ path }) => path === "/combat/start"), [
    { path: "/combat/start", body: { ...args, taskId: result.combat.id } },
  ]);
});

test("waits for the matching combat result before reporting success", async (t) => {
  const { requests, window } = await fakeMod(t);
  const registry = registerCombatTools(new ToolRegistry());
  const result = await registry.invoke("minecraft_attack_entity", { ...target, mode: "crossbow" }, { window });
  assert.equal(result.combat.state, "completed");
  assert.equal(result.combat.strikes, 3);
  const start = requests.find((item) => item.path === "/combat/start");
  assert.deepEqual(start.body, { ...target, mode: "crossbow", taskId: result.combat.id });
  assert.equal(requests.at(-1).path, "/combat/status");
});

test("auto-defense is leased only to the configured connected companion", async (t) => {
  const { requests, window } = await fakeMod(t);
  const companion = { ...window, accountId: target.entityUuid, connected: true };
  const other = { ...window, id: "other", accountId: "22222222-2222-4222-8222-222222222222", connected: true };
  const service = new AutoReplyService();
  service.config = { ...DEFAULT_CONFIG, companionAccountId: companion.accountId, windowId: companion.id };
  await service.renewCombatDefense([companion, other]);
  assert.deepEqual(requests, []);

  service.config.enabled = true;
  await service.renewCombatDefense([other]);
  assert.deepEqual(requests, []);
  await service.renewCombatDefense([other, companion]);
  assert.deepEqual(requests, [{ path: "/combat/defense", body: { accountId: companion.accountId, duelTrigger: service.config.triggerName } }]);
});

test("cancels only the matching combat operation", async (t) => {
  const { requests, window } = await fakeMod(t, { hold: true });
  const controller = new AbortController();
  await assert.rejects(attackEntity(window, target, { signal: controller.signal, onStarted: () => controller.abort() }),
    (error) => error.operationResult?.state === "cancelled");
  const start = requests.find((item) => item.path === "/combat/start");
  assert.deepEqual(requests.at(-1), { path: "/combat/stop", body: { taskId: start.body.taskId } });
});

test("only a combat request offers the write tool, and a stop request offers task cancellation", () => {
  const registry = registerCombatTools(new ToolRegistry());
  registry.register({ name: "minecraft_tasks", description: "tasks", handler: () => ({ ok: true }) });
  const names = (question) => createToolRouting(question, registry).round().definitions.map((tool) => tool.function.name);
  assert.deepEqual(names("帮我打掉附近的僵尸"), ["minecraft_combat_targets", "minecraft_attack_entity"]);
  assert.deepEqual(names("清理附近的怪"), ["minecraft_combat_targets", "minecraft_attack_entity"]);
  assert.deepEqual(names("用弩射那只骷髅"), ["minecraft_combat_targets", "minecraft_attack_entity"]);
  assert.deepEqual(names("你会不会用弩射骷髅"), ["minecraft_combat_targets"]);
  assert.deepEqual(names("附近有僵尸吗"), ["minecraft_combat_targets"]);
  assert.deepEqual(names("能不能打怪？"), ["minecraft_combat_targets"]);
  assert.deepEqual(names("帮我打开箱子"), []);
  assert.deepEqual(names("停止战斗"), ["minecraft_stop_combat", "minecraft_tasks"]);
  assert.equal(createToolRouting("停止战斗", registry).round().check({ name: "minecraft_tasks" }, { action: "cancel" }), undefined);
});

test("command stream blocks an attack proposed for a read-only question", async (t) => {
  const { requests, window } = await fakeMod(t);
  const service = new AutoReplyService({ toolRegistry: registerCombatTools(new ToolRegistry()) });
  service.config = { ...DEFAULT_CONFIG, apiKey: "test", executionMode: "commands" };
  let rounds = 0;
  service.requestModel = async () => ({ choices: [{ message: { content: JSON.stringify(rounds++ === 0
    ? { commands: [{ op: "attack_entity", args: target }], reply: "" }
    : { commands: [], reply: "没有执行战斗。" }) } }] });
  assert.equal(await service.generateReply("附近有僵尸吗", window), "没有执行战斗。");
  assert.deepEqual(requests, []);
});
