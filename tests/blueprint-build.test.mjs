import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import nbt from "prismarine-nbt";
import { TaskStateStore } from "../src/core/task-state.mjs";
import { EventQueue } from "../src/core/event-queue.mjs";
import { breakBlock, craftItem, getCraftingRecipes, getEnvironment, getInventory, moveTo, scanBlocks } from "../src/minecraft/minecraft-mod-api.mjs";
import { runBlueprintBuild } from "../src/skills/minecraft-build-tools.mjs";

function response(res, body, status = 200) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

test("blueprint build performs inventory preflight, inspect, move, support-aware place and task completion", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "controlme-build-"));
  const tasks = new TaskStateStore(path.join(directory, "tasks.json"));
  const root = nbt.comp({
    Version: nbt.int(6),
    Regions: nbt.comp({ house: nbt.comp({
      Position: nbt.comp({ x: nbt.int(0), y: nbt.int(0), z: nbt.int(0) }),
      Size: nbt.comp({ x: nbt.int(1), y: nbt.int(1), z: nbt.int(1) }),
      BlockStatePalette: nbt.list(nbt.comp([{ Name: nbt.string("minecraft:stone") }])) ,
      BlockStates: nbt.longArray([0n]),
    }) }),
  });
  await writeFile(path.join(directory, "one.litematic"), nbt.writeUncompressed(root));
  const schematicPath = "建筑/二期/one.litematic";
  const schematicFile = path.join(directory, "schematics", schematicPath);
  await mkdir(path.dirname(schematicFile), { recursive: true });
  await writeFile(schematicFile, nbt.writeUncompressed(root));
  const origin = { x: 0, y: 64, z: 0 };
  const dimension = "minecraft:overworld";
  const placement = {
    id: "placement-1", enabled: true, schematicPath, origin, rotation: "NONE", mirror: "NONE",
    subRegions: [{ name: "house", enabled: true, relativePosition: { x: 0, y: 0, z: 0 }, rotation: "NONE", mirror: "NONE" }],
  };
  const placed = new Set();
  let blueprintRequest;
  let outOfMaterials = false;
  let awaitingSupport = 0;
  let remoteAirRejected;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let body = {};
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; } catch { response(res, { ok: false, error: "bad json" }, 400); return; }
      if (req.url === "/inventory") return response(res, { ok: true, items: [{ itemId: "minecraft:stone", count: 4 }] });
      if (req.url === "/state") return response(res, { ok: true, serverAddress: "example.test", gameMode: "creative" });
      if (req.url === "/litematica/placements") return response(res, { ok: true, dimension, placements: [placement] });
      if (req.url === "/environment") return response(res, { ok: true, position: { x: 0, y: 64, z: 0 } });
      if (req.url === "/blueprint/start") {
        blueprintRequest = body;
        if (outOfMaterials) return response(res, { ok: true, blueprint: {
          id: "blueprint-2", active: false, state: "partial", total: 1, completed: 0, placed: 0, remaining: 1,
          message: "方块状态待调整", missing: {}, awaitingSupport, awaitingAccess: 0, awaitingState: 1 - awaitingSupport, remoteAirRejected,
        } });
        return response(res, { ok: true, blueprint: { id: "blueprint-1", active: true, state: "running", total: 1, completed: 0, remaining: 1 } });
      }
      if (req.url === "/blueprint/status") return response(res, { ok: true, blueprint: { id: "blueprint-1", active: false, state: "completed", total: 1, completed: 1, remaining: 0 } });
      if (req.url === "/blocks/inspect") {
        return response(res, { ok: true, blocks: body.positions.map((position) => ({
          position,
          loaded: true,
          blockId: placed.has(`${position.x},${position.y},${position.z}`) ? "minecraft:stone" : (position.y === 63 ? "minecraft:dirt" : "minecraft:air"),
          air: position.y !== 63 && !placed.has(`${position.x},${position.y},${position.z}`),
          replaceable: position.y !== 63 && !placed.has(`${position.x},${position.y},${position.z}`),
        })) });
      }
      if (req.url === "/move/start") return response(res, { ok: true, move: { id: "move-1", active: false, state: "completed" } });
      if (req.url === "/blocks/place") { placed.add(`${body.x},${body.y},${body.z}`); return response(res, { ok: true, action: { id: "place-1", active: false, state: "completed", changed: true } }); }
      response(res, { ok: false, error: `unexpected ${req.url}` }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const previousDirectory = process.env.CONTROLME_BLUEPRINT_DIR;
  process.env.CONTROLME_BLUEPRINT_DIR = directory;
  try {
    const window = { id: "test-window", host: "127.0.0.1", port: server.address().port, token: "test-token", logPath: path.join(directory, "logs", "latest.log") };
    const args = { name: schematicPath, placementId: placement.id, origin, dimension };
    await assert.rejects(runBlueprintBuild(window, { ...args, name: "one.litematic" }), /与当前投影不一致/u);
    placement.subRegions[0].relativePosition = { x: 1, y: 0, z: 0 };
    await assert.rejects(runBlueprintBuild(window, args), /移动、旋转、镜像或禁用/u);
    placement.subRegions[0].relativePosition.x = 0;
    assert.equal(blueprintRequest, undefined);
    const result = await runBlueprintBuild(window, args, { taskState: tasks });
    assert.equal(result.ok, true);
    assert.equal(result.placed, 1);
    assert.equal(blueprintRequest.targets.length, 1);
    assert.equal(blueprintRequest.targets[0].blockState, "minecraft:stone");
    assert.equal(tasks.list({ kind: "blueprint_build" })[0].status, "succeeded");

    outOfMaterials = true;
    const partial = await runBlueprintBuild(window, args, { taskState: tasks });
    assert.equal(blueprintRequest.allowPartial, true);
    assert.equal(partial.state, "partial");
    assert.equal(partial.remaining, 1);
    assert.deepEqual(partial.missing, {});
    assert.equal(partial.awaitingState, 1);
    assert.equal(tasks.get(partial.taskId).progress.awaitingState, 1);
    assert.equal(tasks.get(partial.taskId).status, "paused");
    assert.equal(tasks.resumable({ windowId: window.id })[0].id, partial.taskId);
    assert.equal(partial.supportExplanation, undefined);

    awaitingSupport = 1;
    const remotePartial = await runBlueprintBuild(window, args, { taskState: tasks });
    assert.match(remotePartial.supportExplanation, /相邻放置面.*当前运行的 Mod 版本.*单机创造/u);
    assert.equal(tasks.get(remotePartial.taskId).progress.supportExplanation, remotePartial.supportExplanation);
    remoteAirRejected = true;
    const rejected = await runBlueprintBuild(window, args, { taskState: tasks });
    assert.match(rejected.supportExplanation, /联机浮空放置未获确认/u);

    outOfMaterials = false;
    const resumed = await tasks.resume(partial.taskId, (task) => runBlueprintBuild(window, task.params, { taskState: tasks, existingTask: task }));
    assert.equal(resumed.result.placed, 1);
    assert.equal(resumed.task.status, "succeeded");
    assert.equal(resumed.task.progress.remaining, 0);
  } finally {
    if (previousDirectory === undefined) delete process.env.CONTROLME_BLUEPRINT_DIR;
    else process.env.CONTROLME_BLUEPRINT_DIR = previousDirectory;
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});

test("strict blueprint builds replenish before starting and once more when placement runs out of wood", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "controlme-supply-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dimension = "minecraft:overworld";
  const origin = { x: 0, y: 64, z: 0 };
  const log = "minecraft:oak_log";
  const planks = "minecraft:oak_planks";
  const root = nbt.comp({
    Version: nbt.int(6),
    Regions: nbt.comp({ house: nbt.comp({
      Position: nbt.comp({ x: nbt.int(0), y: nbt.int(0), z: nbt.int(0) }),
      Size: nbt.comp({ x: nbt.int(3), y: nbt.int(1), z: nbt.int(1) }),
      BlockStatePalette: nbt.list(nbt.comp([{ Name: nbt.string(log) }, { Name: nbt.string(planks) }])),
      BlockStates: nbt.longArray([20n]),
    }) }),
  });
  await writeFile(path.join(directory, "house.litematic"), nbt.writeUncompressed(root));
  let logs = 1;
  let boards = 0;
  let harvested = 0;
  let builds = 0;
  const calls = [];
  const server = createServer(async (request, res) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const args = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
    switch (request.url) {
      case "/state": return response(res, { ok: true, connected: true, world: dimension, serverAddress: "example.test", playerUuid: "11111111-1111-4111-8111-111111111111" });
      case "/environment": return response(res, { ok: true, dimension, position: origin, nearbyEntities: [] });
      case "/inventory": return response(res, { ok: true, items: [{ itemId: log, count: logs }, { itemId: planks, count: boards }] });
      case "/blocks/inspect": return response(res, { ok: true, blocks: args.positions.map((position) => ({
        position, loaded: true, blockId: position.x === 1 ? planks : "minecraft:air",
      })) });
      case "/blocks/scan": return response(res, { ok: true, dimension, blocks: [0, 4 + harvested].map((x) => ({
        ...origin, x, dimension, blockId: log, visible: true, inReach: true, treeCandidate: true,
      })) });
      case "/blocks/break":
        calls.push(["break", args.x, args.expectedBlockId]);
        logs += 1;
        harvested += 1;
        return response(res, { ok: true, action: { id: "log-" + harvested, active: false, state: "completed", changed: true } });
      case "/craft/recipes":
        return response(res, { ok: true, recipes: [{ itemId: planks, recipeId: 7, station: "inventory", outputPerCraft: 4, craftable: logs >= 2 }] });
      case "/craft/start":
        calls.push(["craft", args.itemId, args.quantity]);
        logs -= 1;
        boards += 4;
        return response(res, { ok: true, craft: { id: "craft-1", active: false, state: "completed", produced: 4 } });
      case "/blueprint/start":
        calls.push(["build", logs, boards]);
        builds += 1;
        if (builds === 1) {
          boards = 0;
          return response(res, { ok: true, blueprint: { id: "build-1", active: false, state: "error", message: "背包中没有指定的放置物品", total: 3, completed: 1, remaining: 2 } });
        }
        return response(res, { ok: true, blueprint: { id: "build-2", active: false, state: "completed", total: 3, completed: 3, remaining: 0 } });
      default: return response(res, { ok: false, error: `unexpected ${request.url}` }, 404);
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const oldDirectory = process.env.CONTROLME_BLUEPRINT_DIR;
  process.env.CONTROLME_BLUEPRINT_DIR = directory;
  t.after(() => { if (oldDirectory === undefined) delete process.env.CONTROLME_BLUEPRINT_DIR; else process.env.CONTROLME_BLUEPRINT_DIR = oldDirectory; });
  const taskState = new TaskStateStore(path.join(directory, "tasks.json"));
  const eventQueue = new EventQueue();
  const reports = [];
  const result = await runBlueprintBuild(
    { id: "test-window", host: "127.0.0.1", port: server.address().port },
    { name: "house", origin, dimension, allowPartial: false },
    { taskState, eventQueue, report: (_window, message) => reports.push(message), woodApi: {
      breakBlock, craftItem, getCraftingRecipes, getEnvironment, getInventory, moveTo, scanBlocks,
    } },
  );
  assert.equal(result.ok, true, result.executionError);
  assert.equal(result.placed, 3);
  const expectedStages = [["break", 4, log], ["craft", planks, 1], ["build", 1, 4]];
  assert.deepEqual(calls, [...expectedStages, ["break", 5, log], ...expectedStages.slice(1)]);
  assert.deepEqual(result.supply, { logs: { [log]: 2 }, planks: { [planks]: 8 } });
  assert.equal(reports.length, 1);
  assert.deepEqual(eventQueue.recent(20).filter((event) => event.type === "agent.build_supply").map((event) => event.data.phase),
    ["gathering_wood", "crafting_planks", "wood_ready", "gathering_wood", "crafting_planks", "wood_ready"]);
  assert.equal(taskState.get(result.taskId).status, "succeeded");
});
