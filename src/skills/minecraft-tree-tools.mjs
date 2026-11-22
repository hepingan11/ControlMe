import { setTimeout as delay } from "node:timers/promises";
import { validateSchema } from "../core/tool-registry.mjs";
import { getEnvironment, getInventory, scanBlocks, moveTo, breakBlock } from "../minecraft/minecraft-mod-api.mjs";
import { TREE_DEFAULTS, TREE_LOGS, TREE_LEAVES, TREE_DROPS, TREE_SCHEMA } from "../minecraft/minecraft-tree-schema.mjs";

const LOGS = new Set(TREE_LOGS);
const LEAVES = new Set(TREE_LEAVES);
const DROPS = new Set(TREE_DROPS);
const MAX_SCAN_RADIUS = 64;
const MAX_SCAN_VERTICAL_RADIUS = 32;
const MAIN_INVENTORY_SLOTS = 36;
const MAX_LEAVES_PER_TARGET = 6;
const MAX_LEAVES_PER_TASK = 64;
const MAX_LOGS_PER_PICKUP = 8;
const SUPPORT_REJECTION = /禁止挖掘脚下支撑方块/u;
const TARGET_OBSCURED = /(?:目标方块|挖掘目标)被遮挡/u;
const TARGET_UNAVAILABLE = /方块已变化|目标已不存在|目标位置已变化|目标区块尚未加载|目标位置是空气|超出 4\.5 格交互距离/u;
const STAND_OFFSETS = [[2, 0], [-2, 0], [0, 2], [0, -2]];

export function treeInventoryFull(inventory, itemId) {
  if (Array.isArray(inventory?.items)) {
    const main = inventory.items.filter((stack) => Number.isInteger(stack.slot) && stack.slot >= 0 && stack.slot < MAIN_INVENTORY_SLOTS);
    if (new Set(main.map((stack) => stack.slot)).size === MAIN_INVENTORY_SLOTS) {
      return !main.some((stack) => (itemId ? stack.itemId === itemId : LOGS.has(stack.itemId)) && stack.count < 64);
    }
  }
  return inventory?.full === true;
}

function number(value, fallback) { return value === undefined ? fallback : Number(value); }

export function validateTreePlan(raw = {}) {
  validateSchema(raw, TREE_SCHEMA, "砍树参数");
  const quantity = number(raw.quantity, TREE_DEFAULTS.quantity);
  const maxMinutes = number(raw.maxMinutes, TREE_DEFAULTS.maxMinutes);
  const maxBlocks = number(raw.maxBlocks, TREE_DEFAULTS.maxBlocks);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 256) throw new Error("quantity 必须是 1 到 256 的整数");
  if (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || maxMinutes > 15) throw new Error("maxMinutes 必须在 0 到 15 分钟之间");
  if (!Number.isInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > 512) throw new Error("maxBlocks 必须是 1 到 512 的整数");
  if (raw.itemId !== undefined && !LOGS.has(raw.itemId)) throw new Error("itemId 必须是支持的原木或菌柄");
  return { ...(raw.itemId ? { itemId: raw.itemId } : {}), quantity, maxMinutes, maxBlocks, returnWhenFull: raw.returnWhenFull === true };
}

function positionOf(environment) {
  const position = environment?.position;
  const dimension = environment?.dimension;
  if (!position || !dimension || !["x", "y", "z"].every((key) => Number.isFinite(Number(position[key])))) {
    throw new Error("无法读取玩家位置或维度");
  }
  return { x: Math.floor(Number(position.x)), y: Math.floor(Number(position.y)), z: Math.floor(Number(position.z)), dimension: String(dimension) };
}

function distance(a, b) {
  return Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y), Number(a.z) - Number(b.z));
}

function key(block) { return `${block.dimension || ""}:${block.x},${block.y},${block.z}`; }

function countItem(inventory, itemIds) {
  const wanted = new Set(itemIds);
  return (Array.isArray(inventory?.items) ? inventory.items : [])
    .filter((item) => wanted.has(String(item?.itemId || "").toLowerCase()))
    .reduce((sum, item) => sum + Math.max(0, Number(item?.count) || 0), 0);
}

function completedMove(result) { return result?.ok !== false && result?.move?.state === "completed"; }
function completedBreak(result) { return result?.ok !== false && result?.action?.state === "completed" && result.action.changed === true; }

function belowPlayer(target, position) {
  return position && target.y < position.y
    && Math.abs(target.x + 0.5 - position.x) < 1
    && Math.abs(target.z + 0.5 - position.z) < 1;
}

function failure(message, category = "tree_chopping", retryable = true, extra = {}) {
  return { ok: false, executionError: message, failure: { failed: true, retryable, score: 0, reason: message, category }, ...extra };
}

function failureCategory(error) {
  const text = String(error?.message || error || "砍树失败");
  if (/背包(?:已)?满/u.test(text)) return "inventory_full";
  if (/没有安全可通行路线|卡住/u.test(text)) return "stuck";
  if (/安全|岩浆|生命|饥饿|暂停|界面/u.test(text)) return "safety_stop";
  if (/超时/u.test(text)) return "timeout";
  if (/卡住|路线/u.test(text)) return "stuck";
  return "tree_chopping";
}

function adjacent(a, b) {
  return Math.abs(Number(a.x) - Number(b.x)) + Math.abs(Number(a.y) - Number(b.y)) + Math.abs(Number(a.z) - Number(b.z)) === 1;
}

function clusters(logs) {
  const remaining = new Map(logs.map((block) => [key(block), block]));
  const result = [];
  while (remaining.size) {
    const first = remaining.values().next().value;
    const queue = [first];
    remaining.delete(key(first));
    const cluster = [];
    while (queue.length) {
      const current = queue.shift();
      cluster.push(current);
      for (const candidate of [...remaining.values()]) {
        if (String(candidate.blockId).toLowerCase() !== String(current.blockId).toLowerCase()) continue;
        if (!adjacent(current, candidate)) continue;
        remaining.delete(key(candidate));
        queue.push(candidate);
      }
    }
    result.push(cluster);
  }
  return result;
}

function nearestCluster(logClusters, origin, consumed) {
  return logClusters
    .map((blocks) => blocks.filter((block) => !consumed.has(key(block))))
    .filter((blocks) => blocks.length)
    .map((blocks) => ({
      blocks,
      distance: Math.min(...blocks.map((block) => distance(origin, block))),
      ready: blocks.filter((block) => block.visible && block.inReach).length,
    }))
    .sort((a, b) => b.ready - a.ready || (a.distance - Math.min(a.blocks.length, 8)) - (b.distance - Math.min(b.blocks.length, 8)))[0] || null;
}

function sortedTargets(blocks, origin) {
  return [...blocks].sort((a, b) => b.y - a.y || distance(origin, a) - distance(origin, b));
}

function abortIfNeeded(signal, shouldCancel) {
  if (signal?.aborted || shouldCancel?.()) throw new Error("砍树任务已取消");
}

function approachPoint(origin, target, maxDistance = 24) {
  const dx = Number(target.x) - Number(origin.x);
  const dz = Number(target.z) - Number(origin.z);
  const horizontal = Math.hypot(dx, dz);
  if (horizontal <= maxDistance) return { x: Math.floor(target.x), y: Math.min(target.y, origin.y), z: Math.floor(target.z), dimension: target.dimension || origin.dimension };
  const scale = maxDistance / horizontal;
  return {
    x: Math.floor(Number(origin.x) + dx * scale), y: Math.floor(Number(origin.y)),
    z: Math.floor(Number(origin.z) + dz * scale), dimension: target.dimension || origin.dimension,
  };
}

export async function chopTrees(window, rawPlan, {
  signal,
  api = { getEnvironment, getInventory, scanBlocks, moveTo, breakBlock },
  taskState = null,
  existingTask = null,
  shouldCancel = null,
  beforeAction = null,
  onTaskCreated = null,
  onTaskFinished = null,
  onProgress = null,
} = {}) {
  const plan = validateTreePlan(rawPlan);
  const deadline = Date.now() + plan.maxMinutes * 60_000;
  const progress = { state: "preparing", scans: 0, moves: 0, blocksBroken: 0, leavesCleared: 0, treesFound: 0, treesChopped: 0, collected: 0, scanRadius: MAX_SCAN_RADIUS };
  const chopped = [];
  const consumed = new Set();
  let current = null;
  let initialInventory = null;
  let task = existingTask;

  const update = async (state, extra = {}) => {
    Object.assign(progress, { state, ...extra });
    await onProgress?.({ ...progress });
    if (taskState && task) await taskState.update(task.id, { progress: { ...progress } });
  };
  const finish = async (result, status = result.ok ? "succeeded" : result.cancelled ? "cancelled" : "failed") => {
    if (taskState && task) await taskState.update(task.id, { status, finishedAt: new Date().toISOString(), progress: { ...result.progress }, failure: result.failure || null });
    await onTaskFinished?.(task, result);
    return result;
  };
  if (taskState && !task) {
    task = await taskState.create({ kind: "tree_chopping", windowId: window.id, goal: { action: "minecraft_chop_tree", ...plan }, target: { quantity: plan.quantity }, params: plan, resumePolicy: "safe", maxAttempts: 3 });
    await taskState.markStarted(task.id);
  }
  await onTaskCreated?.(task);

  try {
    initialInventory = await api.getInventory(window);
    const logItems = plan.itemId ? [plan.itemId] : TREE_LOGS;
    const wantedLogs = plan.itemId ? new Set(logItems) : LOGS;
    const baseline = countItem(initialInventory, logItems);
    const collected = () => Math.max(0, countItem(current?.inventory, logItems) - baseline);
    const enough = () => collected() >= plan.quantity;
    const timedOut = () => Date.now() >= deadline;
    const fail = (message, category, retryable = true) => finish(failure(message, category, retryable, {
      progress: { ...progress, collected: collected() }, taskId: task?.id,
    }));
    current = { environment: await api.getEnvironment(window), inventory: initialInventory };

    const collectDrops = async () => {
      current.environment = await api.getEnvironment(window);
      const drops = (Array.isArray(current.environment?.nearbyEntities) ? current.environment.nearbyEntities : [])
        .filter((entity) => String(entity?.type || "").toLowerCase() === "minecraft:item")
        .filter((entity) => (plan.itemId ? wantedLogs : DROPS).has(String(entity?.itemId || "").toLowerCase()))
        .filter((entity) => ["x", "y", "z"].every((field) => Number.isFinite(Number(entity[field]))))
        .sort((a, b) => Number(a.distance ?? Infinity) - Number(b.distance ?? Infinity));
      for (const drop of drops) {
        abortIfNeeded(signal, shouldCancel);
        if (timedOut() || enough() || (plan.returnWhenFull && treeInventoryFull(current.inventory, plan.itemId))) break;
        await beforeAction?.();
        const moved = await api.moveTo(window, { x: Math.floor(Number(drop.x)), y: Math.floor(Number(drop.y)), z: Math.floor(Number(drop.z)), dimension: current.environment.dimension, distance: 1 }, { signal });
        progress.moves += 1;
        if (completedMove(moved)) {
          await delay(300, undefined, { signal });
          current.environment = await api.getEnvironment(window);
          current.inventory = await api.getInventory(window);
        }
      }
      current.inventory = await api.getInventory(window);
      progress.collected = collected();
    };

    const move = async (point) => {
      await beforeAction?.();
      progress.moves += 1;
      let result;
      try { result = await api.moveTo(window, point, { signal }); }
      catch (error) {
        if (TARGET_UNAVAILABLE.test(error.message)) return false;
        throw error;
      }
      const reason = result?.executionError || result?.move?.message;
      if (!completedMove(result) && (result?.move?.state === "safety_stop" || failureCategory(reason) === "safety_stop")) {
        throw new Error(reason || "移动触发安全保护");
      }
      if (!completedMove(result)) return false;
      current.environment = await api.getEnvironment(window);
      return true;
    };

    const moveNear = async (target) => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        abortIfNeeded(signal, shouldCancel);
        if (timedOut()) return false;
        const origin = positionOf(current.environment);
        const point = approachPoint(origin, target);
        if (!(await move(point))) return false;
        if (distance(positionOf(current.environment), target) <= 4.6) return true;
      }
      return false;
    };

    const inspectTarget = async (target) => {
      const verify = await api.scanBlocks(window, { blocks: [target.blockId], radius: 5, verticalRadius: 6, maxResults: 64 }, { treeOnly: true });
      progress.scans += 1;
      if (verify.dimension && verify.dimension !== (target.dimension || current.environment.dimension)) throw new Error("砍树目标所在维度已变化");
      return (verify.blocks || []).find((block) => block.x === target.x && block.y === target.y
        && block.z === target.z && block.blockId === target.blockId && block.treeCandidate === true);
    };

    const breakBlockAt = async (block, extra = {}, treeHarvest = false) => {
      await beforeAction?.();
      abortIfNeeded(signal, shouldCancel);
      const position = { x: block.x, y: block.y, z: block.z, dimension: block.dimension || current.environment.dimension };
      try {
        return await api.breakBlock(window, { ...position, expectedBlockId: block.blockId, ...extra }, { signal, treeHarvest });
      } catch (error) {
        if (![SUPPORT_REJECTION, TARGET_OBSCURED, TARGET_UNAVAILABLE].some((pattern) => pattern.test(error.message))) throw error;
        return { ok: false, executionError: error.message };
      }
    };

    const exposeTarget = async (target, attemptedLeaves) => {
      while (!timedOut()) {
        abortIfNeeded(signal, shouldCancel);
        const observed = await inspectTarget(target);
        if (!observed?.inReach) return false;
        if (observed.visible) return true;
        const leaf = observed.leafObstruction;
        if (!LEAVES.has(leaf?.blockId) || ![leaf.x, leaf.y, leaf.z].every(Number.isInteger)
            || belowPlayer(leaf, current.environment.position) || distance(leaf, target) > 9
            || attemptedLeaves.has(key(leaf)) || attemptedLeaves.size >= MAX_LEAVES_PER_TARGET
            || progress.leavesCleared >= MAX_LEAVES_PER_TASK) return false;
        attemptedLeaves.add(key(leaf));
        await update("clearing_leaves", { target });
        const result = await breakBlockAt({ ...leaf, dimension: target.dimension }, { naturalLeaf: true });
        if (completedBreak(result)) {
          progress.leavesCleared += 1;
          continue;
        }
        const reason = result?.executionError || result?.action?.message;
        if (result?.action?.state === "safety_stop" || failureCategory(reason) === "safety_stop") {
          throw new Error(reason || "清理树叶触发安全保护");
        }
        if (!TARGET_UNAVAILABLE.test(reason ?? "")) return false;
      }
      return false;
    };

    const moveOffSupport = async (target, attemptedLeaves) => {
      await update("repositioning", { target });
      for (const [offsetX, offsetZ] of STAND_OFFSETS) {
        abortIfNeeded(signal, shouldCancel);
        if (timedOut()) return false;
        const point = { x: target.x + offsetX, y: target.y, z: target.z + offsetZ,
          dimension: current.environment.dimension, distance: 0.5 };
        if (!(await move(point))) continue;
        if (!belowPlayer(target, current.environment.position) && await exposeTarget(target, attemptedLeaves)) return true;
      }
      return false;
    };

    const breakTarget = async (target) => {
      await update("breaking", { target });
      return breakBlockAt(target, {}, true);
    };

    let blockedSupport = false;
    while (!enough() && progress.blocksBroken < plan.maxBlocks) {
      abortIfNeeded(signal, shouldCancel);
      if (timedOut()) return fail("砍树任务超时", "timeout");
      if (plan.returnWhenFull && treeInventoryFull(current.inventory, plan.itemId)) return fail("背包已满", "inventory_full", false);
      await update("scanning", { collected: collected() });
      const scan = await api.scanBlocks(window, { blocks: logItems, radius: MAX_SCAN_RADIUS, verticalRadius: MAX_SCAN_VERTICAL_RADIUS, maxResults: 256 }, { timeoutMs: 20_000, treeOnly: true });
      progress.scans += 1;
      progress.scanRadius = scan?.radius ?? MAX_SCAN_RADIUS;
      progress.verticalScanRadius = scan?.verticalRadius ?? MAX_SCAN_VERTICAL_RADIUS;
      const logs = (Array.isArray(scan?.blocks) ? scan.blocks : [])
        .filter((block) => wantedLogs.has(String(block?.blockId || "").toLowerCase()))
        .filter((block) => block.treeCandidate === true)
        .filter((block) => !consumed.has(key(block)));
      if (!logs.length) return fail(blockedSupport ? "部分原木是脚下支撑，未找到安全的侧面站位或其他可达树干" : "当前扫描范围内没有找到更多带天然叶冠的树干", "target_not_found");
      const origin = positionOf(current.environment);
      const treeClusters = clusters(logs);
      progress.treesFound = Math.max(progress.treesFound, treeClusters.length);
      const selected = nearestCluster(treeClusters, origin, consumed);
      if (!selected) return fail("没有可继续砍伐的树干", "target_not_found");
      const targets = sortedTargets(selected.blocks, origin);
      let treeBroken = 0;
      let awaitingPickup = 0;
      for (const target of targets) {
        if (enough() || progress.blocksBroken >= plan.maxBlocks) break;
        abortIfNeeded(signal, shouldCancel);
        if (timedOut()) return fail("砍树任务超时", "timeout");
        if (plan.returnWhenFull && treeInventoryFull(current.inventory, plan.itemId)) return fail("背包已满", "inventory_full", false);
        consumed.add(key(target));
        const attemptedLeaves = new Set();
        const onSupport = belowPlayer(target, current.environment.position);
        if (!onSupport && !(target.visible && target.inReach)) {
          if (!(distance(positionOf(current.environment), target) <= 6 && await exposeTarget(target, attemptedLeaves))) {
            await update("navigating", { target });
            if (!(await moveNear(target))) continue;
            if (!belowPlayer(target, current.environment.position) && !(await exposeTarget(target, attemptedLeaves))) continue;
          }
        }
        let broken = belowPlayer(target, current.environment.position) ? null : await breakTarget(target);
        if (!broken || SUPPORT_REJECTION.test(broken.executionError ?? "")) {
          if (!(await moveOffSupport(target, attemptedLeaves))) {
            blockedSupport = true;
            continue;
          }
          if (timedOut()) return fail("砍树任务超时", "timeout");
          broken = await breakTarget(target);
          if (SUPPORT_REJECTION.test(broken.executionError ?? "")) {
            blockedSupport = true;
            continue;
          }
        }
        if (!completedBreak(broken) && TARGET_OBSCURED.test(broken?.executionError ?? "")
            && await exposeTarget(target, attemptedLeaves)) {
          broken = await breakTarget(target);
        }
        if (!completedBreak(broken)) {
          if (broken?.executionError && !TARGET_UNAVAILABLE.test(broken.executionError) && !TARGET_OBSCURED.test(broken.executionError)) {
            const category = failureCategory(broken.executionError);
            return fail(broken.executionError, category, !["inventory_full", "safety_stop"].includes(category));
          }
          continue;
        }
        treeBroken += 1;
        progress.blocksBroken += 1;
        chopped.push({ x: target.x, y: target.y, z: target.z, blockId: target.blockId });
        current.inventory = await api.getInventory(window);
        progress.collected = collected();
        awaitingPickup += 1;
        if (!enough() && awaitingPickup >= Math.min(MAX_LOGS_PER_PICKUP, plan.quantity - collected())) {
          await update("collecting", { blocksBroken: progress.blocksBroken });
          await collectDrops();
          awaitingPickup = 0;
        }
      }
      if (treeBroken > 0) {
        progress.treesChopped += 1;
        if (!enough() && awaitingPickup) {
          await update("collecting", { blocksBroken: progress.blocksBroken });
          await collectDrops();
        }
      }
    }
    if (!enough()) return fail("达到砍伐方块上限，背包里的原木仍未达到目标数量", "block_limit", false);
    return finish({ ok: true, state: "completed", collected: progress.collected, requestedQuantity: plan.quantity, blocksBroken: progress.blocksBroken, leavesCleared: progress.leavesCleared, treesFound: progress.treesFound, treesChopped: progress.treesChopped, chopped, progress: { ...progress, state: "completed" }, taskId: task?.id });
  } catch (error) {
    const cancelled = signal?.aborted || /已取消/u.test(String(error?.message || ""));
    const category = cancelled ? "cancelled" : failureCategory(error);
    const result = failure(cancelled ? "砍树任务已取消" : error?.message || String(error), category, !["cancelled", "inventory_full", "safety_stop"].includes(category), { cancelled, progress: { ...progress }, taskId: task?.id });
    return finish(result, cancelled ? "cancelled" : "failed");
  }
}

export function registerTreeTools(registry, { taskState = null, api, activeTasks = new Map(), eventQueue = null } = {}) {
  registry.register({
    name: "minecraft_chop_tree",
    description: "扫描附近已加载并有天然叶冠的树簇，避开疑似建筑原木。同一树簇自上而下砍伐、集中拾取，最后核验背包。",
    parameters: TREE_SCHEMA,
    readOnly: false,
    timeoutMs: 15 * 60_000,
    handler: (args, context) => {
      let taskId = null;
      return chopTrees(context.window, args, {
        signal: context.signal,
        api,
        taskState: context.collectionJob ? null : taskState,
        beforeAction: context.beforeCollectionAction,
        shouldCancel: () => Boolean(taskId && activeTasks.get(taskId)?.cancelled),
        onTaskCreated: (task) => { if (task) { taskId = task.id; activeTasks.set(task.id, { callId: context.callId, cancelled: false }); } },
        onTaskFinished: (task) => { if (task) activeTasks.delete(task.id); },
        onProgress: (progress) => eventQueue?.publish?.("agent.task_progress", { taskId, kind: "tree_chopping", progress }, { source: "tree-chopping", windowId: context.window?.id }),
      });
    },
  });
  return { registry, activeTasks };
}

export { TREE_LOGS, TREE_LEAVES, TREE_DROPS, TREE_DEFAULTS, LOGS, LEAVES, DROPS };

