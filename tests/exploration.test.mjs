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
