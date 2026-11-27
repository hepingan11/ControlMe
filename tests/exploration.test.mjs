import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { exploreForOre, registerExplorationTools, validateExplorationPlan } from "../src/skills/minecraft-exploration-tools.mjs";
import { TaskStateStore } from "../src/core/task-state.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";
import { EventQueue } from "../src/core/event-queue.mjs";
import { miningChatRequest } from "../src/skills/minecraft-mining-chat.mjs";
import { rankOreQuotes } from "../src/skills/minecraft-ore-planning.mjs";

const dimension = "minecraft:overworld";
const iron = "minecraft:iron_ore";

test("用总耗时除以收益选站，并只为共享遮挡计费一次", () => {
  const ore = (x) => ({ x, y: 64, z: 0, blockId: iron, miningTicks: 20, pickupTicks: 10 });
  const candidates = [ore(1), ore(3), ore(4), ore(5)];
  const opening = { x: 2, y: 64, z: 0, blockId: "minecraft:stone", ticks: 18 };
  const quotes = [
    { stand: { x: 0, y: 64, z: 0 }, here: true, travelTicks: 0, ores: [{ ...candidates[0], opening }] },
    { stand: { x: 2, y: 64, z: 1 }, travelTicks: 25, ores: candidates.slice(1).map((block) => ({ ...block, opening })) },
  ];
  const [best] = rankOreQuotes(quotes, candidates, 3);
  assert.equal(best.stand.x, 2);
  assert.equal(best.gain, 3);
  assert.equal(best.totalTicks, 133);
  assert.equal(best.score, 133 / 3);
  assert.equal(rankOreQuotes(quotes, candidates, 1)[0].stand.x, 0);
  assert.deepEqual(rankOreQuotes(quotes, candidates, 3, { allowOpening: false }), []);
});

test("垫高按每块 0.1 秒计入总成本，回收另算，并和直接开挖比较", () => {
  const low = { x: 1, y: 64, z: 0, blockId: iron, miningTicks: 20, pickupTicks: 10 };
  const high = { ...low, y: 70 };
  const pillar = { height: 2, material: "minecraft:dirt", recoveryTicks: 22 };
  const quotes = [
    { stand: { x: 0, y: 64, z: 0 }, here: true, travelTicks: 0, ores: [{ ...high, pillar }] },
    { stand: { x: 2, y: 64, z: 0 }, travelTicks: 30, ores: [low] },
  ];
  const best = rankOreQuotes(quotes, [low, high], 1)[0];
  assert.equal(best.target.y, 70);
  assert.equal(best.pillar.placementTicks, 4);
  assert.equal(best.totalTicks, 56);
  assert.equal(rankOreQuotes(quotes.slice(1), [low, high], 1)[0].target.y, 64);
});

test("垫高报价失效后跳过该矿，改挖无需垫高的目标", async () => {
  const position = { x: 0, y: 64, z: 0 };
  const low = { ...position, x: 2, dimension, blockId: iron, miningTicks: 50, pickupTicks: 10 };
  const high = { ...low, y: 70, miningTicks: 10 };
  const calls = [];
  let collected = 0;
  let hasMaterial = true;
  const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1 }, { api: {
    async getInventory() { return { items: [{ itemId: "minecraft:raw_iron", count: collected }] }; },
    async getEnvironment() { return { dimension, position }; },
    async scanBlocks() { return { dimension, blocks: [low, high] }; },
    async quoteOreStands() {
      const ores = hasMaterial ? [low, { ...high, pillar: { height: 1, material: "minecraft:dirt", recoveryTicks: 14 } }] : [low];
      return { dimension, quotes: [{ here: true, stand: position, travelTicks: 0, ores }] };
    },
    async moveTo() { assert.fail("both plans start from the current position"); },
    async breakBlock(_window, args, options) {
      calls.push([args.y, options.orePillar]);
      if (args.y === high.y) {
        hasMaterial = false;
        throw new Error("寻矿垫高报价已变化");
      }
      collected++;
      return { action: { state: "completed", changed: true } };
    },
  } });
  assert.equal(result.ok, true, result.executionError);
  assert.deepEqual(calls, [[70, { height: 1, material: "minecraft:dirt" }], [64, null]]);
});

test("去往评分更优的站位，复核后只开一块遮挡并重新估价", async () => {
  const origin = { x: 0, y: 64, z: 0 };
  const far = { ...origin, x: 5 };
  const ore = { ...origin, x: 6, blockId: iron, dimension, visible: false, inReach: false };
  const otherOre = { ...ore, x: 7 };
  const obstacle = { ...far, y: 65, z: 1, blockId: "minecraft:stone", ticks: 12 };
  const calls = [];
  let moved = false;
  let opened = false;
  let collected = 0;
  const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1 }, {
    api: {
      async getInventory() { return { items: [{ itemId: "minecraft:raw_iron", count: collected }] }; },
      async getEnvironment() { return { dimension, position: moved ? far : origin }; },
      async scanBlocks() { return { dimension, blocks: [ore, otherOre] }; },
      async quoteOreStands(_window, { stands }) {
        calls.push(stands.length ? "quote" : "verify");
        const ores = [ore, otherOre].map((block) => ({
          ...block, miningTicks: 20, pickupTicks: 10, opening: opened ? undefined : obstacle,
        }));
        return { dimension, quotes: [{ here: moved, stand: far, travelTicks: moved ? 0 : 25, ores }] };
      },
      async moveTo(_window, args) {
        assert.equal(args.x, far.x);
        calls.push("move");
        moved = true;
        return { move: { state: "completed" } };
      },
      async breakBlock(_window, { expectedBlockId }, options) {
        if (expectedBlockId === obstacle.blockId) {
          assert.equal(options.safeOreOpening, true);
          calls.push("open");
          opened = true;
        } else {
          assert.ok(opened);
          calls.push("mine");
          collected++;
        }
        return { action: { state: "completed", changed: true } };
      },
    },
  });
  assert.equal(result.ok, true, result.executionError);
  assert.deepEqual(calls, ["quote", "move", "verify", "open", "quote", "mine"]);
  assert.equal(result.pathBlocksBroken, 1);
});

test("有步行路线时也比较开路成本，仅执行更快的方案", async (t) => {
  for (const openingTicks of [20, 95]) await t.test("开路成本 " + openingTicks, async () => {
    const start = { x: 0, y: 64, z: 0 };
    const stand = { ...start, x: 7 };
    const ore = { ...stand, x: 8, blockId: iron, dimension, miningTicks: 20, pickupTicks: 10 };
    const obstacle = { ...start, x: 1, blockId: "minecraft:stone" };
    let position = start;
    let opened = false;
    let collected = false;
    const calls = [];
    const result = await exploreForOre({ id: "window" }, { targetBlocks: [iron], quantity: 1 }, { api: {
      async getEnvironment() { return { dimension, position }; },
      async getInventory() { return { items: collected ? [{ itemId: "minecraft:raw_iron", count: 1 }] : [] }; },
      async scanBlocks() { return { dimension, blocks: [ore] }; },
      async quoteOreStands(_window, args) {
        if (args.shortcutStand) {
          calls.push("compare");
          assert.deepEqual(args.shortcutStand, stand);
          return opened ? { dimension } : { dimension, shortcut: { obstacle, walkingTicks: 100, shortcutTicks: 35, openingTicks, cuts: 1 } };
        }
        return { dimension, shortcutSupported: true, quotes: [{
          here: position === stand, stand, travelTicks: position === stand ? 0 : opened ? 35 : 100, ores: [ore],
        }] };
      },
      async moveTo(_window, point) {
        calls.push("move");
        assert.equal(point.x, stand.x);
        position = stand;
        return { move: { state: "completed" } };
      },
      async breakBlock(_window, args, options) {
        if (args.expectedBlockId === obstacle.blockId) {
          assert.equal(opened, false);
          assert.equal(options.safeOreOpening, true);
          calls.push("clear");
          opened = true;
        } else {
          calls.push("mine");
          collected = true;
        }
        return { action: { state: "completed", changed: true } };
      },
    } });
    assert.equal(result.ok, true, result.executionError);
    assert.deepEqual(calls, openingTicks === 20 ? ["compare", "clear", "compare", "move", "mine"] : ["compare", "move", "mine"]);
    assert.equal(result.pathBlocksBroken, openingTicks === 20 ? 1 : 0);
  });
});

test("聊天入口只接收明确采矿指令，并保留附近模式和停止", () => {
  const parse = (text) => miningChatRequest("@Guiwuli " + text, "Guiwuli");
  assert.equal(parse("开始挖矿").action, "explore");
  assert.deepEqual(parse("帮我挖 3 块铁矿").plan.targetBlocks, [iron, "minecraft:deepslate_iron_ore"]);
  assert.equal(parse("挖附近").action, "nearby");
  assert.equal(parse("停止挖矿").action, "stop");
  assert.equal(parse("如何开始挖矿？"), null);
});

function fakeGame({ hidden = false, targetAfterExplore = false, noTarget = false } = {}) {
  const calls = [];
  const position = { x: 0, y: 64, z: 0 };
  let rawIron = 0;
  let moved = false;
  let broken = false;
  let scanCount = 0;
  const target = { x: targetAfterExplore ? 9 : 10, y: 64, z: 0, blockId: iron };
  return {
    calls,
    api: {
      async getEnvironment() { calls.push("environment"); return { ok: true, dimension, position: { ...position } }; },
      async getInventory() { calls.push("inventory"); return { ok: true, items: rawIron ? [{ itemId: "minecraft:raw_iron", count: rawIron }] : [] }; },
      async scanBlocks(_window, args) {
        calls.push(`scan:${args.radius}`); scanCount += 1;
        if (noTarget) return { ok: true, dimension, blocks: [] };
        if (targetAfterExplore && !moved) return { ok: true, dimension, blocks: [] };
        if (targetAfterExplore && moved) return { ok: true, dimension, blocks: [{ ...target, visible: true, inReach: true, distance: 1 }] };
        if (scanCount === 1) return { ok: true, dimension, blocks: [] };
        return { ok: true, dimension, blocks: [{ ...target, visible: hidden ? (args.radius === 4 || moved) : true, inReach: moved, distance: moved ? 1 : 10 }] };
      },
      async moveTo(_window, args) {
        calls.push(`move:${args.x},${args.y},${args.z}`); moved = true;
        position.x = args.x; position.y = args.y; position.z = args.z;
        return { ok: true, move: { state: "completed", active: false } };
      },
      async breakBlock(_window, args) {
        calls.push("break");
        assert.equal(args.expectedBlockId, iron);
        broken = true; rawIron += 1;
        return { ok: true, action: { state: "completed", active: false, changed: true } };
      },
    },
    state: () => ({ rawIron, moved, broken }),
  };
}

test("后端校验寻矿计划，只允许可核验掉落的矿石", () => {
  assert.equal(validateExplorationPlan({ targetBlocks: [iron], quantity: 2 }).quantity, 2);
  assert.throws(() => validateExplorationPlan({ targetBlocks: ["minecraft:stone"] }), /掉落核验/u);
  assert.throws(() => validateExplorationPlan({ scanRadius: 3 }), /scanRadius/u);
});

test("可见矿石执行：分阶段扫描 -> 移动 -> 重扫 -> 破坏 -> 背包核验", async () => {
  const game = fakeGame();
  const result = await exploreForOre({ id: "window-1" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 2 }, { api: game.api });
  assert.equal(result.ok, true);
  assert.equal(result.collected, 1);
  assert.deepEqual(game.calls, ["inventory", "environment", "scan:8", "scan:16", "move:10,64,0", "environment", "scan:4", "break", "environment", "inventory"]);
  assert.equal(game.state().broken, true);
});

test("被遮挡矿石不会直接破坏，先寻找观察点并重新确认可见性", async () => {
  const game = fakeGame({ hidden: true });
  const result = await exploreForOre({ id: "window-1" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 2 }, { api: game.api });
  assert.equal(result.ok, true);
  assert.ok(game.calls.indexOf("break") > game.calls.indexOf("scan:4"));
  assert.equal(game.state().broken, true);
});

test("开启穿墙挖掘后直接处理交互范围内的被遮挡矿石", async () => {
  const game = fakeGame();
  game.api.scanBlocks = async () => ({ dimension, blocks: [{ x: 2, y: 64, z: 0, blockId: iron, visible: false, inReach: true }] });
  game.api.moveTo = async () => assert.fail("交互范围内无需移动");
  const breakBlock = game.api.breakBlock;
  game.api.breakBlock = async (window, args, options) => {
    assert.equal(options.allowThroughWallMining, true);
    return breakBlock(window, args);
  };
  const result = await exploreForOre({ id: "window-1" }, { targetBlocks: [iron], quantity: 1 }, {
    api: game.api, getAllowThroughWallMining: () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.collected, 1);
});

test("当前区域没有目标时步行到探索航点，再次扫描并完成数量评估", async () => {
  const game = fakeGame({ targetAfterExplore: true });
  const result = await exploreForOre({ id: "window-1" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 1 }, { api: game.api });
  assert.equal(result.ok, true);
  assert.equal(result.progress.explorationSteps, 1);
  assert.equal(result.collected, 1);
  assert.ok(game.calls.some((call) => call.startsWith("move:")));
});

test("对角探索航点不超过移动上限，单次距离拒绝不会终止寻矿", async () => {
  let position = { x: -3507.9, y: 64.875, z: 616.9 };
  let attempts = 0;
  const result = await exploreForOre({ id: "window" }, { targetBlocks: [iron], maxExplorationSteps: 6 }, { api: {
    async getEnvironment() { return { dimension, position }; },
    async getInventory() { return { items: [] }; },
    async scanBlocks() { return { dimension, blocks: [] }; },
    async quoteOreStands() { assert.fail("no ore to quote"); },
    async moveTo(_window, point) {
      assert.ok(Math.hypot(point.x + 0.5 - position.x, point.y + 0.5 - position.y, point.z + 0.5 - position.z) <= 32);
      if (++attempts === 1) throw new Error("目标方块距离过远，最大允许距离为 32.0 格");
      position = { x: point.x + 0.85, y: point.y, z: point.z + 0.15 };
      return { move: { state: "completed" } };
    },
    async breakBlock() { assert.fail("a range error is not an obstruction"); },
  } });
  assert.equal(attempts, 6);
  assert.equal(result.failure.category, "target_not_found");
});

test("寻矿任务写入统一任务状态并可区分目标未找到", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mc-explore-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new TaskStateStore(path.join(dir, "tasks.json"));
  await store.load();
  const game = fakeGame({ noTarget: true });
  const result = await exploreForOre({ id: "window-1" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 1 }, { api: game.api, taskState: store });
  assert.equal(result.ok, false);
  assert.equal(result.failure.category, "target_not_found");
  assert.equal(store.get(result.taskId).status, "failed");
  assert.equal(store.get(result.taskId).progress.explorationSteps, 1);
});

test("寻矿工具注册到 ToolRegistry 并保持后端执行器边界", async () => {
  const registry = new ToolRegistry();
  const queue = new EventQueue();
  const game = fakeGame();
  registerExplorationTools(registry, { api: game.api, eventQueue: queue });
  assert.ok(registry.get("minecraft_explore_for_ore"));
  assert.equal(registry.get("minecraft_explore_for_ore").readOnly, false);
  const result = await registry.invoke("minecraft_explore_for_ore", { targetBlocks: [iron], quantity: 1 }, { window: { id: "window-1" } });
  assert.equal(result.ok, true);
  assert.ok(queue.recent(100).some((event) => event.type === "agent.task_progress" && event.data.kind === "ore_exploration"));
});

test("配置为 0 时可挖过 64 块，有限配置约束调试请求", async () => {
  const registry = new ToolRegistry();
  let limit = 0;
  let broken = 0;
  registerExplorationTools(registry, { getMaxBlocks: () => limit, api: {
    async getEnvironment() { return { dimension, position: { x: broken, y: 64, z: 0 } }; },
    async getInventory() { return { items: [{ itemId: "minecraft:raw_iron", count: broken }] }; },
    async scanBlocks() {
      return { dimension, blocks: [{ x: broken + 1, y: 64, z: 0, blockId: iron, visible: true, inReach: true }] };
    },
    async breakBlock() {
      broken++;
      return { action: { state: "completed", changed: true } };
    },
  } });
  const run = (args) => registry.invoke("minecraft_explore_for_ore", { targetBlocks: [iron], quantity: 65, ...args },
    { window: { id: "window-1" } });
  const unlimited = await run({});
  assert.equal(unlimited.ok, true, unlimited.executionError);
  assert.equal(unlimited.blocksBroken, 65);
  limit = 2;
  const limited = await run({ maxBlocks: 0 });
  assert.equal(limited.failure.category, "limit_reached");
  assert.equal(limited.progress.blocksBroken, 2);
});


test("空报价保留矿石目标，绕行受阻后可以核验并开路", async () => {
  const calls = [];
  let moved = false;
  let dropCollected = false;
  let pathOpened = false;
  const api = {
    async getInventory() {
      calls.push("inventory");
      return { ok: true, items: dropCollected ? [{ itemId: "minecraft:raw_iron", count: 1 }] : [] };
    },
    async getEnvironment() {
      calls.push("environment");
      return {
        ok: true,
        dimension,
        onGround: true,
        position: { x: moved ? 4 : 0, y: 64, z: 0 },
        nearbyEntities: dropCollected ? [] : [{ type: "minecraft:item", itemId: "minecraft:raw_iron", count: 1, x: 4, y: 64, z: 0, distance: 4 }],
      };
    },
    async scanBlocks(_window, args) {
      if (args.blocks.includes("minecraft:stone")) return { ok: true, dimension, blocks: [{ x: 1, y: 64, z: 0, dimension, blockId: "minecraft:stone", visible: true, inReach: true, distance: 1 }] };
      return { ok: true, dimension, blocks: [{ x: 4, y: 64, z: 0, blockId: iron, visible: moved, inReach: moved, distance: moved ? 1 : 4 }] };
    },
    async quoteOreStands() {
      calls.push("quote");
      return { dimension, quotes: [] };
    },
    async inspectBlocks(_window, { positions }) {
      return { dimension, blocks: positions.map((position) => {
        const solid = position.y < 64 || position.x === 1 && position.y === 64 && position.z === 0 && !pathOpened;
        return { position, loaded: true, collision: solid, air: !solid, blockId: solid ? "minecraft:stone" : "minecraft:air" };
      }) };
    },
    async moveTo(_window, args) {
      calls.push("move:" + args.x);
      if (!pathOpened) return { ok: false, move: { state: "stuck" }, executionError: "blocked" };
      moved = true;
      if (args.x === 4) dropCollected = true;
      return { ok: true, move: { state: "completed" } };
    },
    async breakBlock(_window, args, options) {
      calls.push("break:" + args.expectedBlockId);
      if (args.expectedBlockId === "minecraft:stone") {
        assert.equal(options.safeOreOpening, true);
        assert.deepEqual([args.x, args.y, args.z], [1, 64, 0]);
        pathOpened = true;
      }
      return { ok: true, action: { state: "completed", changed: true } };
    },
  };
  const result = await exploreForOre({ id: "window-1" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 1 }, { api });
  assert.equal(result.ok, true, JSON.stringify({ error: result.executionError, calls }));
  assert.equal(result.collected, 1);
  assert.equal(result.progress.pathBlocksBroken, 1);
  assert.ok(calls.includes("break:minecraft:stone"));
  assert.ok(calls.includes("break:minecraft:iron_ore"));
  assert.ok(calls.filter((item) => item === "move:4").length >= 1);
});

test("按 Mod 拾取报价走到安全站位，开路后复核并用背包确认", async (t) => {
  for (const mode of ["walk", "open", "blocked"]) await t.test(mode, async () => {
    const drop = { entityId: 12, type: "minecraft:item", itemId: "minecraft:raw_iron", x: 1.5, y: 63, z: 0.5 };
    const stand = { x: 1, y: 63, z: 0 };
    const calls = [];
    let opened = false;
    let pickedUp = false;
    const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 1 }, { api: {
      async getEnvironment() { return { dimension, onGround: true, position: { x: 0.5, y: 64, z: 0.5 }, nearbyEntities: pickedUp ? [] : [drop] }; },
      async getInventory() { return { items: pickedUp ? [{ itemId: drop.itemId, count: 1 }] : [] }; },
      async quoteOreStands(_window, args) {
        assert.deepEqual(args.pickupItems, [drop.entityId]);
        if (mode === "blocked") return { dimension };
        if (mode === "open" && !opened) {
          return { dimension, pickupOpening: { x: 1, y: 64, z: 0, blockId: "minecraft:stone", entityId: drop.entityId, landing: stand } };
        }
        if (opened) assert.deepEqual(args.pickupLanding, stand);
        return { dimension, pickup: { ...stand, standingY: 63.5, entityId: drop.entityId } };
      },
      async moveTo(_window, point, options) {
        if (mode === "blocked") {
          assert.equal(options.oreCenter, undefined);
          return { move: { state: "stuck" } };
        }
        calls.push("move");
        assert.deepEqual(point, { ...stand, dimension, distance: 0.5 });
        assert.equal(options.oreCenter, true);
        assert.equal(options.standingY, 63.5);
        pickedUp = true;
        return { move: { state: "completed" } };
      },
      async breakBlock(_window, block, options) {
        calls.push("open");
        assert.equal(block.expectedBlockId, "minecraft:stone");
        assert.deepEqual(options.pickupOpening, { entityId: drop.entityId, landing: stand });
        opened = true;
        return { action: { state: "completed", changed: true } };
      },
      async scanBlocks() { return { dimension, blocks: [] }; },
    } });
    assert.deepEqual(calls, mode === "blocked" ? [] : mode === "open" ? ["open", "move"] : ["move"]);
    assert.equal(result.ok, mode !== "blocked");
    assert.equal(result.progress.collected, mode === "blocked" ? 0 : 1);
    assert.equal(result.progress.pathBlocksBroken, mode === "open" ? 1 : 0);
    if (mode === "blocked") assert.equal(result.progress.pendingDrops[0].entityId, drop.entityId);
  });
});

test("拾取开路在执行中失效时重扫，其他安全停止仍结束任务", async (t) => {
  for (const safetyStop of [false, true]) await t.test(safetyStop ? "生命值过低" : "掉落物位置已变", async () => {
    const drop = { entityId: 984, type: "minecraft:item", itemId: "minecraft:raw_iron", x: 1.5, y: 64.7, z: 0.5 };
    const stand = { x: 1, y: 64, z: 0 };
    let quotes = 0;
    let breaks = 0;
    let pickedUp = false;
    const reason = safetyStop ? "玩家生命或饥饿值过低，已拒绝方块操作" : "拾取开路已不符合安全条件";
    const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1 }, { api: {
      async getEnvironment() {
        return { dimension, onGround: true, position: { x: 0.5, y: 64, z: 0.5 },
          nearbyEntities: pickedUp ? [] : [{ ...drop, y: breaks ? 64 : drop.y }] };
      },
      async getInventory() { return { items: pickedUp ? [{ itemId: drop.itemId, count: 1 }] : [] }; },
      async quoteOreStands(_window, args) {
        assert.deepEqual(args.pickupItems, [drop.entityId]);
        assert.equal(args.pickupLanding, undefined);
        if (++quotes === 1) return { dimension, pickupOpening: { ...stand, entityId: drop.entityId, landing: stand, blockId: "minecraft:stone" } };
        return { dimension, pickup: { ...stand, entityId: drop.entityId, standingY: 64 } };
      },
      async breakBlock() {
        breaks++;
        return { ok: false, action: { state: "safety_stop", changed: false, message: reason }, executionError: reason };
      },
      async moveTo() {
        pickedUp = true;
        return { move: { state: "completed" } };
      },
      async scanBlocks() { assert.fail("处理完当前掉落物前不应扫描新矿石"); },
    } });
    assert.equal(breaks, 1);
    assert.equal(quotes, safetyStop ? 1 : 2);
    assert.equal(result.ok, !safetyStop);
    assert.equal(result.progress.pathBlocksBroken, 0);
    assert.equal(result.progress.collected, safetyStop ? 0 : 1);
    if (safetyStop) assert.equal(result.executionError, reason);
  });
});

test("穿墙挖到掉落物却无法回收时暂缓同一矿簇", async () => {
  const ores = [2, 3].map((x) => ({ x, y: 64, z: 0, blockId: iron, inReach: true, visible: false }));
  const drop = { entityId: 28, type: "minecraft:item", itemId: "minecraft:raw_iron", x: 2.5, y: 63, z: 0.5 };
  const broken = [];
  const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 1 }, {
    getAllowThroughWallMining: () => true,
    api: {
      async getEnvironment() { return { dimension, onGround: true, position: { x: 0.5, y: 64, z: 0.5 }, nearbyEntities: broken.length ? [drop] : [] }; },
      async getInventory() { return { items: [] }; },
      async scanBlocks() { return { dimension, blocks: ores }; },
      async quoteOreStands() { return { dimension, quotes: [] }; },
      async moveTo() { return { move: { state: "stuck" } }; },
      async breakBlock(_window, block, options) {
        assert.equal(options.allowThroughWallMining, true);
        broken.push(block.x);
        return { action: { state: "completed", changed: true } };
      },
    },
  });
  assert.deepEqual(broken, [2]);
  assert.equal(result.ok, false);
  assert.deepEqual(result.progress.deferredVein, { x: 2, y: 64, z: 0 });
});

test("暴力挖矿执行 Mod 的逐步开路报价并重算路线", async () => {
  const ore = { x: 2, y: 62, z: 0 };
  const landing = { x: 0, y: 63, z: 0 };
  const stand = { x: 1, y: 63, z: 0 };
  let phase = 0;
  const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1, maxBlocks: 2 }, {
    getDirectOreMining: () => true,
    getAllowThroughWallMining: () => true,
    api: {
      async getEnvironment() { return { dimension, onGround: true, position: { x: phase < 2 ? 0.5 : 1.5, y: phase ? 63 : 64, z: 0.5 } }; },
      async getInventory() { return { items: phase === 3 ? [{ itemId: "minecraft:raw_iron", count: 1 }] : [] }; },
      async scanBlocks() { return { dimension, blocks: [{ ...ore, blockId: iron, visible: phase === 2 }] }; },
      async quoteOreStands(_window, args) {
        assert.deepEqual(args.directTargets, [ore]);
        assert.equal(args.maxCuts, phase ? 0 : 1);
        const step = [ { landing, obstacle: { ...landing, blockId: "minecraft:stone" } }, { landing: stand }, {} ][phase];
        return { dimension, directRoute: { ...step, target: ore, distance: 2 - phase } };
      },
      async moveTo(_window, point, options) {
        assert.equal(phase, 1);
        assert.deepEqual(point, { ...stand, dimension, distance: 0.5 });
        assert.equal(options.oreCenter, true);
        phase++;
        return { move: { state: "completed" } };
      },
      async breakBlock(_window, point, options) {
        if (phase === 0) {
          assert.equal(point.expectedBlockId, "minecraft:stone");
          assert.deepEqual(options.directOpening, { target: ore, landing });
        } else {
          assert.equal(phase, 2);
          assert.equal(point.expectedBlockId, iron);
          assert.equal(options.allowThroughWallMining, false);
        }
        phase++;
        return { action: { state: "completed", changed: true } };
      },
    },
  });
  assert.equal(result.ok, true, result.executionError);
  assert.equal(result.pathBlocksBroken, 1);
  assert.equal(result.collected, 1);
});

test("普通寻矿在无步行路线时连续开路并推进，余下预算可用于拾取", async () => {
  const ore = { x: 6, y: 60, z: 0 };
  const drop = { entityId: 91, type: "minecraft:item", itemId: "minecraft:raw_iron", x: 6.5, y: 60, z: 0.5 };
  const pickupStand = { x: 5, y: 60, z: 0 };
  const steps = [
    { x: 0, y: 63, z: 0 }, { x: 0, y: 62, z: 0 },
    { x: 1, y: 62, z: 0 }, { x: 1, y: 61, z: 0 }, { x: 1, y: 60, z: 0 },
    { x: 2, y: 60, z: 0 }, { x: 3, y: 60, z: 0 }, { x: 4, y: 60, z: 0 },
  ];
  let feet = { x: 0, y: 64, z: 0 };
  let cuts = 0;
  let step = 0;
  let oreBroken = false;
  let openingCleared = false;
  let collected = false;
  const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1, maxBlocks: 10 }, {
    getAllowThroughWallMining: () => true,
    api: {
      async getEnvironment() {
        return { dimension, onGround: true, position: { x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 },
          nearbyEntities: oreBroken && !collected ? [drop] : [] };
      },
      async getInventory() { return { items: collected ? [{ itemId: drop.itemId, count: 1 }] : [] }; },
      async scanBlocks() { return { dimension, blocks: oreBroken ? [] : [{ ...ore, blockId: iron, visible: false, inReach: true }] }; },
      async quoteOreStands(_window, args) {
        if (args.pickupItems) {
          assert.equal(step, steps.length);
          assert.equal(cuts, 9);
          if (openingCleared) {
            assert.deepEqual(args.pickupLanding, pickupStand);
            assert.equal(args.maxCuts, 0);
            return { dimension, pickupAdvance: { ...pickupStand, standingY: 60, entityId: drop.entityId } };
          }
          assert.equal(args.maxCuts, 1);
          return { dimension, pickupOpening: { ...pickupStand, blockId: "minecraft:stone", landing: pickupStand, entityId: drop.entityId } };
        }
        if (!args.directTargets) {
          assert.equal(step, 0);
          assert.equal(args.allowThroughWallMining, undefined);
          return { dimension, quotes: [] };
        }
        assert.deepEqual(args.directTargets, [ore]);
        assert.equal(args.maxCuts, 9 - cuts);
        const landing = steps[step];
        if (!landing) return { dimension, directRoute: { target: ore } };
        const obstacle = cuts > step ? undefined : { ...landing, blockId: "minecraft:stone" };
        return { dimension, directRoute: { target: ore, landing, obstacle } };
      },
      async breakBlock(_window, block, options) {
        if (options.pickupOpening) {
          assert.deepEqual(options.pickupOpening, { entityId: drop.entityId, landing: pickupStand });
          openingCleared = true;
        } else if (options.directOpening) {
          assert.deepEqual(options.directOpening, { target: ore, landing: steps[step] });
          cuts++;
          if (steps[step].x === feet.x) feet = steps[step++];
        } else {
          assert.equal(step, steps.length);
          assert.equal(options.allowThroughWallMining, false);
          assert.equal(block.expectedBlockId, iron);
          oreBroken = true;
          cuts++;
        }
        return { action: { state: "completed", changed: true } };
      },
      async moveTo(_window, point, options) {
        assert.equal(options.oreCenter, true);
        const stand = oreBroken ? pickupStand : steps[step++];
        assert.deepEqual(point, { ...stand, dimension, distance: 0.5 });
        feet = stand;
        if (oreBroken) collected = true;
        return { move: { state: "completed" } };
      },
    },
  });
  assert.equal(result.ok, true, result.executionError);
  assert.equal(result.pathBlocksBroken, 9);
  assert.equal(result.blocksBroken, 1);
  assert.equal(result.collected, 1);
});

test("Mod 确认同列逐格下挖后，破除覆盖层并在落地后复扫采矿", async (t) => {
  for (const { label, maxBlocks, startX } of [
    { label: "已在矿石上方", maxBlocks: 2, startX: 0.5 },
    { label: "已经在矿石所在格但偏离中心", maxBlocks: 2, startX: 0.1 },
    { label: "移动未到站但已走到矿石上方", maxBlocks: 2, startX: -0.5 },
    { label: "移动未到站且停在矿石所在格边缘", maxBlocks: 2, startX: -0.1 },
    { label: "破块预算不足", maxBlocks: 1, startX: 0.5 },
  ]) await t.test(label, async () => {
    const target = { x: 0, y: 62, z: 0 };
    const calls = [];
    let x = startX;
    let y = 64;
    const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1, maxBlocks, maxExplorationSteps: 1 }, { api: {
      async getEnvironment() { return { dimension, onGround: true, position: { x, y, z: 0.5 } }; },
      async getInventory() { return { items: y === 62 ? [{ itemId: "minecraft:raw_iron", count: 1 }] : [] }; },
      async scanBlocks() { return { dimension, blocks: [{ ...target, blockId: iron, inReach: true, visible: y === 63 }] }; },
      async quoteOreStands(_window, args) {
        if (x === 0.1) {
          const stand = { ...target, y };
          const step = { ...target, y: y - 1 };
          const quotes = startX === 0.1 ? [{
            stand: { x: 1, y: 63, z: 0 }, travelTicks: 20, ores: [{ ...target, blockId: iron, miningTicks: 10, pickupTicks: 5 }],
          }] : [];
          return { dimension, quotes, descentApproach: { stand, target }, descentRejected: { ...step, target, reason: "off_center" } };
        }
        if (x === 0.5 && calls.includes("center") && y === 64) assert.deepEqual(args.stands, []);
        const descent = x === 0.5 ? { x: 0, y: y - 1, z: 0, blockId: y === 64 ? "minecraft:stone" : iron, target } : undefined;
        return { dimension, quotes: [], descent };
      },
      async moveTo(_window, point, options) {
        if (options.oreCenter) {
          assert.equal(x, 0.1);
          assert.deepEqual(point, { x: 0, y, z: 0, dimension, distance: 0.5 });
          calls.push("center");
          x = 0.5;
          return { move: { state: "completed" } };
        }
        if (startX === 0.1) assert.fail("应先在当前格居中");
        x = startX === -0.1 ? 0.1 : 0.5;
        return { move: { state: "stuck" } };
      },
      async breakBlock(_window, point, options) {
        assert.equal(point.y, y - 1);
        assert.deepEqual(options.oreDescentTarget, target);
        assert.equal(options.allowThroughWallMining, undefined);
        calls.push(point.expectedBlockId);
        y--;
        return { action: { state: "completed", changed: true } };
      },
    } });
    if (maxBlocks === 1) {
      assert.equal(result.ok, false);
      assert.deepEqual(calls, []);
    } else {
      assert.equal(result.ok, true, result.executionError);
      assert.deepEqual(calls, Math.abs(startX) === 0.1 ? ["center", "minecraft:stone", iron] : ["minecraft:stone", iron]);
      assert.equal(result.pathBlocksBroken, 1);
      assert.equal(result.blocksBroken, 1);
      assert.equal(result.progress.moves, Number(startX < 0) + Number(Math.abs(startX) === 0.1));
    }
  });
});

test("提前走到下挖站位，磨正脚位后才按复核结果破块", async (t) => {
  for (const safe of [true, false]) await t.test(safe ? "草方块下安全落地" : "移动后落点不安全", async () => {
    const target = { x: 1, y: 62, z: 0 };
    const stand = { ...target, y: 64 };
    const calls = [];
    let x = 0.5;
    let y = stand.y;
    const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 1 }, { api: {
      async getEnvironment() { return { dimension, onGround: true, position: { x, y, z: 0.5 } }; },
      async getInventory() { return { items: y === target.y ? [{ itemId: "minecraft:raw_iron", count: 1 }] : [] }; },
      async scanBlocks() { return { dimension, blocks: [{ ...target, blockId: iron, inReach: y === 63, visible: y === 63 }] }; },
      async quoteOreStands(_window, args) {
        if (x === 0.5) return { dimension, quotes: [], descentApproach: { stand, target } };
        if (!safe) return { dimension, quotes: [], descentRejected: { ...target, y: 63, target, reason: "unsafe_landing" } };
        if (y === 64) assert.deepEqual(args.stands, []);
        return { dimension, quotes: [], descent: { ...target, y: y - 1, target, blockId: y === 64 ? "minecraft:grass_block" : iron } };
      },
      async moveTo(_window, point, options) {
        if (options.oreCenter !== true) return { move: { state: "stuck" } };
        assert.deepEqual({ x: point.x, y: point.y, z: point.z }, stand);
        calls.push("center");
        x = stand.x + 0.5;
        return { move: { state: "completed" } };
      },
      async breakBlock(_window, block, options) {
        assert.deepEqual(options.oreDescentTarget, target);
        calls.push(block.expectedBlockId);
        y--;
        return { action: { state: "completed", changed: true } };
      },
    } });
    assert.equal(result.ok, safe, result.executionError);
    assert.deepEqual(calls, safe ? ["center", "minecraft:grass_block", iron] : ["center"]);
    if (!safe) assert.equal(result.progress.descentRejected.reason, "unsafe_landing");
  });
});

test("脚下矿石先侧移，再逐层验证下行台阶并复扫开挖", async () => {
  const origin = { x: 0, y: 64, z: 0 };
  const side = { ...origin, x: 1 };
  const steps = [{ x: 1, y: 63, z: 1 }, { x: 0, y: 62, z: 1 }];
  const ore = { ...origin, y: 60, blockId: iron, visible: false, inReach: false };
  const ground = { ...origin };
  const calls = [];
  const cleared = new Set();
  let collected = false;
  const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1 }, { api: {
    async getEnvironment() { return { dimension, onGround: true, position: { ...ground, x: ground.x + 0.5, z: ground.z + 0.5 } }; },
    async getInventory() { return { items: collected ? [{ itemId: "minecraft:raw_iron", count: 1 }] : [] }; },
    async scanBlocks() { return { dimension, blocks: [{ ...ore, inReach: ground.y === 62, visible: ground.y === 62 }] }; },
    async quoteOreStands(_window, args) {
      if (!args.stairTarget) return { dimension, staircaseSupported: true, quotes: [] };
      assert.deepEqual(args.stairTarget, { x: ore.x, y: ore.y, z: ore.z });
      if (ground.x === 0 && ground.z === 0) return { dimension, sideStep: side };
      const landing = steps.find((step) => step.y === ground.y - 1);
      if (cleared.has(landing.y)) {
        assert.deepEqual(args.landing, landing);
        return { dimension, stair: { landing } };
      }
      return { dimension, stair: { landing, obstacle: { ...landing, blockId: "minecraft:stone" } } };
    },
    async moveTo(_window, { x, y, z }) {
      calls.push(["move", x, y, z]);
      Object.assign(ground, { x, y, z });
      return { move: { state: "completed" } };
    },
    async breakBlock(_window, { x, y, z, expectedBlockId }, options) {
      calls.push(["break", x, y, z]);
      if (expectedBlockId === iron) {
        assert.equal(ground.y, 62);
        collected = true;
      } else {
        assert.equal(options.safeOreOpening, true);
        assert.deepEqual(options.stairLanding, { x, y, z });
        assert.equal(y, ground.y - 1);
        assert.equal(Math.abs(x - ground.x) + Math.abs(z - ground.z), 1);
        cleared.add(y);
      }
      return { action: { state: "completed", changed: true } };
    },
  } });
  assert.equal(result.ok, true, result.executionError);
  assert.deepEqual(calls, [["move", 1, 64, 0], ["break", 1, 63, 1], ["move", 1, 63, 1],
    ["break", 0, 62, 1], ["move", 0, 62, 1], ["break", 0, 60, 0]]);
  assert.equal(result.pathBlocksBroken, 2);
});

test("Mod 未确认下行台阶时保留脚下矿石，继续搜索", async () => {
  let quotedStairs = false;
  const result = await exploreForOre({ id: "test" }, { targetBlocks: [iron], quantity: 1, maxExplorationSteps: 1 }, {
    getAllowThroughWallMining: () => true,
    api: {
      async getEnvironment() { return { dimension, onGround: true, position: { x: 0.5, y: 64, z: 0.5 } }; },
      async getInventory() { return { items: [] }; },
      async scanBlocks() { return { dimension, blocks: [{ x: 0, y: 62, z: 0, blockId: iron, inReach: true }] }; },
      async quoteOreStands(_window, args) {
        quotedStairs ||= !!args.stairTarget;
        return { dimension, staircaseSupported: true, quotes: [] };
      },
      async moveTo() { return { move: { state: "stuck" } }; },
      async breakBlock() { assert.fail("cannot dig beneath the player"); },
    },
  });
  assert.equal(quotedStairs, true);
  assert.equal(result.failure.category, "target_not_found");
  assert.equal(result.progress.blocksBroken, 0);
});

test("探索航点受阻时只清理确认有安全落脚处的方块", async (t) => {
  for (const safeFloor of [true, false]) await t.test(safeFloor ? "有支撑" : "落脚处是空的", async () => {
    let cuts = 0;
    const result = await exploreForOre({ id: "window" }, { targetBlocks: [iron], maxExplorationSteps: 1 }, { api: {
      async getEnvironment() { return { dimension, onGround: true, position: { x: 0.5, y: 64, z: 0.5 } }; },
      async getInventory() { return { items: [] }; },
      async scanBlocks(_window, { blocks }) {
        return { dimension, blocks: blocks.includes("minecraft:stone")
          ? [{ x: 1, y: 64 + cuts, z: 0, blockId: "minecraft:stone", visible: true, inReach: true }] : [] };
      },
      async inspectBlocks(_window, { positions }) {
        return { dimension, blocks: positions.map((position) => {
          const solid = position.y < 64 ? safeFloor : position.x === 1 && position.y >= 64 + cuts;
          return { position, loaded: true, air: !solid, collision: solid, blockId: solid ? "minecraft:stone" : "minecraft:air" };
        }) };
      },
      async moveTo() { return { move: { state: cuts === 2 ? "completed" : "stuck" } }; },
      async breakBlock(_window, { y }, options) {
        assert.equal(options.safeOreOpening, true);
        assert.equal(y, 64 + cuts);
        cuts++;
        return { action: { state: "completed", changed: true } };
      },
    } });
    assert.equal(result.failure.category, "target_not_found");
    assert.equal(cuts, safeFloor ? 2 : 0);
    assert.equal(result.progress.pathBlocksBroken, cuts);
  });
});

test("优先靠近可覆盖多块矿的矿簇，并用复扫结果开挖", async () => {
  const blocks = [[6, 64, 0], [8, 64, 0], [8, 65, 0], [9, 64, 1]].map(([x, y, z]) => ({
    x, y, z, blockId: iron, dimension, visible: true, inReach: false,
  }));
  let moved = false;
  let mined = false;
  let selectedStand;
  const result = await exploreForOre({ id: "window" }, { targetBlocks: [iron], quantity: 1 }, { api: {
    async getEnvironment() { return { dimension, position: selectedStand ?? { x: 0, y: 64, z: 0 } }; },
    async getInventory() { return { items: mined ? [{ itemId: "minecraft:raw_iron", count: 1 }] : [] }; },
    async scanBlocks() { return { dimension, blocks: moved ? [{ ...blocks[2], inReach: true }] : blocks }; },
    async inspectBlocks(_window, { positions }) {
      return { dimension, blocks: positions.map((position) => ({
        position, loaded: true, air: position.y >= 64, collision: position.y < 64,
      })) };
    },
    async moveTo(_window, point) {
      assert.equal(point.distance, 0.5);
      selectedStand = point;
      moved = true;
      return { move: { state: "completed" } };
    },
    async breakBlock(_window, args) {
      assert.deepEqual([args.x, args.y, args.z], [8, 65, 0]);
      mined = true;
      return { action: { state: "completed", changed: true } };
    },
  } });
  assert.equal(result.ok, true, result.executionError);
  assert.equal(result.progress.clusterSize, 3);
  assert.equal(result.pathBlocksBroken, 0);
});
