import { getEnvironment, getInventory, scanBlocks, moveTo, breakBlock } from "../minecraft/minecraft-mod-api.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { inspectBlocks, quoteOreStands } from "../minecraft/minecraft-mod-api.mjs";
import { validateSchema } from "../core/tool-registry.mjs";
import { EXPLORATION_SCHEMA } from "../minecraft/minecraft-exploration-schema.mjs";
import { oreClusters, oreQuoteStands, oreStandPoints, rankOreQuotes } from "./minecraft-ore-planning.mjs";

const DEFAULT_TARGET_BLOCKS = Object.freeze([
  "minecraft:coal_ore", "minecraft:deepslate_coal_ore",
  "minecraft:iron_ore", "minecraft:deepslate_iron_ore",
  "minecraft:copper_ore", "minecraft:deepslate_copper_ore",
  "minecraft:gold_ore", "minecraft:deepslate_gold_ore",
  "minecraft:redstone_ore", "minecraft:deepslate_redstone_ore",
  "minecraft:lapis_ore", "minecraft:deepslate_lapis_ore",
  "minecraft:diamond_ore", "minecraft:deepslate_diamond_ore",
  "minecraft:emerald_ore", "minecraft:deepslate_emerald_ore",
  "minecraft:nether_quartz_ore", "minecraft:ancient_debris",
]);

const DROP_BY_BLOCK = Object.freeze({
  "minecraft:coal_ore": "minecraft:coal", "minecraft:deepslate_coal_ore": "minecraft:coal",
  "minecraft:iron_ore": "minecraft:raw_iron", "minecraft:deepslate_iron_ore": "minecraft:raw_iron",
  "minecraft:copper_ore": "minecraft:raw_copper", "minecraft:deepslate_copper_ore": "minecraft:raw_copper",
  "minecraft:gold_ore": "minecraft:raw_gold", "minecraft:deepslate_gold_ore": "minecraft:raw_gold",
  "minecraft:redstone_ore": "minecraft:redstone", "minecraft:deepslate_redstone_ore": "minecraft:redstone",
  "minecraft:lapis_ore": "minecraft:lapis_lazuli", "minecraft:deepslate_lapis_ore": "minecraft:lapis_lazuli",
  "minecraft:diamond_ore": "minecraft:diamond", "minecraft:deepslate_diamond_ore": "minecraft:diamond",
  "minecraft:emerald_ore": "minecraft:emerald", "minecraft:deepslate_emerald_ore": "minecraft:emerald",
  "minecraft:nether_quartz_ore": "minecraft:quartz", "minecraft:ancient_debris": "minecraft:ancient_debris",
});


const TUNNEL_BLOCKS = new Set([
  "minecraft:stone", "minecraft:deepslate", "minecraft:tuff", "minecraft:granite",
  "minecraft:diorite", "minecraft:andesite", "minecraft:calcite", "minecraft:dirt", "minecraft:netherrack",
]);
const PATH_SUPPORT = new Set([...TUNNEL_BLOCKS, "minecraft:grass_block", "minecraft:cobbled_deepslate"]);
const MAX_MOVE_DISTANCE = 32;
const MAX_PATH_BLOCKS = 8;
const MAX_OPENINGS_PER_ROUTE = 2;

const DEFAULTS = Object.freeze({
  quantity: 8,
  maxMinutes: 10,
  maxBlocks: 64,
  maxExplorationSteps: 8,
  scanRadius: 16,
  returnWhenFull: false,
});

function number(value, fallback) {
  return value === undefined ? fallback : Number(value);
}

export function validateExplorationPlan(raw = {}) {
  validateSchema(raw, EXPLORATION_SCHEMA, "工具参数");
  const targetBlocks = [...new Set((raw.targetBlocks ?? DEFAULT_TARGET_BLOCKS).map((item) => String(item).trim().toLowerCase()))];
  if (targetBlocks.some((item) => !DROP_BY_BLOCK[item])) {
    throw new Error("targetBlocks 必须是后端支持掉落核验的矿石方块");
  }
  const quantity = number(raw.quantity, DEFAULTS.quantity);
  const maxMinutes = number(raw.maxMinutes, DEFAULTS.maxMinutes);
  const maxBlocks = number(raw.maxBlocks, DEFAULTS.maxBlocks);
  const maxExplorationSteps = number(raw.maxExplorationSteps, DEFAULTS.maxExplorationSteps);
  const scanRadius = number(raw.scanRadius, DEFAULTS.scanRadius);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 256) throw new Error("quantity 必须是 1 到 256 的整数");
  if (!Number.isFinite(maxMinutes) || maxMinutes <= 0 || maxMinutes > 15) throw new Error("maxMinutes 必须在 0 到 15 分钟之间");
  if (!Number.isInteger(maxBlocks) || maxBlocks < 1 || maxBlocks > 512) throw new Error("maxBlocks 必须是 1 到 512 的整数");
  if (!Number.isInteger(maxExplorationSteps) || maxExplorationSteps < 1 || maxExplorationSteps > 32) throw new Error("maxExplorationSteps 必须是 1 到 32 的整数");
  if (!Number.isInteger(scanRadius) || scanRadius < 4 || scanRadius > 16) throw new Error("scanRadius 必须是 4 到 16 的整数");
  return { targetBlocks, quantity, maxMinutes, maxBlocks, maxExplorationSteps, scanRadius, returnWhenFull: raw.returnWhenFull === true };
}

function positionOf(environment) {
  const position = environment?.position;
  const dimension = environment?.dimension;
  if (!position || !dimension || !["x", "y", "z"].every((key) => Number.isFinite(Number(position[key])))) {
    throw new Error("无法读取玩家位置或维度");
  }
  return { x: Math.floor(Number(position.x)), y: Math.floor(Number(position.y)), z: Math.floor(Number(position.z)), dimension: String(dimension) };
}

function countItem(inventory, itemId) {
  return (Array.isArray(inventory?.items) ? inventory.items : [])
    .filter((item) => String(item?.itemId || "").toLowerCase() === itemId)
    .reduce((sum, item) => sum + (Number.isFinite(Number(item?.count)) ? Number(item.count) : 0), 0);
}

function distance(a, b) {
  return Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y), Number(a.z) - Number(b.z));
}

function blockKey(block) {
  return `${block.dimension || ""}:${block.x},${block.y},${block.z}`;
}

function targetSort(a, b) {
  if (Boolean(a.visible) !== Boolean(b.visible)) return a.visible ? -1 : 1;
  if (Boolean(a.inReach) !== Boolean(b.inReach)) return a.inReach ? -1 : 1;
  return Number(a.distance ?? Infinity) - Number(b.distance ?? Infinity);
}

function scanTargets(scan, targetBlocks) {
  return (Array.isArray(scan?.blocks) ? scan.blocks : [])
    .filter((block) => targetBlocks.includes(String(block?.blockId || "").toLowerCase()))
    .map((block) => ({ ...block, dimension: block.dimension || scan.dimension, blockId: String(block.blockId).toLowerCase() }))
    .sort(targetSort);
}


function isCompleted(operation) {
  return operation?.ok !== false && operation?.move?.state === "completed";
}

function isCompletedBreak(operation) {
  return operation?.ok !== false && operation?.action?.state === "completed" && operation.action.changed === true;
}

function corridorCells(origin, target) {
  const cells = [];
  let { x, y, z } = origin;
  for (let step = 0; step < 3 && (x !== target.x || z !== target.z); step++) {
    if (Math.abs(target.x - x) >= Math.abs(target.z - z)) x += Math.sign(target.x - x);
    else z += Math.sign(target.z - z);
    cells.push({ x, y, z });
  }
  return cells;
}

function approachPoints(target, origin) {
  const dx = Math.sign(Number(origin.x) - Number(target.x));
  const dz = Math.sign(Number(origin.z) - Number(target.z));
  const points = [
    { x: target.x + (dx || 1), y: target.y, z: target.z, dimension: target.dimension },
    { x: target.x, y: target.y, z: target.z + (dz || 1), dimension: target.dimension },
    { x: target.x - (dx || 1), y: target.y, z: target.z, dimension: target.dimension },
    { x: target.x, y: target.y, z: target.z - (dz || 1), dimension: target.dimension },
  ];
  return [...new Map(points.map((point) => [`${point.x},${point.y},${point.z}`, point])).values()];
}

function explorationWaypoints(origin, step) {
  const radius = 8 + (step % 3) * 8;
  const ring = [
    [radius, 0], [0, radius], [-radius, 0], [0, -radius],
    [radius, radius], [-radius, radius], [-radius, -radius], [radius, -radius],
  ];
  const [x, z] = ring[step % ring.length];
  const scale = radius / Math.hypot(x, z);
  return { x: Math.round(origin.x + x * scale), y: origin.y, z: Math.round(origin.z + z * scale), dimension: origin.dimension };
}

function recoverableMoveRejection(error) {
  return /^(?:目标方块距离过远，最大允许距离为 32(?:\.0)? 格|目标区块尚未加载)$/u.test(error.message);
}

function abortIfNeeded(signal, shouldCancel) {
  if (signal?.aborted || shouldCancel?.()) throw new Error("寻矿任务已取消");
}

function failureCategory(error) {
  const text = String(error?.message || error || "寻矿失败");
  if (/背包满/u.test(text)) return "inventory_full";
  if (/安全|岩浆|生命|饥饿|暂停|界面/u.test(text)) return "safety_stop";
  if (/超时/u.test(text)) return "timeout";
  if (/没有安全|无法安全|卡住|路线/u.test(text)) return "stuck";
  return "exploration_error";
}

function terminalFailure(message, category = "exploration_error", retryable = true, extra = {}) {
  return { ok: false, executionError: message, failure: { failed: true, retryable, score: 0, reason: message, category }, ...extra };
}

function recoverableTargetMiss(result) {
  const text = String(result?.executionError || result?.action?.message || "");
  return /方块已变化|目标已不存在|目标位置已变化|目标区块尚未加载/u.test(text);
}

/**
 * Runs the bounded player-like exploration loop. It only reads loaded client
 * blocks and uses the normal move/break APIs. Hidden ore is never broken; when
 * navigation is blocked, only visible common terrain blocks may be opened one
 * at a time before the route is retried.
 */
export async function exploreForOre(window, rawPlan, {
  signal,
  getAllowThroughWallMining = () => false,
  api = { getEnvironment, getInventory, inspectBlocks, quoteOreStands, scanBlocks, moveTo, breakBlock },
  taskState = null,
  existingTask = null,
  beforeAction = null,
  shouldCancel = null,
  onTaskCreated = null,
  onTaskFinished = null,
  onProgress = null,
} = {}) {
  const plan = validateExplorationPlan(rawPlan);
  const startedAt = Date.now();
  const deadline = startedAt + plan.maxMinutes * 60_000;
  const seenTargets = new Set();
  const unreachableTargets = new Set();
  const visitedWaypoints = new Set();
  const minedBlocks = [];
  const pathBlocks = [];
  let explorationSteps = 0;
  let scans = 0;
  let moves = 0;
  let current = null;
  let initialInventory;
  let task = null;
  const progress = { state: "preparing", scans: 0, explorationSteps: 0, moves: 0, blocksBroken: 0, pathBlocksBroken: 0, collected: 0, targetBlocks: plan.targetBlocks };

  const update = async (state, extra = {}) => {
    Object.assign(progress, { state, ...extra });
    await onProgress?.({ ...progress });
    if (taskState && task) await taskState.update(task.id, { progress: { ...progress } });
  };
  const finish = async (result, status = result.ok ? "succeeded" : result.cancelled ? "cancelled" : "failed") => {
    if (taskState && task) await taskState.update(task.id, {
      status,
      finishedAt: new Date().toISOString(),
      progress: { ...result.progress },
      failure: result.failure || null,
    });
    await onTaskFinished?.(task, result);
    return result;
  };

  if (taskState && existingTask) task = existingTask;
  if (taskState && !task) {
    task = await taskState.create({ kind: "ore_exploration", windowId: window.id, goal: { action: "minecraft_explore_for_ore", ...plan }, target: { blocks: plan.targetBlocks, quantity: plan.quantity }, params: plan, resumePolicy: "safe", maxAttempts: 3 });
    await taskState.markStarted(task.id);
  }
  await onTaskCreated?.(task);
  try {
    initialInventory = await api.getInventory(window);
    current = { environment: await api.getEnvironment(window), inventory: initialInventory };
    const dimension = positionOf(current.environment).dimension;
    if (rawPlan.targetBlocks === undefined) {
      const netherOres = new Set(["minecraft:nether_quartz_ore", "minecraft:ancient_debris"]);
      plan.targetBlocks = plan.targetBlocks.filter((id) => netherOres.has(id) === (dimension === "minecraft:the_nether"));
      if (taskState && task) {
        await taskState.update(task.id, { target: { ...task.target, blocks: plan.targetBlocks }, params: { ...plan } });
      }
      progress.targetBlocks = plan.targetBlocks;
    }
    const baseline = new Map(Object.entries(DROP_BY_BLOCK).map(([, itemId]) => [itemId, countItem(initialInventory, itemId)]));
    const collected = () => [...new Set(plan.targetBlocks.map((blockId) => DROP_BY_BLOCK[blockId]))]
      .reduce((sum, itemId) => sum + Math.max(0, countItem(current?.inventory, itemId) - (baseline.get(itemId) || 0)), 0);
    const enough = () => collected() >= plan.quantity;
    const timedOut = () => Date.now() >= deadline;
    const act = async (method, args, options = {}) => {
      abortIfNeeded(signal, shouldCancel);
      if (timedOut()) throw new Error("寻矿任务超时");
      if (args.dimension !== dimension) throw new Error("寻矿期间维度已切换");
      await beforeAction?.();
      abortIfNeeded(signal, shouldCancel);
      return api[method](window, args, { ...options, signal });
    };
    await update("observing");
    let noProgressCycles = 0;


    const moveForMining = async (point) => {
      positionOf(current.environment);
      if (distance(current.environment.position, { x: point.x + 0.5, y: point.y + 0.5, z: point.z + 0.5 }) > MAX_MOVE_DISTANCE) return null;
      let moved;
      try {
        progress.moves = ++moves;
        moved = await act("moveTo", point);
      } catch (error) {
        if (!recoverableMoveRejection(error)) throw error;
      }
      if (moved?.move?.state === "safety_stop") throw new Error(moved.executionError || "移动触发安全保护");
      current.environment = await api.getEnvironment(window);
      return moved;
    };

    const canOpenPath = () => progress.pathBlocksBroken < MAX_PATH_BLOCKS
      && progress.blocksBroken + progress.pathBlocksBroken + 1 < plan.maxBlocks;
    const breakObstruction = async (target, obstacle, extra = {}) => {
      await update("opening_path", { target, obstacle, ...extra });
      let broken;
      try {
        broken = await act("breakBlock", {
          x: obstacle.x, y: obstacle.y, z: obstacle.z, dimension, expectedBlockId: obstacle.blockId,
        }, { safeOreOpening: true });
      } catch (error) {
        if (/^(?:开路方块已不符合安全条件|目标方块被遮挡|目标方块已变化，请重新扫描|目标位置是空气)$/u.test(error.message)) return false;
        throw error;
      }
      if (!isCompletedBreak(broken)) {
        if (broken?.action?.state === "safety_stop") throw new Error(broken.executionError || "开路触发安全保护");
        return false;
      }
      progress.pathBlocksBroken++;
      pathBlocks.push({ x: obstacle.x, y: obstacle.y, z: obstacle.z, blockId: obstacle.blockId });
      unreachableTargets.clear();
      current.environment = await api.getEnvironment(window);
      return true;
    };

    const openPath = async (target) => {
      if (!canOpenPath() || !api.inspectBlocks || current.environment.onGround !== true) return false;
      const origin = positionOf(current.environment);
      if (Math.abs(origin.y - target.y) > 1) return false;
      const cells = corridorCells(origin, target);
      if (!cells.length) return false;
      const positions = cells.flatMap((cell) => [-1, 0, 1].map((dy) => ({ ...cell, y: cell.y + dy })));
      if (positions.some(({ y }) => y < -64 || y > 320)) return false;
      const inspection = await api.inspectBlocks(window, { dimension, positions });
      if (inspection.dimension !== dimension) throw new Error("寻矿期间维度已切换");
      const world = new Map((inspection.blocks ?? []).filter((entry) => entry.loaded === true && entry.position).map((entry) => [blockKey(entry.position), entry]));
      for (const cell of cells) {
        const support = world.get(blockKey({ ...cell, y: cell.y - 1 }));
        if (!support?.collision || !PATH_SUPPORT.has(support.blockId)) return false;
        const column = [cell, { ...cell, y: cell.y + 1 }].map((point) => world.get(blockKey(point)));
        if (column.some((entry) => !entry || !entry.air && (!entry.collision || !TUNNEL_BLOCKS.has(entry.blockId)))) return false;
        const blockers = column.filter((entry) => !entry.air);
        if (!blockers.length) continue;
        const scan = await api.scanBlocks(window, { blocks: [...new Set(blockers.map(({ blockId }) => blockId))], radius: Math.min(4, plan.scanRadius), verticalRadius: 3, maxResults: 64 });
        progress.scans = ++scans;
        if (scan.dimension !== dimension) throw new Error("寻矿期间维度已切换");
        const obstacle = blockers.find((entry) => (scan.blocks ?? []).some((block) => block.visible && block.inReach
          && block.blockId === entry.blockId && blockKey({ x: block.x, y: block.y, z: block.z }) === blockKey(entry.position)));
        return obstacle ? breakObstruction(target, { ...obstacle.position, blockId: obstacle.blockId }) : false;
      }
      return false;
    };

    const moveWithPossibleOpening = async (point) => {
      let moved = await moveForMining(point);
      for (let cuts = 0; cuts < MAX_OPENINGS_PER_ROUTE && moved?.move?.state === "stuck"; cuts++) {
        if (!(await openPath(point))) break;
        moved = await moveForMining(point);
      }
      return moved;
    };

    const collectDrops = async () => {
      current.environment = await api.getEnvironment(window);
      const wanted = new Set(plan.targetBlocks.map((blockId) => DROP_BY_BLOCK[blockId]));
      const drops = (Array.isArray(current.environment?.nearbyEntities) ? current.environment.nearbyEntities : [])
        .filter((entity) => String(entity?.type || "").toLowerCase() === "minecraft:item")
        .filter((entity) => !entity.itemId || wanted.has(String(entity.itemId).toLowerCase()))
        .filter((entity) => ["x", "y", "z"].every((key) => Number.isFinite(Number(entity[key]))))
        .sort((a, b) => Number(a.distance ?? Infinity) - Number(b.distance ?? Infinity));
      for (const drop of drops) {
        abortIfNeeded(signal, shouldCancel);
        const moved = await moveForMining({
          x: Math.floor(Number(drop.x)), y: Math.floor(Number(drop.y)), z: Math.floor(Number(drop.z)),
          dimension: current.environment?.dimension, distance: 1,
        });
        if (isCompleted(moved)) {
          await delay(300, undefined, { signal });
          current.environment = await api.getEnvironment(window);
        }
      }
      current.inventory = await api.getInventory(window);
    };

    const quotePosition = ({ x, y, z }) => ({ x, y, z });
    const chooseQuotedTarget = async (candidates) => {
      const remaining = Math.min(plan.quantity - collected(), plan.maxBlocks - progress.blocksBroken - progress.pathBlocksBroken);
      const allowOpening = remaining > 0 && canOpenPath();
      const targets = candidates.slice(0, 64);
      let shortcutSupported = false;
      const quote = async (stands) => {
        abortIfNeeded(signal, shouldCancel);
        const result = await api.quoteOreStands(window, {
          dimension, stands, targets: targets.map(quotePosition), allowThroughWallMining: getAllowThroughWallMining(),
        });
        if (result.dimension !== dimension) throw new Error("寻矿期间维度已切换");
        shortcutSupported = result.shortcutSupported === true;
        progress.routeQuoteBudgetExhausted ||= result.budgetExhausted === true;
        return rankOreQuotes(result.quotes, targets, remaining, { allowOpening });
      };
      const plans = await quote(oreQuoteStands(targets, positionOf(current.environment)));
      const tried = new Set();
      let checkedShortcut = false;
      for (const selected of plans) {
        const key = blockKey(selected.stand);
        if (tried.has(key)) continue;
        if (tried.size >= 4) break;
        tried.add(key);
        const { stand, standingY, score, totalTicks, travelTicks, gain, opening, pillar } = selected;
        const openingTicks = opening?.ticks ?? 0;
        const pillarTicks = (pillar?.placementTicks ?? 0) + (pillar?.recoveryTicks ?? 0);
        const routeQuote = { stand, standingY, score, totalTicks, travelTicks, gain, openingTicks, pillar,
          miningAndPickupTicks: totalTicks - travelTicks - openingTicks - pillarTicks };
        await update("route_selected", { target: selected.target, routeQuote });
        let confirmed = selected;
        if (!selected.here) {
          if (!checkedShortcut && shortcutSupported && canOpenPath() && travelTicks > 25) {
            checkedShortcut = true;
            const maxCuts = Math.min(MAX_OPENINGS_PER_ROUTE, MAX_PATH_BLOCKS - progress.pathBlocksBroken,
              plan.maxBlocks - progress.blocksBroken - progress.pathBlocksBroken - 1);
            const result = await api.quoteOreStands(window, { dimension, shortcutStand: quotePosition(stand), maxCuts });
            if (result.dimension !== dimension) throw new Error("寻矿期间维度已切换");
            const shortcut = result.shortcut;
            if (shortcut && shortcut.cuts >= 1 && shortcut.cuts <= maxCuts
                && TUNNEL_BLOCKS.has(shortcut.obstacle?.blockId)
                && shortcut.shortcutTicks + shortcut.openingTicks + 10 < shortcut.walkingTicks) {
              if (await breakObstruction(selected.target, shortcut.obstacle, { routeQuote, shortcut })) return { opened: true };
            }
          }
          const moved = await moveForMining({ ...stand, dimension, distance: 0.5 });
          if (!isCompleted(moved)) continue;
          confirmed = (await quote([])).find((plan) => plan.here);
          if (!confirmed) continue;
        }
        if (!confirmed.opening) return { target: confirmed.target, pillar: confirmed.pillar };
        const obstacle = confirmed.opening;
        if (await breakObstruction(confirmed.target, obstacle, { routeQuote })) return { opened: true };
      }
      return null;
    };

    while (!enough()) {
      abortIfNeeded(signal, shouldCancel);
      if (timedOut()) return finish(terminalFailure("寻矿任务超时", "timeout", true, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
      if (progress.blocksBroken + progress.pathBlocksBroken >= plan.maxBlocks) return finish(terminalFailure("达到最大挖掘方块数", "limit_reached", false, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
      if (plan.returnWhenFull && current.inventory?.full === true) return finish(terminalFailure("背包已满", "inventory_full", false, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
      await update("scanning", { collected: collected() });
      const scansForCycle = [Math.min(8, plan.scanRadius), plan.scanRadius].filter((radius, index, list) => index === 0 || radius !== list[index - 1]);
      let candidates = [];
      for (const radius of scansForCycle) {
        abortIfNeeded(signal, shouldCancel);
        const scan = await api.scanBlocks(window, { blocks: plan.targetBlocks, radius, maxResults: 64 });
        scans += 1;
        progress.scans = scans;
        const found = scanTargets(scan, plan.targetBlocks).filter((item) => !seenTargets.has(blockKey(item)) && !unreachableTargets.has(blockKey(item)));
        candidates = [...new Map([...candidates, ...found].map((block) => [blockKey(block), block])).values()].sort(targetSort);
        if (!api.quoteOreStands && candidates.some((item) => item.visible || (item.inReach && getAllowThroughWallMining()))) break;
      }

      let quotedTarget;
      let quotedPillar;
      if (api.quoteOreStands && candidates.length) {
        const choice = await chooseQuotedTarget(candidates);
        if (choice?.opened) continue;
        if (choice?.target) {
          quotedTarget = choice.target;
          quotedPillar = choice.pillar;
        }
      }
      if (candidates.length) {
        const clusters = oreClusters(candidates);
        const canMine = (block) => block?.inReach && (block.visible || getAllowThroughWallMining());
        const origins = positionOf(current.environment);
        const rankCluster = (cluster) => Math.min(...cluster.map((block) => distance(origins, block))) - Math.min(8, cluster.length) * 2;
        clusters.sort((a, b) => Number(b.some(canMine)) - Number(a.some(canMine)) || rankCluster(a) - rankCluster(b));
        const cluster = quotedTarget ? clusters.find((entry) => entry.includes(quotedTarget)) : clusters[0];
        let target = quotedTarget || cluster.find(canMine) || cluster[0];
        progress.clusterSize = cluster.length;
        if (!quotedTarget && !canMine(target)) {
          const dimension = current.environment.dimension;
          const stands = api.inspectBlocks ? await oreStandPoints(window, cluster, origins, dimension, api.inspectBlocks) : [];
          const points = (stands.length ? stands.map(({ point }) => point)
            : target.visible ? [target] : approachPoints({ ...target, dimension }, origins))
            .map(({ x, y, z }) => ({ x, y, z, dimension, distance: stands.length ? 0.5 : 1 }));
          const confirmTarget = async () => {
            const verify = await api.scanBlocks(window, { blocks: [...new Set(cluster.map((block) => block.blockId))], radius: 4, verticalRadius: 6, maxResults: 64 });
            progress.scans = ++scans;
            const observed = scanTargets(verify, plan.targetBlocks).find((block) => canMine(block) && cluster.some((member) => blockKey(member) === blockKey(block)));
            if (!observed) return false;
            target = observed;
            return true;
          };
          let reachable = false;
          const blocked = [];
          for (const point of points) {
            abortIfNeeded(signal, shouldCancel);
            await update("navigating", { target, stand: { x: point.x, y: point.y, z: point.z }, targetVisible: Boolean(target.visible) });
            const moved = await moveForMining(point);
            if (moved?.move?.state === "stuck") blocked.push(point);
            if (isCompleted(moved) && await confirmTarget()) { reachable = true; break; }
          }
          if (!reachable) {
            for (const point of blocked.slice(0, 2)) {
              if (!canOpenPath()) break;
              if (isCompleted(await moveWithPossibleOpening(point)) && await confirmTarget()) { reachable = true; break; }
            }
          }
          if (!reachable) {
            for (const block of cluster) unreachableTargets.add(blockKey(block));
            noProgressCycles += 1;
            continue;
          }
        }
        seenTargets.add(blockKey(target));
        await update(quotedPillar ? "pillaring" : "breaking", { target, pillar: quotedPillar ?? null });
        if (progress.blocksBroken + progress.pathBlocksBroken >= plan.maxBlocks) return finish(terminalFailure("达到最大挖掘方块数", "limit_reached", false, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
        const orePillar = api.quoteOreStands ? (quotedPillar ? { height: quotedPillar.height, material: quotedPillar.material } : null) : undefined;
        let broken;
        try {
          broken = await act("breakBlock", { x: target.x, y: target.y, z: target.z, dimension: target.dimension || current.environment?.dimension, expectedBlockId: target.blockId },
            { allowThroughWallMining: getAllowThroughWallMining(), orePillar });
        } catch (error) {
          if (api.quoteOreStands && error.message === "寻矿垫高报价已变化") continue;
          throw error;
        }
        if (broken?.ok === false || broken?.action?.state !== "completed" || broken.action.changed !== true) {
          if (broken?.executionError && !recoverableTargetMiss(broken)) {
            const category = failureCategory(broken.executionError);
            return finish(terminalFailure(broken.executionError, category, !["inventory_full", "safety_stop"].includes(category), { progress: { ...progress, collected: collected() }, taskId: task?.id }));
          }
          noProgressCycles += 1;
          continue;
        }
        minedBlocks.push({ x: target.x, y: target.y, z: target.z, blockId: target.blockId });
        progress.blocksBroken += 1;
        await update("verifying_drop", { blocksBroken: progress.blocksBroken });
        await collectDrops();
        progress.collected = collected();
        noProgressCycles = 0;
        continue;
      }

      if (explorationSteps >= plan.maxExplorationSteps) {
        const reason = progress.routeQuoteBudgetExhausted ? "已达到探索步数上限，部分站位未能在寻路预算内确认"
          : "已达到探索步数上限，当前已探索区域未发现足够可采矿物";
        return finish(terminalFailure(reason, "target_not_found", true, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
      }
      const origin = positionOf(current.environment);
      const waypoint = explorationWaypoints(origin, explorationSteps);
      const waypointKey = `${waypoint.x},${waypoint.y},${waypoint.z}`;
      explorationSteps += 1;
      progress.explorationSteps = explorationSteps;
      if (visitedWaypoints.has(waypointKey)) continue;
      visitedWaypoints.add(waypointKey);
      await update("exploring", { waypoint });
      const moved = await moveWithPossibleOpening(waypoint);
      if (moved?.ok === false || moved?.move?.state !== "completed") {
        noProgressCycles += 1;
        if (noProgressCycles >= 3) return finish(terminalFailure("连续三个探索航点均无法安全到达", "stuck", true, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
        continue;
      }
      current.inventory = await api.getInventory(window);
      unreachableTargets.clear();
      noProgressCycles = 0;
    }
    const result = { ok: true, state: "completed", collected: progress.collected, requestedQuantity: plan.quantity, blocksBroken: progress.blocksBroken, pathBlocksBroken: progress.pathBlocksBroken, minedBlocks, pathBlocks, progress: { ...progress, state: "completed" }, taskId: task?.id };
    return finish(result);
  } catch (error) {
    const cancelled = signal?.aborted || /已取消/u.test(String(error?.message || ""));
    const category = cancelled ? "cancelled" : failureCategory(error);
    const message = cancelled ? "寻矿任务已取消" : (error?.message || String(error));
    const result = terminalFailure(message, category, !["cancelled", "inventory_full", "safety_stop"].includes(category), { cancelled, progress: { ...progress }, taskId: task?.id });
    return finish(result, cancelled ? "cancelled" : "failed");
  }
}

export function registerExplorationTools(registry, { taskState = null, api, getAllowThroughWallMining, activeTasks = new Map(), eventQueue = null } = {}) {
  registry.register({
    name: "minecraft_explore_for_ore",
    description: "分阶段扫描已加载区域，安全靠近矿石并在交互范围内挖掘，读取背包确认掉落。是否允许挖掘被遮挡方块由后台配置决定。",
    parameters: EXPLORATION_SCHEMA,
    readOnly: false,
    timeoutMs: 15 * 60_000,
    handler: (args, context) => {
      let taskId = null;
      return exploreForOre(context.window, args, {
        signal: context.signal,
        getAllowThroughWallMining,
        api,
        taskState,
        beforeAction: context.beforeOreAction,
        shouldCancel: () => Boolean(taskId && activeTasks.get(taskId)?.cancelled),
        onTaskCreated: (task) => {
          if (task) { taskId = task.id; activeTasks.set(task.id, { callId: context.callId, cancelled: false }); }
          context.onOreTaskCreated?.(task);
        },
        onTaskFinished: (task) => { if (task) activeTasks.delete(task.id); },
        onProgress: (progress) => eventQueue?.publish?.("agent.task_progress", { taskId, kind: "ore_exploration", progress }, { source: "ore-exploration", windowId: context.window?.id }),
      });
    },
  });
  return { registry, activeTasks };
}

export { DEFAULT_TARGET_BLOCKS, DROP_BY_BLOCK, DEFAULTS };
