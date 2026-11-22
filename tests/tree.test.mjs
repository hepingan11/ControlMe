import test from "node:test";
import assert from "node:assert/strict";
import { chopTrees, registerTreeTools, treeInventoryFull, validateTreePlan } from "../src/skills/minecraft-tree-tools.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";
import { EventQueue } from "../src/core/event-queue.mjs";
import { AutoReplyService } from "../src/core/auto-reply.mjs";
import { MinecraftEventSource } from "../src/minecraft/minecraft-event-source.mjs";

const dimension = "minecraft:overworld";

test("tree plans are backend validated", () => {
  assert.equal(validateTreePlan({ quantity: 4 }).quantity, 4);
  assert.throws(() => validateTreePlan({ quantity: 0 }), /quantity/u);
  assert.throws(() => validateTreePlan({ maxMinutes: 16 }), /maxMinutes/u);
  assert.throws(() => validateTreePlan({ itemId: "minecraft:diamond" }), /itemId/u);
});

test("typed collection excludes other trunks and drops even when they are closer", async () => {
  const targetId = "minecraft:birch_log";
  const oakId = "minecraft:oak_log";
  const position = { x: 0, y: 64, z: 0 };
  const birch = { ...position, x: 2, dimension, blockId: targetId, visible: true, inReach: true, distance: 2, treeCandidate: true };
  const oak = { ...birch, x: 1, distance: 1, blockId: oakId };
  const building = { ...birch, x: 1, distance: 1, treeCandidate: false };
  let birchCount = 4;
  const api = {
    async getInventory() { return { items: [{ itemId: targetId, count: birchCount }, { itemId: oakId, count: 20 }] }; },
    async getEnvironment() { return { dimension, position, nearbyEntities: [{ ...oak, itemId: oakId, type: "minecraft:item" }] }; },
    async scanBlocks(_window, args, options) {
      assert.deepEqual(args.blocks, [targetId]);
      assert.equal(options.treeOnly, true);
      return { dimension, blocks: [building, oak, birch] };
    },
    async moveTo() { assert.fail("must not walk to the unrelated drop"); },
    async breakBlock(_window, args, options) {
      assert.equal(args.expectedBlockId, targetId);
      assert.equal(args.x, birch.x);
      assert.equal(options.treeHarvest, true);
      birchCount += 1;
      return { ok: true, action: { state: "completed", changed: true } };
    },
  };
  const result = await chopTrees({ id: "typed" }, { itemId: targetId, quantity: 1 }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.collected, 1);
  assert.equal(result.blocksBroken, 1);
});

test("typed collection detects a full Mod inventory and allows stacking into a partial stack", () => {
  const targetId = "minecraft:birch_log";
  const inventory = { items: Array.from({ length: 36 }, (_, slot) => ({ slot, itemId: "minecraft:dirt", count: 64 })) };
  assert.equal(treeInventoryFull(inventory, targetId), true);
  inventory.items[10] = { slot: 10, itemId: targetId, count: 62 };
  assert.equal(treeInventoryFull(inventory, targetId), false);
  inventory.items.pop();
  assert.equal(treeInventoryFull(inventory, targetId), false);
});

test("tree chopping scans nearby trees, cuts a cluster from the top and collects drops together", async () => {
  const calls = [];
  let position = { x: 0, y: 64, z: 0 };
  let broken = 0;
  let pickedUp = 0;
  const logs = [
    { x: 40, y: 64, z: 0, dimension, blockId: "minecraft:oak_log", visible: false, inReach: false, distance: 40, treeCandidate: true },
    { x: 40, y: 65, z: 0, dimension, blockId: "minecraft:oak_log", visible: false, inReach: false, distance: 40, treeCandidate: true },
  ];
  const api = {
    async getInventory() {
      calls.push("inventory");
      return { ok: true, items: pickedUp ? [{ itemId: "minecraft:oak_log", count: pickedUp }] : [] };
    },
    async getEnvironment() {
      calls.push("environment");
      return {
        ok: true, dimension, position: { ...position },
        nearbyEntities: broken > pickedUp ? [{ type: "minecraft:item", itemId: "minecraft:oak_log", count: broken, x: 40, y: 64, z: 0, distance: 2 }] : [],
      };
    },
    async scanBlocks(_window, args) {
      calls.push({ type: "scan", radius: args.radius, verticalRadius: args.verticalRadius, blocks: args.blocks });
      if (args.radius === 64) return { ok: true, dimension, blocks: logs };
      return { ok: true, dimension, blocks: logs.map((block) => ({ ...block, visible: true, inReach: true, distance: 1 })) };
    },
    async moveTo(_window, args) {
      calls.push({ type: "move", x: args.x, y: args.y, z: args.z });
      position = { x: args.x, y: args.y, z: args.z };
      if (args.distance === 1) pickedUp = broken;
      return { ok: true, move: { state: "completed", active: false } };
    },
    async breakBlock(_window, args) {
      calls.push({ type: "break", y: args.y, expectedBlockId: args.expectedBlockId });
      assert.equal(args.expectedBlockId, "minecraft:oak_log");
      broken += 1;
      return { ok: true, action: { state: "completed", active: false, changed: true } };
    },
  };
  const result = await chopTrees({ id: "window-1" }, { quantity: 2 }, { api });
  assert.equal(result.ok, true);
  assert.equal(result.collected, 2);
  assert.equal(result.blocksBroken, 2);
  assert.ok(calls.some((call) => call.type === "scan" && call.radius === 64 && call.verticalRadius === 32));
  assert.deepEqual(calls.filter((call) => ["break", "move"].includes(call.type)).map(({ type, y }) => [type, y]),
    [["move", 64], ["move", 64], ["break", 65], ["break", 64], ["move", 64]]);
});

test("unconfirmed building logs are left untouched and a lost canopy otherwise skips the target", async () => {
  const position = { x: 0, y: 64, z: 0 };
  const trunk = { ...position, x: 2, dimension, blockId: "minecraft:oak_log", visible: true, inReach: true };
  let marked = false;
  let attempts = 0;
  const api = {
    async getInventory() { return { items: [] }; },
    async getEnvironment() { return { dimension, position }; },
    async scanBlocks() { return { dimension, blocks: [{ ...trunk, treeCandidate: marked }] }; },
    async breakBlock(_window, _args, options) {
      assert.equal(options.treeHarvest, true);
      attempts++;
      marked = false;
      throw new Error("目标方块已变化，无法确认活树树冠");
    },
  };
  const first = await chopTrees({ id: "test" }, { quantity: 1 }, { api });
  assert.match(first.executionError, /天然叶冠/u);
  assert.equal(attempts, 0);
  marked = true;
  const second = await chopTrees({ id: "test" }, { quantity: 1 }, { api });
  assert.equal(second.progress.blocksBroken, 0);
  assert.equal(attempts, 1);
});

test("clears each freshly observed leaf before breaking a hidden log", async () => {
  const itemId = "minecraft:acacia_log";
  const target = { x: 3, y: 65, z: 0, dimension, blockId: itemId, inReach: true, treeCandidate: true };
  const leaves = [1, 2].map((x) => ({ x, y: 65, z: 0, blockId: "minecraft:acacia_leaves" }));
  const calls = [];
  let count = 0;
  const result = await chopTrees({ id: "acacia" }, { itemId, quantity: 1, maxBlocks: 1 }, {
    beforeAction: () => calls.push("guard"),
    api: {
      async getInventory() { return { items: [{ itemId, count }] }; },
      async getEnvironment() { return { dimension, position: { x: 0, y: 64, z: 0 } }; },
      async scanBlocks() {
        calls.push("scan");
        return { dimension, blocks: [{ ...target, visible: leaves.length === 0, leafObstruction: leaves[0] }] };
      },
      async moveTo() { assert.fail("the hidden log is already within reach"); },
      async breakBlock(_window, args) {
        calls.push(args.x);
        if (leaves.length) {
          const leaf = leaves.shift();
          assert.equal(args.x, leaf.x);
          assert.equal(args.expectedBlockId, leaf.blockId);
          assert.equal(args.naturalLeaf, true);
        } else {
          assert.equal(args.expectedBlockId, itemId);
          assert.equal(args.naturalLeaf, undefined);
          count += 1;
        }
        return { action: { state: "completed", changed: true } };
      },
    },
  });
  assert.equal(result.collected, 1);
  assert.equal(result.blocksBroken, 1);
  assert.equal(result.leavesCleared, 2);
  assert.deepEqual(calls, ["scan", "scan", "guard", 1, "scan", "guard", 2, "scan", "guard", 3]);
});

test("skips a covered log without a valid leaf obstruction and keeps looking", async () => {
  const itemId = "minecraft:oak_log";
  const target = { x: 2, y: 65, z: 0, dimension, blockId: itemId, inReach: true, visible: false, treeCandidate: true };
  const other = { ...target, x: 4, visible: true, inReach: false };
  let count = 0;
  const result = await chopTrees({ id: "oak" }, { itemId, quantity: 1 }, {
    api: {
      async getInventory() { return { items: [{ itemId, count }] }; },
      async getEnvironment() { return { dimension, position: { x: 0, y: 64, z: 0 } }; },
      async scanBlocks() {
        return { dimension, blocks: [{ ...target, leafObstruction: { x: 1, y: 65, z: 0, blockId: "minecraft:stone" } }, { ...other, inReach: true }] };
      },
      async moveTo() { return { move: { state: "stuck" }, executionError: "没有安全可通行路线" }; },
      async breakBlock(_window, args) {
        assert.equal(args.x, other.x);
        count += 1;
        return { action: { state: "completed", changed: true } };
      },
    },
  });
  assert.equal(result.collected, 1);
  assert.equal(result.leavesCleared, 0);
});

test("steps off a rejected supporting log, rescans it, then continues to other trees", async () => {
  const itemId = "minecraft:acacia_log";
  const support = { x: 0, y: 64, z: 0, dimension, blockId: itemId, visible: true, inReach: true, treeCandidate: true };
  const anotherTree = { ...support, x: 3 };
  const calls = [];
  const logs = [support, anotherTree];
  let position = { x: 0.5, y: 64, z: 0.5 };
  const result = await chopTrees({ id: "acacia" }, { itemId, quantity: 2 }, {
    api: {
      async getInventory() { return { items: [{ itemId, count: 2 - logs.length }] }; },
      async getEnvironment() { return { dimension, position }; },
      async scanBlocks(_window, args) { calls.push(["scan", args.radius]); return { blocks: logs.slice() }; },
      async moveTo(_window, point) {
        calls.push(["move", point.x]);
        position = { x: point.x + 0.5, y: point.y, z: point.z + 0.5 };
        return { move: { state: "completed" } };
      },
      async breakBlock(_window, target) {
        calls.push(["break", target.x]);
        if (target.x === 0 && position.x === 0.5) throw new Error("禁止挖掘脚下支撑方块");
        const index = logs.findIndex((log) => log.x === target.x);
        assert.notEqual(index, -1);
        logs.splice(index, 1);
        return { action: { state: "completed", changed: true } };
      },
    },
  });
  assert.equal(result.collected, 2);
  assert.equal(result.treesChopped, 2);
  assert.deepEqual(calls, [["scan", 64], ["break", 0], ["move", 2], ["scan", 5], ["break", 0], ["scan", 64], ["break", 3]]);
});

test("reaching the break limit reports an unmet inventory goal", async () => {
  const itemId = "minecraft:acacia_log";
  const result = await chopTrees({ id: "acacia" }, { itemId, quantity: 2, maxBlocks: 1 }, {
    api: {
      async getInventory() { return { items: [] }; },
      async getEnvironment() { return { dimension, position: { x: 0, y: 64, z: 0 } }; },
      async scanBlocks() { return { blocks: [{ x: 1, y: 64, z: 0, dimension, blockId: itemId, visible: true, inReach: true, treeCandidate: true }] }; },
      async breakBlock() { return { action: { state: "completed", changed: true } }; },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.failure.category, "block_limit");
  assert.equal(result.progress.blocksBroken, 1);
  assert.equal(result.progress.collected, 0);
});

test("skips a supporting log when no safe standing position is reachable", async () => {
  const itemId = "minecraft:acacia_log";
  const support = { x: 0, y: 64, z: 0, dimension, blockId: itemId, visible: true, inReach: true, treeCandidate: true };
  const anotherTree = { ...support, x: 3, y: 65 };
  let bag = 0;
  let attemptedMoves = 0;
  const result = await chopTrees({ id: "acacia" }, { itemId, quantity: 1 }, {
    api: {
      async getInventory() { return { items: [{ itemId, count: bag }] }; },
      async getEnvironment() { return { dimension, position: { x: 0.5, y: 65, z: 0.5 } }; },
      async scanBlocks() { return { blocks: [support, anotherTree] }; },
      async moveTo() {
        attemptedMoves += 1;
        return { ok: false, move: { state: "stuck" }, executionError: "没有安全可通行路线" };
      },
      async breakBlock(_window, target) {
        assert.equal(target.x, anotherTree.x);
        bag += 1;
        return { action: { state: "completed", changed: true } };
      },
    },
  });
  assert.equal(attemptedMoves, 4);
  assert.equal(result.ok, true);
  assert.equal(result.collected, 1);
});

test("a stuck drop-pickup move does not interrupt the next log break", async () => {
  const queue = new EventQueue();
  const source = new MinecraftEventSource({ queue });
  const registry = new ToolRegistry();
  const service = new AutoReplyService({ eventQueue: queue, toolRegistry: registry });
  const window = { id: "window-1" };
  const position = { x: 0, y: 64, z: 0 };
  const logs = [64, 65, 66].map((y) => ({ ...position, y, dimension, blockId: "minecraft:birch_log", visible: true, inReach: true, treeCandidate: true }));
  const blockedMove = { id: "pickup-move", active: false, state: "stuck", message: "没有安全可通行路线" };
  let broken = 0;
  source.publishObservation(window, { state: {} });
  registerTreeTools(registry, { eventQueue: queue, api: {
    async getInventory() { return { items: [{ itemId: "minecraft:birch_log", count: broken >= 3 ? 3 : 2 * Number(broken > 0) }] }; },
    async getEnvironment() {
      return { dimension, position, nearbyEntities: broken === 2 ? [{ ...position, type: "minecraft:item", itemId: "minecraft:birch_log" }] : [] };
    },
    async scanBlocks() { return { blocks: logs }; },
    async moveTo() {
      source.publishObservation(window, { state: { move: { ...blockedMove, active: true, state: "pathfinding" } } });
      return { ok: false, move: blockedMove, executionError: blockedMove.message };
    },
    async breakBlock(_window, _args, { signal }) {
      if (broken === 2) {
        source.publishObservation(window, { state: { move: blockedMove, action: { id: "third-log", active: true, state: "running" } } });
      }
      signal.throwIfAborted();
      broken += 1;
      return { ok: true, action: { state: "completed", changed: true } };
    },
  } });
  const [outcome] = await service.toolExecutor.run([{ name: "minecraft_chop_tree", arguments: { quantity: 3 } }], { window });
  assert.equal(outcome.result.executionError, undefined);
  assert.equal(outcome.result.collected, 3);
  assert.equal(outcome.result.blocksBroken, 3);
  const stuckEvent = queue.recent(30).find((event) => event.type === "minecraft.task" && event.data.current?.state === "stuck");
  assert.equal(stuckEvent?.urgent, false);
});

test("tree tool is registered as a backend task and publishes progress", async () => {
  const registry = new ToolRegistry();
  const queue = new EventQueue();
  const api = {
    async getInventory() { return { ok: true, items: [{ itemId: "minecraft:oak_log", count: 1 }] }; },
    async getEnvironment() { return { ok: true, dimension, position: { x: 0, y: 64, z: 0 }, nearbyEntities: [] }; },
    async scanBlocks() { return { ok: true, dimension, blocks: [] }; },
  };
  registerTreeTools(registry, { api, eventQueue: queue });
  assert.ok(registry.get("minecraft_chop_tree"));
  const result = await registry.invoke("minecraft_chop_tree", { quantity: 1 }, { window: { id: "window-1" } });
  assert.equal(result.ok, false);
  assert.equal(result.failure.category, "target_not_found");
  assert.ok(queue.recent(20).some((event) => event.type === "agent.task_progress" && event.data.kind === "tree_chopping"));
});

