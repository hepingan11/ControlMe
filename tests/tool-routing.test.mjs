import test from "node:test";
import assert from "node:assert/strict";
import { AutoReplyService, DEFAULT_CONFIG } from "../src/core/auto-reply.mjs";
import { createToolRouting } from "../src/core/minecraft-tool-routing.mjs";
import { serializeToolResult } from "../src/core/minecraft-model-context.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";

const window = { id: "test-window" };
const readTools = ["minecraft_observe", "minecraft_inventory", "minecraft_scan_blocks", "minecraft_recipes", "minecraft_blueprints", "minecraft_litematica_placements", "minecraft_build_status"];
const writeTools = ["minecraft_craft", "minecraft_chop_tree", "minecraft_build_blueprint", "minecraft_move_to", "minecraft_break_block", "minecraft_place_block", "minecraft_command", "minecraft_explore_for_ore"];
const expansionTool = "minecraft_request_tools";

function fixture() {
  const invoked = [];
  const registry = new ToolRegistry();
  for (const name of [...readTools, ...writeTools, "minecraft_tasks"]) {
    registry.register({ name, description: name, readOnly: readTools.includes(name), handler: () => { invoked.push(name); return { ok: true }; } });
  }
  registry.register({
    name: "minecraft_mining",
    description: "mining",
    parameters: { type: "object", properties: { action: { enum: ["start", "status"] } }, required: ["action"] },
    handler: ({ action }) => { invoked.push(action); return { ok: true }; },
  });
  const service = new AutoReplyService({ toolRegistry: registry });
  service.config = { ...DEFAULT_CONFIG, apiKey: "mock-key", maxToolRounds: 4 };
  return { service, registry, invoked };
}

function routed(registry, text) {
  return createToolRouting(text, registry).round().definitions.map(({ function: tool }) => tool.name);
}

function call(id, name, args = {}) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

test("chat, inventory, compound goals and blueprint status use different tool sets", () => {
  const { registry } = fixture();
  assert.deepEqual(routed(registry, "你好"), []);
  assert.deepEqual(routed(registry, "背包里有多少白桦原木"), ["minecraft_inventory"]);
  assert.deepEqual(routed(registry, "How much ore is in my inventory?"), ["minecraft_inventory"]);
  const compound = routed(registry, "做两把斧头再去砍树");
  assert.ok(compound.includes("minecraft_craft") && compound.includes("minecraft_chop_tree"));
  assert.ok(!compound.includes("minecraft_command") && !compound.includes("minecraft_build_blueprint"));
  assert.ok(!routed(registry, "看看蓝图建造进度").includes("minecraft_build_blueprint"));
  assert.ok(!routed(registry, "怎么合成木板").includes("minecraft_craft"));
});

test("unoffered tools and unrequested task mutations are rejected before invoking a handler", async () => {
  const { service, invoked } = fixture();
  const denied = [
    call("hidden-write", "minecraft_break_block"),
    call("read-only-task", "minecraft_tasks", { action: "cancel", taskId: "goal" }),
    call("read", "minecraft_inventory"),
  ];
  service.requestModel = async (state, definitions) => {
    assert.deepEqual(definitions.map(({ function: tool }) => tool.name), ["minecraft_inventory", "minecraft_tasks"]);
    if (state.messages.length === 2) return { choices: [{ message: { tool_calls: denied } }] };
    const outputs = state.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
    assert.match(outputs[0].executionError, /本轮授权/u);
    assert.match(outputs[1].executionError, /本轮未授权/u);
    assert.equal(outputs[2].ok, true);
    return { choices: [{ message: { content: "已查看背包。" } }] };
  };
  await service.generateReply("看看背包和任务进度", window);
  assert.deepEqual(invoked, ["minecraft_inventory"]);
});

test("live projection queries use a read-only tool in both execution modes", async () => {
  const { service, registry, invoked } = fixture();
  for (const question of ["看看游戏里已放置的投影", "当前选中的原理图放置在哪", "Where did I place the schematic?"]) {
    assert.deepEqual(routed(registry, question), ["minecraft_litematica_placements"]);
  }
  assert.ok(routed(registry, "放置一块石头").includes("minecraft_place_block"));
  const printing = routed(registry, "开始打印建造它");
  assert.ok(printing.includes("minecraft_litematica_placements") && printing.includes("minecraft_build_blueprint"));

  service.requestModel = async (state, definitions) => {
    assert.deepEqual(definitions.map(({ function: tool }) => tool.name), ["minecraft_litematica_placements"]);
    if (!state.messages.some(({ role }) => role === "tool")) {
      return { choices: [{ message: { tool_calls: [call("placement-query", "minecraft_litematica_placements")] } }] };
    }
    return { choices: [{ message: { content: "已查看投影" } }] };
  };
  await service.generateReply("看看游戏里已放置的投影", window);
  assert.deepEqual(invoked.splice(0), ["minecraft_litematica_placements"]);

  service.config.executionMode = "commands";
  let rounds = 0;
  service.requestModel = async (state) => {
    assert.match(JSON.stringify(state.messages[0]), /Allowed primitive commands: litematica_placements\./u);
    const commands = rounds++ === 0 ? [{ op: "litematica_placements", args: {} }, { op: "place_block", args: {} }] : [];
    return { choices: [{ message: { content: JSON.stringify({ commands, reply: "已查看投影" }) } }] };
  };
  await service.generateReply("看看游戏里已放置的投影", window);
  assert.deepEqual(invoked, ["minecraft_litematica_placements"]);
});

test("mining questions use the job tool and status requests cannot trigger mining in either mode", async () => {
  const { service, registry, invoked } = fixture();
  assert.deepEqual(routed(registry, "请挖掉铁矿"), ["minecraft_mining"]);
  assert.deepEqual(routed(registry, "怎么挖矿"), []);
  const status = createToolRouting("查看挖矿进度", registry).round();
  assert.deepEqual(status.definitions[0].function.parameters.properties.action.enum, ["status"]);
  const otherStatus = createToolRouting("铁矿挖完了吗？", registry).round();
  assert.deepEqual(otherStatus.definitions[0].function.parameters.properties.action.enum, ["status"]);
  assert.match(status.check({ name: "minecraft_mining" }, { action: "start" }).executionError, /未授权/u);
  for (const name of ["minecraft_scan_blocks", "minecraft_move_to", "minecraft_break_block", "minecraft_explore_for_ore"]) {
    assert.match(status.check({ name }, {}).executionError, /未获本轮授权/u);
  }

  service.config.executionMode = "commands";
  service.requestModel = async (state) => {
    assert.match(JSON.stringify(state.messages[0]), /Allowed primitive commands: mining\./u);
    if (state.messages.length === 2) return { choices: [{ message: { content: JSON.stringify({
      commands: [
        { op: "break_block", args: {} },
        { op: "mining", args: { action: "start" } },
        { op: "mining", args: { action: "status" } },
      ],
    }) } }] };
    assert.match(state.messages.at(-1).content, /本轮未授权该挖矿操作/u);
    return { choices: [{ message: { content: '{"reply":"已查看挖矿进度。"}' } }] };
  };
  await service.generateReply("查看挖矿进度", window);
  assert.deepEqual(invoked, ["status"]);
});

test("the one-shot expansion makes only the chosen read-only tools callable next round", async () => {
  const { service, invoked } = fixture();
  let round = 0;
  service.requestModel = async (state, definitions) => {
    round++;
    const names = definitions.map(({ function: tool }) => tool.name);
    if (round === 1) {
      assert.deepEqual(names, ["minecraft_observe", expansionTool]);
      return { choices: [{ message: { tool_calls: [
        call("expand-write", expansionTool, { group: "craft" }),
        call("expand-inventory", expansionTool, { group: "inventory" }),
        call("expand-second", expansionTool, { group: "blocks" }),
        call("early-read", "minecraft_inventory"),
      ] } }] };
    }
    assert.deepEqual(names, ["minecraft_observe", "minecraft_inventory"]);
    if (round === 2) {
      const outputs = state.messages.filter(({ role }) => role === "tool").map(({ content }) => JSON.parse(content));
      assert.equal(outputs[0].ok, false);
      assert.deepEqual(outputs[1].nextRoundTools, ["minecraft_inventory"]);
      assert.equal(outputs[2].ok, false);
      assert.equal(outputs[3].ok, false);
      return { choices: [{ message: { tool_calls: [call("ready-read", "minecraft_inventory")] } }] };
    }
    return { choices: [{ message: { content: "已查看背包，请告诉我具体目标。" } }] };
  };
  await service.generateReply("帮我处理游戏里的情况", window);
  assert.equal(round, 3);
  assert.deepEqual(invoked, ["minecraft_inventory"]);
});

test("scan and task feedback retain actionable summaries and omit unrelated data", () => {
  const common = Array.from({ length: 22 }, (_, x) => ({ blockId: "minecraft:stone", x, y: 64, z: 0, visible: false, inReach: false, distance: x }));
  const preferred = { ...common[0], blockId: "minecraft:iron_ore", x: 24, visible: true, inReach: true };
  const scan = JSON.parse(serializeToolResult("minecraft_scan_blocks", { ok: true, matchedCount: 50, blocks: [...common, preferred] }, window.id));
  assert.deepEqual(scan.blocks[0], preferred);
  assert.equal(scan.blocks.length, 12);
  assert.equal(scan.matchedCount, 50);
  assert.equal(scan.truncated, true);
  assert.equal(common.length, 22);
  const task = { id: "only-this-window", windowId: window.id, status: "failed", params: { largeConfig: "should stay on backend" }, progress: { collected: 2 }, failure: { category: "inventory_full", reason: "背包已满" } };
  const tasks = JSON.parse(serializeToolResult("minecraft_tasks", { tasks: [task, { ...task, id: "other", windowId: "another-window" }] }, window.id)).tasks;
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, task.id);
  assert.equal(tasks[0].progress.collected, 2);
  assert.equal(tasks[0].failure.reason, "背包已满");
  assert.equal(tasks[0].params, undefined);
});

test("request tracing reports measured bytes of the actual provider payload", async (context) => {
  const { service } = fixture();
  service.selectTargetWindow = async () => window;
  const original = globalThis.fetch;
  context.after(() => { globalThis.fetch = original; });
  let actual;
  let attempts = 0;
  globalThis.fetch = async (_url, options) => {
    actual = options.body;
    if (attempts++ === 0) throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    return Response.json({ choices: [{ message: { content: "你好！" } }], usage: { prompt_tokens: 123 } });
  };
  await service.processChatEvent({ time: "12:00:00", text: "<Alex> @ControlMe 你好" });
  const trace = service.traces.get(service.traces.list()[0].id);
  assert.equal(attempts, 2);
  assert.ok(trace.events.some(({ type }) => type === "model.retry"));
  const { data } = trace.events.find(({ type }) => type === "model.request");
  assert.equal(data.requestBytes, Buffer.byteLength(actual));
  assert.equal(data.toolCount, 0);
  assert.equal(data.toolSchemaBytes, 0);
  assert.equal(JSON.parse(actual).tools, undefined);
  assert.equal(trace.usage.input, 123);
});
