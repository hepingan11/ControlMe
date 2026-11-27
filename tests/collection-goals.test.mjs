import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { once } from "node:events";
import { AutoReplyService } from "../src/core/auto-reply.mjs";
import { CollectionGoals, COLLECTION_GOAL, collectionRequest } from "../src/core/collection-goals.mjs";
import { ConversationTraces } from "../src/core/conversation-traces.mjs";
import { EventQueue } from "../src/core/event-queue.mjs";
import { TaskStateStore } from "../src/core/task-state.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";
import { TREE_SCHEMA } from "../src/minecraft/minecraft-tree-schema.mjs";

const account = "11111111-1111-4111-8111-111111111111";
const localWorldId = "33333333-3333-4333-8333-333333333333";
const birch = "minecraft:birch_log";
const acacia = "minecraft:acacia_log";
const goal = { itemId: birch, quantity: 6 };

async function fixture(context, chop) {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-collection-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "tasks.json");
  const taskState = new TaskStateStore(file);
  const eventQueue = new EventQueue();
  const state = { connected: true, playerUuid: account, world: "minecraft:overworld", serverAddress: "example.test" };
  const inventory = { birch: 12, oak: 40, acacia: 0, full: false };
  const read = async () => ({ ...state });
  let goals;
  const registry = new ToolRegistry({ dispatch: (tool, args, toolContext) => {
    const run = () => tool.handler(args, toolContext);
    return tool.readOnly ? run() : goals.runWrite(toolContext.window, run, toolContext.collectionJob);
  } });
  registry.register({ name: "minecraft_inventory", description: "Read bag", readOnly: true, handler: () => ({
    full: inventory.full, items: [{ itemId: birch, count: inventory.birch }, { itemId: "minecraft:oak_log", count: inventory.oak }, { itemId: acacia, count: inventory.acacia }],
  }) });
  registry.register({ name: "minecraft_chop_tree", description: "Chop logs", parameters: TREE_SCHEMA, handler: (args, toolContext) => chop(args, toolContext, inventory) });
  const reopen = async () => {
    const store = new TaskStateStore(file);
    await store.load();
    goals = new CollectionGoals({ registry, taskState: store, eventQueue, stateReader: read });
    return goals;
  };
  goals = new CollectionGoals({ registry, taskState, eventQueue, stateReader: read });
  const messages = [];
  const window = { id: "companion" };
  const service = new AutoReplyService({ taskState, eventQueue, collectionGoals: goals, stateReader: read,
    traces: new ConversationTraces({ directory: path.join(directory, "traces") }),
    chatSender: async (selected, text) => messages.push({ window: selected.id, text }),
  });
  service.config = { ...service.config, enabled: true, triggerName: "ControlMe", companionAccountId: account };
  service.selectTargetWindow = async () => window;
  service.generateReply = async () => assert.fail("explicit collection should not call a model");
  const settle = async (selected = window) => {
    await goals.active.get(selected.id)?.done;
    await service.drainEvents();
  };
  return { file, window, state, inventory, goals, taskState, eventQueue, service, messages, settle, reopen };
}

test("parses an explicit typed log target and validates quantity", () => {
  assert.deepEqual(collectionRequest("<Alice> @ControlMe 请帮我采六个白桦原木", "ControlMe"), goal);
  assert.match(collectionRequest("<Alice> @ControlMe 采 65 个白桦原木", "ControlMe").reply, /1 到 64/u);
  assert.match(collectionRequest("<Alice> @ControlMe 采 6 个原木", "ControlMe").reply, /哪种/u);
  assert.equal(collectionRequest("<Alice> @ControlMe 我已经采 6 个白桦原木", "ControlMe"), null);
  assert.deepEqual(collectionRequest("<Alice> @ControlMe 砍64块金合欢木头", "ControlMe"), { itemId: "minecraft:acacia_log", quantity: 64 });
  assert.deepEqual(collectionRequest("<Alice> @ControlMe 砍树", "ControlMe"), { itemId: null, quantity: 16 });
});

test("unnumbered tree chopping pursues the default inventory gain across species", async (context) => {
  const { service, taskState, settle, messages } = await fixture(context, (args, _toolContext, inventory) => {
    assert.equal(args.itemId, undefined);
    assert.equal(args.quantity, 16);
    inventory.birch += 4;
    inventory.oak += 12;
    return { ok: true };
  });
  await service.processChatEvent({ text: "<Alice> @ControlMe 砍树", time: "10:00:00" });
  await settle();
  assert.equal(taskState.list()[0].status, "succeeded");
  assert.match(messages.at(-1).text, /核验增加 16/u);
});

test("the same player can specify acacia immediately after a request for 64 logs", async (context) => {
  const { service, state, goals, window, taskState, settle, messages } = await fixture(context, (args, _toolContext, inventory) => {
    assert.equal(args.itemId, acacia);
    assert.equal(args.quantity, 64);
    assert.equal(args.maxMinutes, 10);
    inventory.acacia += 64;
    return { ok: true };
  });
  const request = collectionRequest("@ControlMe 砍64块木头", "ControlMe");
  const species = collectionRequest("@ControlMe 金合欢", "ControlMe");
  await service.processChatEvent({ text: "<[Alice head]Alice> @ControlMe 砍64块木头", time: "10:00:00" });
  assert.match(messages.at(-1).text, /64/u);
  assert.equal(await goals.resolveRequest(window, species, { speaker: "Bob" }, account), null);
  assert.equal(await goals.resolveRequest(window, species, { speaker: "Alice", recipient: "ControlMe" }, account), null);
  await service.processChatEvent({ text: "<Alice> @ControlMe 金合欢", time: "10:00:01" });
  await settle();
  assert.equal(taskState.list()[0].status, "succeeded");
  assert.match(messages.at(-1).text, /核验增加 64 个金合欢原木/u);
  assert.equal(await goals.resolveRequest(window, species, { speaker: "Alice" }, account), null);
  await goals.resolveRequest(window, request, { speaker: "Alice" }, account);
  state.world = "minecraft:the_nether";
  assert.equal(await goals.resolveRequest(window, species, { speaker: "Alice" }, account), null);
});

test("chat acknowledges a background goal and sends one verified result to the companion", async (context) => {
  const { service, messages, taskState, settle, eventQueue, window, state } = await fixture(context, (args, _toolContext, inventory) => {
    assert.equal(args.itemId, birch);
    assert.equal(args.quantity, 6);
    inventory.birch += 6;
    return { ok: true };
  });
  eventQueue.publish("chat.message", { chat: { text: "<Alice> @ControlMe 采 6 个白桦原木", time: "10:15:00" } }, { windowId: window.id });
  await service.drainEvents();
  assert.deepEqual(messages.map(({ text }) => text), ["已接下采集目标：6 个白桦原木。有结果后我会汇报。"]);
  await settle();
  assert.deepEqual(messages.map(({ window: id }) => id), [window.id, window.id]);
  assert.match(messages[1].text, /背包已核验增加 6 个白桦原木/u);
  const [task] = taskState.list({ kind: COLLECTION_GOAL });
  assert.equal(task.status, "succeeded");
  assert.equal(task.progress.baseline, 12);
  assert.ok(task.progress.reportedAt);
  eventQueue.publish("minecraft.snapshot", { observation: { state } }, { windowId: window.id });
  await service.drainEvents();
  assert.equal(messages.length, 2);
});

test("a successful tool response and other items cannot satisfy an unfulfilled inventory target", async (context) => {
  const { goals, window, taskState, settle, messages } = await fixture(context, (_args, _toolContext, inventory) => {
    inventory.oak += 6;
    inventory.birch += 2;
    return { ok: true, collected: 6 };
  });
  const task = await goals.accept(window, goal, account);
  await settle();
  const final = taskState.get(task.id);
  assert.equal(final.status, "failed");
  assert.equal(final.progress.collected, 2);
  assert.match(messages[0].text, /未完成.*2\/6/u);
});

test("full bags, a wrong account and live companion commands are rejected by the backend", async (context) => {
  const { goals, window, inventory, state, taskState, settle } = await fixture(context, () => assert.fail("must not chop"));
  await assert.rejects(goals.accept(window, goal, "other"), /绑定/u);
  state.follow = { active: true };
  await assert.rejects(goals.accept(window, goal, account), /其他游戏任务/u);
  delete state.follow;
  inventory.full = true;
  const task = await goals.accept(window, goal, account);
  await settle();
  assert.equal(taskState.get(task.id).failure.category, "inventory_full");
});

test("server rejection is reported as failure without retry", async (context) => {
  const { goals, window, taskState, settle, messages } = await fixture(context, () => ({
    ok: false, executionError: "服务器拒绝破坏此方块", failure: { category: "tree_chopping" },
  }));
  const task = await goals.accept(window, goal, account);
  await settle();
  assert.equal(taskState.get(task.id).status, "failed");
  assert.equal(taskState.resumable().length, 0);
  assert.match(messages[0].text, /服务器拒绝破坏此方块/u);
});

test("cancelling retains ownership until the atomic handler has finished cleanup", { timeout: 5000 }, async (context) => {
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const { goals, window, settle, messages } = await fixture(context, async (_args, { signal }) => {
    started.resolve();
    await once(signal, "abort");
    aborted.resolve();
    await cleanup.promise;
    return { ok: false, cancelled: true };
  });
  const task = await goals.accept(window, goal, account);
  await started.promise;
  const stopping = goals.cancel(task);
  await aborted.promise;
  await assert.rejects(goals.runWrite(window, () => assert.fail("must not write")), /正在执行/u);
  cleanup.resolve();
  assert.equal((await stopping).status, "cancelled");
  await settle();
  assert.match(messages[0].text, /已取消/u);
});

test("disconnect and restart preserve the original baseline for explicit same-world resume", { timeout: 5000 }, async (context) => {
  const started = Promise.withResolvers();
  const { goals, window, state, inventory, taskState, eventQueue, settle, messages, reopen } = await fixture(context, async (args, { signal }, bag) => {
    if (args.quantity === 6) {
      bag.birch += 3;
      started.resolve();
      await once(signal, "abort");
      return { ok: false, cancelled: true };
    }
    assert.equal(args.quantity, 3);
    bag.birch += args.quantity;
    return { ok: true };
  });
  const task = await goals.accept(window, goal, account);
  await started.promise;
  state.connected = false;
  eventQueue.publish("minecraft.disconnected", {}, { windowId: window.id });
  await settle();
  assert.equal(taskState.get(task.id).status, "interrupted");
  assert.equal(messages.length, 0);
  await taskState.update(task.id, { status: "running" });
  const restored = await reopen();
  await restored.recover();
  const interrupted = restored.taskState.get(task.id);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(inventory.birch, 15);
  state.connected = true;
  state.world = "minecraft:the_nether";
  const newWindow = { id: "restarted" };
  await assert.rejects(restored.resume(interrupted, newWindow), /维度已变更/u);
  state.world = "minecraft:overworld";
  const resumed = await restored.resume(interrupted, newWindow);
  assert.equal(resumed.result.accepted, true);
  await restored.active.get(newWindow.id)?.done;
  assert.equal(restored.taskState.get(task.id).status, "succeeded");
  assert.equal(restored.taskState.get(task.id).progress.collected, 6);
  assert.equal(inventory.birch, 18);
});

test("a single-player collection stops before acting in a different save", async (context) => {
  const { window, state, goals, settle, taskState } = await fixture(context, async (_args, toolContext) => {
    state.localWorldId = "44444444-4444-4444-8444-444444444444";
    await toolContext.beforeCollectionAction();
    assert.fail("cannot act in a different save");
  });
  delete state.serverAddress;
  Object.assign(state, { localWorldId, accountId: account });
  const task = await goals.accept(window, goal, account);
  await settle();
  assert.equal(taskState.get(task.id).status, "interrupted");
  await assert.rejects(goals.resume(taskState.get(task.id), window), /已变更/u);
});

async function verifyDashboardCollection(context, { singlePlayer = false, mining = false, modelMining = false } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-collection-dashboard-"));
  const configPath = path.join(directory, "config.json");
  const companionLog = path.join(directory, "companion.log");
  const playerLog = path.join(directory, "player.log");
  const dimension = "minecraft:overworld";
  const position = { x: 0, y: 64, z: 0 };
  const blockId = mining ? "minecraft:iron_ore" : birch;
  const itemId = mining ? "minecraft:raw_iron" : birch;
  const logs = Array.from({ length: 6 }, (_, index) => ({ ...position, x: 1, y: 64 + index, dimension, blockId, visible: true, inReach: true, treeCandidate: !mining }));
  const messages = [];
  const breaks = [];
  const scanKinds = [];
  const modelRequests = [];
  const { promise: allowBreak, resolve: releaseBreak } = Promise.withResolvers();
  let child;
  let count = 12;
  const mod = createServer(async (request, response) => {
    const player = request.headers.authorization === "Bearer player-token";
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const args = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    const reply = { ok: true };
    if (request.url === "/v1/chat/completions" && modelMining) {
      modelRequests.push(args);
      const modelCall = (id, params) => ({ id, type: "function", function: { name: "minecraft_mining", arguments: JSON.stringify(params) } });
      const feedback = args.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
      const message = feedback.length === 0 ? { tool_calls: [modelCall("start", {
        action: "start", targetBlocks: [blockId, "minecraft:deepslate_iron_ore"], quantity: 8, taskId: "current",
      })] }
        : feedback.length === 1 ? { tool_calls: [modelCall("status", { action: "status", taskId: feedback[0].taskId })] }
          : { content: "已启动寻矿，正在采集铁矿。" };
      reply.choices = [{ message }];
    } else if (["/state", "/health"].includes(request.url)) {
      const accountId = player ? "22222222-2222-4222-8222-222222222222" : account;
      const worldIdentity = singlePlayer && !player ? { localWorldId } : { serverAddress: "example.test" };
      Object.assign(reply, { connected: true, accountId, playerUuid: accountId, world: dimension, ...worldIdentity });
    }
    else if (request.url === "/environment") Object.assign(reply, { dimension, position, nearbyEntities: [] });
    else if (request.url === "/inventory") reply.items = [{ slot: 0, itemId, count }];
    else if (request.url === "/blocks/scan") {
      if (!mining) assert.equal(args.treeOnly, true);
      scanKinds.push(args.blocks);
      Object.assign(reply, { dimension, blocks: logs });
    }
    else if (request.url === "/ore/quote" && mining) Object.assign(reply, {
      dimension, quotes: [{ here: true, stand: position, travelTicks: 0, ores: [{ ...logs[0], miningTicks: 20, pickupTicks: 10 }] }],
    });
    else if (request.url === "/blocks/break") {
      if (!mining) assert.equal(args.treeHarvest, true);
      breaks.push({ player, itemId: args.expectedBlockId });
      if (modelMining) await allowBreak;
      count += mining ? 8 : 1;
      reply.action = { id: String(count), active: false, state: "completed", changed: true };
    } else if (request.url === "/chat") messages.push({ player, text: args.message });
    response.end(JSON.stringify(reply));
  }).listen(0, "127.0.0.1");
  context.after(async () => {
    releaseBreak();
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill();
      await exit;
    }
    await new Promise((resolve) => mod.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await once(mod, "listening");
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const window = { id: "companion", token: "companion-token", port: mod.address().port, logPath: companionLog };
  await Promise.all([
    writeFile(path.join(directory, "companion.json"), JSON.stringify(window), "utf8"),
    writeFile(path.join(directory, "player.json"), JSON.stringify({ ...window, id: "player", token: "player-token", logPath: playerLog }), "utf8"),
    writeFile(configPath, JSON.stringify({ enabled: true, triggerName: "ControlMe", companionAccountId: singlePlayer ? null : account, windowId: window.id, apiKey: "test-key",
      ...(modelMining ? { baseUrl: `http://127.0.0.1:${window.port}/v1` } : {}) }), "utf8"),
    writeFile(companionLog, "", "utf8"),
    writeFile(playerLog, "", "utf8"),
  ]);
  child = spawn(process.execPath, ["ControlMe-dashboard.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CONTROLME_DASHBOARD_HOST: "127.0.0.1", CONTROLME_DASHBOARD_PORT: String(port), CONTROLME_REGISTRY_DIR: directory,
      CONTROLME_CONFIG_PATH: configPath, CONTROLME_TASKS_PATH: path.join(directory, "tasks.json"), CONTROLME_KNOWLEDGE_PATH: path.join(directory, "knowledge.json"),
      CONTROLME_EXPERIENCE_PATH: path.join(directory, "experience.json"), CONTROLME_TRACES_DIR: path.join(directory, "traces") },
  });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
  const base = new URL("http://127.0.0.1");
  base.port = String(port);
  const get = async (route) => (await fetch(new URL(route, base))).json();
  const until = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!(await predicate())) {
      assert.ok(Date.now() < deadline, JSON.stringify({ messages, breaks, scanKinds }));
      await delay(50);
    }
  };
  await until(async () => (await get("/api/events")).events?.some((event) => event.type === "minecraft.snapshot" && event.windowId === window.id));
  const sender = singlePlayer ? "<[LocalPlayer head]LocalPlayer>" : "<Alice>";
  const command = modelMining ? "挖点儿铁矿，然后回到地面上" : mining ? "开始挖矿" : "采 6 个白桦原木";
  const instruction = "[12:00:00] [Render thread/INFO]: [CHAT] " + sender + " @ControlMe " + command + "\n";
  await appendFile(playerLog, instruction.replace("6 个", "1 个"), "utf8");
  await appendFile(companionLog, instruction, "utf8");
  if (modelMining) {
    await until(() => messages.length === 1 && breaks.length === 1);
    assert.match(messages[0].text, /已启动寻矿/u);
    assert.equal(modelRequests.length, 3);
    for (const request of modelRequests) {
      assert.deepEqual(request.tools.map(({ function: tool }) => tool.name), ["minecraft_mining", "minecraft_request_tools"]);
    }
    const [started, checked] = modelRequests[2].messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
    assert.equal(started.status, "running");
    assert.match(started.taskId, /^[0-9a-f-]{36}$/u);
    assert.equal(checked.task.id, started.taskId);
    assert.equal(checked.status, "running");
    assert.equal(checked.task.progress.collected, 0);
    releaseBreak();
    await until(async () => (await get("/api/tasks")).tasks.some((task) => task.id === started.taskId && task.status === "succeeded"));
    assert.deepEqual(breaks, [{ player: false, itemId: blockId }]);
    const targetBlocks = [blockId, "minecraft:deepslate_iron_ore"];
    assert.deepEqual(scanKinds, [targetBlocks, targetBlocks]);
    return;
  }
  await until(() => messages.length === 2);
  assert.deepEqual(messages.map(({ player }) => player), [false, false]);
  if (mining) {
    assert.match(messages[0].text, /已开始自动寻矿/u);
    assert.match(messages[1].text, /背包已核验增加 8 个目标矿物/u);
    assert.deepEqual(breaks, [{ player: false, itemId: blockId }]);
    assert.equal(scanKinds[0].length, 16);
    const [{ id }] = (await get("/api/conversations")).traces;
    const { trace } = await get("/api/conversations/" + id);
    assert.equal(trace.rounds, 0);
    assert.ok(trace.events.some((event) => event.type === "goal.accepted" && event.data.taskId));
  } else {
    assert.match(messages[0].text, /已接下采集目标/u);
    assert.match(messages[1].text, /背包已核验增加 6 个白桦原木/u);
    assert.deepEqual(breaks, Array.from({ length: 6 }, () => ({ player: false, itemId: birch })));
    assert.deepEqual(scanKinds, [[birch]]);
  }
  const tasks = (await get("/api/tasks")).tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].kind, mining ? "ore_exploration" : COLLECTION_GOAL);
  assert.equal(tasks[0].status, "succeeded");
}

test("dashboard reads the companion log and completes the typed goal through the Mod HTTP bridge", { timeout: 10000 }, verifyDashboardCollection);

test("dashboard accepts the local player's own @ message in single-player and reports the result", { timeout: 10000 }, (context) => verifyDashboardCollection(context, { singlePlayer: true }));

test("开始挖矿直接通过后台寻矿接单、采集并回报，不调用模型", { timeout: 10000 }, (context) => verifyDashboardCollection(context, { singlePlayer: true, mining: true }));

test("模型发起和查询挖矿后，后端独立完成并核验采集", { timeout: 10000 }, (context) => verifyDashboardCollection(context, { singlePlayer: true, mining: true, modelMining: true }));
