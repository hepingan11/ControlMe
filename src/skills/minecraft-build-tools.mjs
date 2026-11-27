import { getInventory, startBlueprintBuild } from "../minecraft/minecraft-mod-api.mjs";
import { listLitematicNames, readLitematic, safeBlueprintName } from "./litematic-blueprint.mjs";
import { getLitematicaPlacements, getState, inspectBlocks } from "../minecraft/minecraft-mod-api.mjs";
import { scopedWorld } from "../core/collection-goals.mjs";
import { canSupplyWood, supplyBlueprintWood } from "./minecraft-build-wood.mjs";

const POSITION_SCHEMA = {
  type: "object",
  properties: {
    x: { type: "integer", minimum: -30_000_000, maximum: 30_000_000 },
    y: { type: "integer", minimum: -64, maximum: 320 },
    z: { type: "integer", minimum: -30_000_000, maximum: 30_000_000 },
  },
  required: ["x", "y", "z"],
  additionalProperties: false,
};
const BUILD_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", minLength: 1, maxLength: 512 },
    placementId: { type: "string", minLength: 1, maxLength: 64, description: "投影查询返回的 id。用于验证文件路径和放置参数。" },
    origin: POSITION_SCHEMA,
    rotation: { type: "integer", enum: [0, 90, 180, 270] },
    dimension: { type: "string", pattern: "^[a-z0-9_.-]+:[a-z0-9_./-]+$", maxLength: 128 },
    maxBlocks: { type: "integer", minimum: 1, maximum: 100_000 },
    maxMinutes: { type: "number", exclusiveMinimum: 0, maximum: 15 },
    allowPartial: { type: "boolean", description: "默认开启。直接用背包中的材料施工，跳过缺料目标，暂停后可续跑。仅在用户要求先备齐材料时设为 false。" },
    allowBreaking: { type: "boolean" },
  },
  required: ["name", "origin", "dimension"],
  additionalProperties: false,
};

const DIRECTIONS = [
  ["up", 0, 1, 0],
  ["down", 0, -1, 0],
  ["north", 0, 0, -1],
  ["south", 0, 0, 1],
  ["west", -1, 0, 0],
  ["east", 1, 0, 0],
];
const ATTACHED = new Set([
  "minecraft:torch", "minecraft:redstone_torch", "minecraft:soul_torch", "minecraft:ladder",
  "minecraft:oak_sign", "minecraft:spruce_sign", "minecraft:birch_sign", "minecraft:jungle_sign",
  "minecraft:acacia_sign", "minecraft:dark_oak_sign", "minecraft:mangrove_sign", "minecraft:cherry_sign",
  "minecraft:oak_wall_sign", "minecraft:spruce_wall_sign", "minecraft:birch_wall_sign", "minecraft:jungle_wall_sign",
  "minecraft:acacia_wall_sign", "minecraft:dark_oak_wall_sign", "minecraft:mangrove_wall_sign", "minecraft:cherry_wall_sign",
  "minecraft:rail", "minecraft:carpet", "minecraft:short_grass", "minecraft:grass", "minecraft:fern",
  "minecraft:dandelion", "minecraft:poppy", "minecraft:blue_orchid", "minecraft:allium", "minecraft:azure_bluet",
  "minecraft:red_tulip", "minecraft:orange_tulip", "minecraft:white_tulip", "minecraft:pink_tulip", "minecraft:oxeye_daisy",
]);
const AIR = new Set(["minecraft:air", "minecraft:cave_air", "minecraft:void_air"]);

function key(pos) { return `${pos.x},${pos.y},${pos.z}`; }
function itemId(blockId) { return String(blockId).split("[", 1)[0]; }
const WALL_TORCH_ITEMS = {
  "minecraft:wall_torch": "minecraft:torch",
  "minecraft:redstone_wall_torch": "minecraft:redstone_torch",
  "minecraft:soul_wall_torch": "minecraft:soul_torch",
};
function isAir(blockId) { return AIR.has(String(blockId)); }
function isAttached(blockId) {
  const id = itemId(blockId);
  return ATTACHED.has(id) || /(?:_wall_torch|_wall_sign|_button|_pressure_plate|_rail|_carpet|_lantern|_flower|_sapling|_mushroom|_fungus|_trapdoor|_lever)$/u.test(id);
}
function samePosition(a, b) { return a.x === b.x && a.y === b.y && a.z === b.z; }
function adjacent(pos, direction) { return { x: pos.x + direction[1], y: pos.y + direction[2], z: pos.z + direction[3] }; }

function inventoryMaterials(inventory) {
  const counts = new Map();
  for (const entry of inventory?.items || []) {
    if (entry.slot >= 36) continue;
    const id = String(entry.itemId || "");
    const count = Number(entry.count || 0);
    if (id && Number.isFinite(count)) counts.set(id, (counts.get(id) || 0) + count);
  }
  return counts;
}

function missingMaterials(needed, inventory) {
  const have = inventoryMaterials(inventory);
  const requiredItems = new Map();
  for (const [block, count] of Object.entries(needed)) {
    const item = WALL_TORCH_ITEMS[block] ?? block;
    requiredItems.set(item, (requiredItems.get(item) ?? 0) + count);
  }
  return Object.fromEntries([...requiredItems]
    .map(([id, count]) => [id, Math.max(0, count - (have.get(id) || 0))])
    .filter(([, count]) => count > 0));
}

async function inspectAll(window, dimension, positions, signal) {
  const map = new Map();
  for (let index = 0; index < positions.length; index += 256) {
    if (signal?.aborted) throw new Error("建造已取消");
    const batch = positions.slice(index, index + 256);
    const result = await inspectBlocks(window, { dimension, positions: batch }, { timeoutMs: 15_000 });
    for (const block of result.blocks || []) map.set(key(block.position), block);
  }
  return map;
}

async function remainingMaterials(window, dimension, targets, signal) {
  const world = await inspectAll(window, dimension, targets.map(({ x, y, z }) => ({ x, y, z })), signal);
  const needed = {};
  for (const target of targets) {
    const observed = world.get(key(target));
    if (observed?.loaded && observed.blockId === target.blockId
        && (target.blockState === target.blockId || observed.blockState === target.blockState)) continue;
    needed[target.blockId] = (needed[target.blockId] ?? 0) + 1;
  }
  return needed;
}

function chooseFace(target, world) {
  for (const direction of DIRECTIONS) {
    const support = world.get(key(adjacent(target, direction)));
    if (support && support.loaded && !support.air && !support.replaceable) return direction[0];
  }
  return null;
}

function sortedTargets(targets) {
  return [...targets].sort((a, b) => Number(isAttached(a.blockId)) - Number(isAttached(b.blockId))
    || a.y - b.y || a.z - b.z || a.x - b.x);
}

async function moveToTarget(window, target, dimension, signal) {
  // The Mod deliberately caps one move request at 32 blocks. Walk in short
  // verified hops so a large blueprint can load nearby chunks like a player.
  for (let hop = 0; hop < 128; hop += 1) {
    if (signal?.aborted) throw new Error("建造已取消");
    const environment = await getEnvironment(window);
    const position = environment?.position;
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || !Number.isFinite(position.z)) throw new Error("无法读取当前位置，不能继续建造");
    const dx = target.x + 0.5 - position.x;
    const dz = target.z + 0.5 - position.z;
    const dy = target.y - position.y;
    const horizontal = Math.hypot(dx, dz);
    if (horizontal <= 20 && Math.abs(dy) <= 12) {
      const result = await moveTo(window, { x: target.x, y: target.y, z: target.z, dimension, distance: 2.5 }, { signal });
      if (result.ok === false) throw new Error(result.executionError || "前往蓝图目标失败");
      return result;
    }
    const scale = Math.min(18, Math.max(6, horizontal / 2));
    const length = Math.max(horizontal, 1);
    const step = {
      x: Math.round(position.x + (dx / length) * scale - 0.5),
      y: Math.round(Math.max(-64, Math.min(320, position.y + Math.max(-6, Math.min(6, dy))))),
      z: Math.round(position.z + (dz / length) * scale - 0.5),
    };
    const current = { x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z) };
    if (samePosition(step, current)) throw new Error("无法为蓝图目标生成分段移动点");
    const result = await moveTo(window, { ...step, dimension, distance: 2.5 }, { signal });
    if (result.ok === false) throw new Error(result.executionError || "前往蓝图施工区域失败");
  }
  throw new Error("前往蓝图施工区域超过安全步数限制");
}

async function updateTask(taskState, id, patch) {
  return taskState ? taskState.update(id, patch) : null;
}

/** Execute a Litematica plan through the existing authoritative Mod actions. */
export async function runBlueprintBuild(window, args, {
  taskState = null, eventQueue = null, signal, existingTask = null, activeTasks = new Map(), woodApi, report,
} = {}) {
  if (!window?.id) throw new Error("未选择 Minecraft 窗口");
  const allowPartial = args.allowPartial !== false;
  if (allowPartial && window.blueprintVersion !== undefined && window.blueprintVersion < 2) {
    throw new Error("当前窗口的 ControlMe Mod 版本过旧，更新并完全重启 Minecraft 后才能按现有材料打印");
  }
  const dimension = String(args.dimension).trim();
  const rotation = args.rotation ?? 0;
  let subRegions;
  if (args.placementId) {
    const live = await getLitematicaPlacements(window);
    const placement = live.placements?.find(({ id }) => id === args.placementId);
    if (!placement?.enabled) throw new Error("当前世界中找不到已启用的目标投影");
    if (!placement.schematicPath || !Array.isArray(placement.subRegions)) {
      throw new Error("投影未提供 schematics 内的文件路径或子区域，请更新 Mod 或检查投影来源");
    }
    if (safeBlueprintName(args.name) !== placement.schematicPath || live.dimension !== dimension
      || ["x", "y", "z"].some((axis) => args.origin[axis] !== placement.origin[axis])) {
      throw new Error("文件路径、坐标或维度与当前投影不一致，请重新读取投影");
    }
    if (placement.rotation !== "NONE" || placement.mirror !== "NONE" || rotation !== 0) {
      throw new Error("当前施工工具仅支持未旋转、未镜像的游戏内投影");
    }
    subRegions = placement.subRegions;
  }
  const blueprint = await readLitematic(args.name, {
    window, source: args.placementId ? "schematics" : undefined, subRegions,
    origin: args.origin, rotation, maxBlocks: args.maxBlocks ?? 32_768,
  });
  const task = existingTask || (taskState ? await taskState.create({
    kind: "blueprint_build",
    windowId: window.id,
    goal: { action: "minecraft_build_blueprint", name: blueprint.name, origin: blueprint.origin, rotation: blueprint.rotation },
    target: { blueprint: blueprint.name, blockCount: blueprint.blockCount },
    params: args,
    resumePolicy: "safe",
  }) : { id: `blueprint-${Date.now()}` });
  if (!existingTask && taskState) await taskState.markStarted(task.id);
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason || "建造已取消");
  if (signal?.aborted) abortFromCaller();
  signal?.addEventListener("abort", abortFromCaller, { once: true });
  const live = { taskId: task.id, controller, cancelled: false, blueprint, dimension, progress: { total: blueprint.blockCount, completed: 0, remaining: blueprint.blockCount, phase: "preflight" } };
  activeTasks.set(task.id, live);
  eventQueue?.publish?.("agent.task_started", { taskId: task.id, kind: "blueprint_build", blueprint: blueprint.name, windowId: window.id });
  const deadline = Date.now() + (args.maxMinutes ?? 15) * 60_000;
  const targets = sortedTargets(blueprint.targets).map(({ x, y, z, blockId, blockState }) => ({ x, y, z, blockId, blockState }));
  const total = targets.length;
  const supply = { logs: {}, planks: {} };
  let supplySession;
  let reported = false;
  const check = () => {
    controller.signal.throwIfAborted();
    if (Date.now() >= deadline) throw new Error("建造任务已达到时间上限");
  };
  const guardSupply = async () => {
    check();
    if (JSON.stringify(scopedWorld(await getState(window))) !== supplySession) {
      throw new Error("补木期间账号、存档或维度已切换");
    }
    check();
  };
  const updateProgress = async (patch) => {
    Object.assign(live.progress, patch);
    await updateTask(taskState, task.id, { progress: { ...live.progress } });
  };
  const supplyProgress = async (phase, info) => {
    await updateProgress({ phase, supplyTarget: info });
    eventQueue?.publish?.("agent.build_supply", { taskId: task.id, phase, ...info }, { windowId: window.id });
  };
  const prepareMaterials = async () => {
    check();
    let inventory = await getInventory(window);
    let needed = blueprint.materials;
    let missing = missingMaterials(needed, inventory);
    if (Object.keys(missing).length) {
      needed = await remainingMaterials(window, dimension, targets, controller.signal);
      missing = missingMaterials(needed, inventory);
    }
    if (woodApi && canSupplyWood(missing)) {
      const scope = scopedWorld(await getState(window));
      if (!scope || scope.world !== dimension) throw new Error("无法确认当前施工存档，请检查 Mod 和世界连接");
      supplySession ??= JSON.stringify(scope);
      await guardSupply();
      const result = await supplyBlueprintWood(window, {
        needed, missing, inventory, origin: blueprint.origin, targets, dimension, api: woodApi, signal: controller.signal,
        guard: guardSupply, deadline,
        logsAlreadyGathered: Object.values(supply.logs).reduce((sum, count) => sum + count, 0),
        progress: async (phase, info) => {
          await supplyProgress(phase, info);
          if (!reported && report) {
            reported = true;
            try { await report(window, "建造材料不足，我会先补齐木料，再继续施工。"); } catch {}
          }
        },
      });
      for (const kind of ["logs", "planks"]) {
        for (const [itemId, quantity] of Object.entries(result[kind])) supply[kind][itemId] = (supply[kind][itemId] ?? 0) + quantity;
      }
      await guardSupply();
      inventory = await getInventory(window);
      needed = await remainingMaterials(window, dimension, targets, controller.signal);
      missing = missingMaterials(needed, inventory);
      await supplyProgress("wood_ready", { supply, missing });
    }
    if (Object.keys(missing).length) throw new Error(`蓝图材料不足：${JSON.stringify(missing)}`);
    return missing;
  };
  try {
    const startBuilding = async (missing) => {
      if (supplySession) await guardSupply();
      check();
      await updateProgress({ phase: "dispatching", materials: blueprint.materials, missing, supply });
      check();
      return startBlueprintBuild(window, { dimension, targets, allowPartial, allowBreaking: args.allowBreaking === true }, {
        signal: controller.signal,
        timeoutMs: Math.max(1, deadline - Date.now()),
        onStarted: async (operation) => {
          await updateProgress({ total: operation.total, completed: operation.completed, remaining: operation.remaining, phase: operation.state, operationId: operation.id });
        },
        onProgress: async (operation) => {
          const progress = { total: operation.total, completed: operation.completed, remaining: operation.remaining, phase: operation.state, current: operation.current, blockState: operation.currentBlockState };
          await updateProgress(progress);
          eventQueue?.publish?.("agent.task_progress", { taskId: task.id, kind: "blueprint_build", ...progress });
        },
      });
    };
    let result = await startBuilding(allowPartial ? {} : await prepareMaterials());
    if (!allowPartial && result.ok === false && woodApi && result.executionError === "背包中没有指定的放置物品") {
      result = await startBuilding(await prepareMaterials());
    }
    if (result.ok === false) throw new Error(result.executionError || "蓝图建造失败");
    if (result.blueprint?.state === "partial") {
      const { completed, remaining, placed, missing, awaitingSupport, awaitingAccess, awaitingState, remoteAirRejected, message } = result.blueprint;
      const progress = { total, completed, remaining, placedThisRun: placed, phase: "partial", missing, awaitingSupport, awaitingAccess, awaitingState };
      if (awaitingSupport > 0) {
        progress.supportExplanation = `${awaitingSupport} 块缺少可用的相邻放置面，或当前状态仍需支撑。`;
        if (remoteAirRejected) {
          progress.supportExplanation += " 此次联机浮空放置未获确认，剩余方块继续按普通放置处理。";
        } else if (remoteAirRejected === undefined) {
          const state = await getState(window).catch(() => null);
          if (state?.serverAddress) progress.supportExplanation += " 当前运行的 Mod 版本仅在单机创造模式支持浮空放置。";
        }
      }
      if (taskState) await taskState.update(task.id, {
        status: "paused",
        progress: { ...live.progress, ...progress },
        failure: { failed: false, retryable: true, score: 0.5, reason: progress.supportExplanation ? `${message}。${progress.supportExplanation}` : message, category: "partial" },
      });
      eventQueue?.publish?.("agent.task_finished", { taskId: task.id, kind: "blueprint_build", status: "paused", ...progress }, { windowId: window.id });
      return { ok: true, state: "partial", taskId: task.id, blueprint: blueprint.name, ...progress, message };
    }
    const completed = Number(result.blueprint?.completed ?? total);
    const finished = { ok: true, taskId: task.id, blueprint: blueprint.name, origin: blueprint.origin, rotation: blueprint.rotation, total, placed: completed, materials: blueprint.materials, supply, stateVerification: "mod_block_state_readback" };
    if (taskState) await taskState.update(task.id, { status: "succeeded", finishedAt: new Date().toISOString(), progress: { ...live.progress, total, completed, remaining: 0, phase: "completed", supply }, failure: null });
    eventQueue?.publish?.("agent.task_finished", { taskId: task.id, kind: "blueprint_build", status: "succeeded", placed: completed });
    return finished;
  } catch (error) {
    const cancelled = controller.signal.aborted || live.cancelled;
    if (taskState) await taskState.update(task.id, { status: cancelled ? "cancelled" : "failed", finishedAt: new Date().toISOString(), failure: { failed: !cancelled, retryable: !cancelled, score: 0, reason: error.message || String(error), category: cancelled ? "cancelled" : "blueprint_build" } });
    eventQueue?.publish?.("agent.task_finished", { taskId: task.id, kind: "blueprint_build", status: cancelled ? "cancelled" : "failed", error: error.message || String(error) });
    if (cancelled) return { ok: false, cancelled: true, taskId: task.id, executionError: "建造已取消" };
    return { ok: false, taskId: task.id, executionError: error.message || String(error) };
  } finally {
    signal?.removeEventListener("abort", abortFromCaller);
    activeTasks.delete(task.id);
  }
}

export function registerBlueprintTools(registry, { taskState = null, eventQueue = null, activeTasks = new Map(), woodApi, report } = {}) {
  registry.register({
    name: "minecraft_blueprints",
    description: "列出允许目录中的 .litematic 相对路径。已知文件名时传 fileName 精确查找同名文件，使用返回的相对路径建造。",
    parameters: { type: "object", properties: { fileName: { type: "string", minLength: 1, maxLength: 512 } }, additionalProperties: false },
    readOnly: true,
    handler: (args, context) => listLitematicNames({ window: context.window, fileName: args.fileName }),
  });
  registry.register({
    name: "minecraft_build_blueprint",
    description: "按指定 .litematic 相对路径建造，需要明确 origin 和 dimension。默认用现有材料打印，缺料方块跳过。state=partial 表示任务暂停，汇报完成数量、缺料及 supportExplanation。打印已加载投影时先查询选中项，用 schematicPath 作为 name，传 placementId 和放置参数。只支持未旋转、未镜像且子区域未修改的投影。",
    parameters: BUILD_SCHEMA,
    timeoutMs: 15 * 60_000,
    handler: (args, context) => runBlueprintBuild(context.window, args, { taskState, eventQueue, signal: context.signal, activeTasks, woodApi, report }),
  });
  registry.register({
    name: "minecraft_build_status",
    description: "查询蓝图建造任务的实时状态、进度、当前方块和失败原因。",
    parameters: { type: "object", properties: { taskId: { type: "string", minLength: 1, maxLength: 100 } }, required: ["taskId"], additionalProperties: false },
    readOnly: true,
    handler: (args) => taskState?.get(args.taskId) || { ok: false, executionError: "建造任务不存在" },
  });
  registry.register({
    name: "minecraft_build_stop",
    description: "停止正在执行的蓝图建造任务，并保留已完成进度以便后续续跑。",
    parameters: { type: "object", properties: { taskId: { type: "string", minLength: 1, maxLength: 100 } }, required: ["taskId"], additionalProperties: false },
    handler: async (args, context) => {
      const current = taskState?.get(args.taskId);
      if (current && (current.kind !== "blueprint_build" || current.windowId !== String(context.window?.id))) throw new Error("目标不是当前窗口的蓝图任务");
      if (current && ["succeeded", "failed", "cancelled"].includes(current.status)) return current;
      const active = activeTasks.get(args.taskId);
      if (active) { active.cancelled = true; active.controller.abort("用户停止蓝图建造"); }
      return taskState ? taskState.cancel(args.taskId, "用户停止蓝图建造") : { ok: true, taskId: args.taskId, cancelled: true };
    },
  });
  return registry;
}

export { BUILD_SCHEMA, itemId, chooseFace };
