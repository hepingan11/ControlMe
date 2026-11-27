import { getEnvironment, getInventory, scanBlocks, moveTo, breakBlock } from "../minecraft/minecraft-mod-api.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { inspectBlocks, quoteOreStands } from "../minecraft/minecraft-mod-api.mjs";
import { validateSchema } from "../core/tool-registry.mjs";
import { DEFAULT_ORE_MAX_BLOCKS, EXPLORATION_SCHEMA, ORE_MAX_BLOCKS_SCHEMA } from "../minecraft/minecraft-exploration-schema.mjs";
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
const MAX_PICKUP_OPENINGS = 3;
const MAX_PICKUP_ATTEMPTS = 8;
const PICKUP_OPENING_CHANGED = "拾取开路已不符合安全条件";

const DEFAULTS = Object.freeze({
  quantity: 8,
  maxMinutes: 10,
  maxBlocks: DEFAULT_ORE_MAX_BLOCKS,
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
  getDirectOreMining = () => false,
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
    task = await taskState.create({
      kind: "ore_exploration",
      windowId: window.id,
      goal: { action: "minecraft_explore_for_ore", ...plan },
      target: { blocks: plan.targetBlocks, quantity: plan.quantity },
      params: plan,
      progress,
      resumePolicy: "safe",
      maxAttempts: 3,
    });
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
    const wantedDrops = new Set(plan.targetBlocks.map((blockId) => DROP_BY_BLOCK[blockId]));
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
    let staircaseMoves = 0;
    let directRouteTarget;
    let directRoutingSupported = true;

    const moveForMining = async (point, options) => {
      positionOf(current.environment);
      if (distance(current.environment.position, { x: point.x + 0.5, y: point.y + 0.5, z: point.z + 0.5 }) > MAX_MOVE_DISTANCE) return null;
      let moved;
      try {
        progress.moves = ++moves;
        moved = await act("moveTo", point, options);
      } catch (error) {
        if (!recoverableMoveRejection(error)) throw error;
      }
      if (moved?.move?.state === "safety_stop") throw new Error(moved.executionError || "移动触发安全保护");
      current.environment = await api.getEnvironment(window);
      return moved;
    };

    const remainingBreaks = () => plan.maxBlocks === 0 ? Infinity
      : plan.maxBlocks - progress.blocksBroken - progress.pathBlocksBroken;
    const remainingFallbackCuts = () => plan.maxBlocks === 0 ? Infinity : MAX_PATH_BLOCKS - progress.pathBlocksBroken;
    const canOpenPath = () => remainingFallbackCuts() > 0 && remainingBreaks() > 1;
    const breakObstruction = async (target, obstacle, extra = {}) => {
      await update(extra.pickupOpening ? "opening_pickup" : extra.oreDescentTarget ? "descending" : "opening_path", { target, obstacle, ...extra });
      let broken;
      try {
        broken = await act("breakBlock", {
          x: obstacle.x, y: obstacle.y, z: obstacle.z, dimension, expectedBlockId: obstacle.blockId,
        }, extra.directOpening ? { directOpening: extra.directOpening }
          : extra.pickupOpening ? { pickupOpening: extra.pickupOpening }
          : extra.oreDescentTarget ? { oreDescentTarget: extra.oreDescentTarget }
          : { safeOreOpening: true, stairLanding: extra.stairLanding });
      } catch (error) {
        if (extra.pickupOpening && error.message === PICKUP_OPENING_CHANGED) return false;
        if (/^(?:开路方块已不符合安全条件|暴力挖矿开路已不符合安全条件|下挖落点已不符合安全条件|目标方块被遮挡|目标方块已变化，请重新扫描|目标位置是空气)$/u.test(error.message)) return false;
        throw error;
      }
      if (!isCompletedBreak(broken)) {
        if (extra.pickupOpening && broken?.action?.changed === false
            && (broken.executionError || broken.action.message) === PICKUP_OPENING_CHANGED) return false;
        if (broken?.action?.state === "safety_stop") throw new Error(broken.executionError || "开路触发安全保护");
        return false;
      }
      progress.pathBlocksBroken++;
      pathBlocks.push({ x: obstacle.x, y: obstacle.y, z: obstacle.z, blockId: obstacle.blockId });
      unreachableTargets.clear();
      current.environment = await api.getEnvironment(window);
      if (extra.oreDescentTarget) current.inventory = await api.getInventory(window);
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

    const nearbyDrops = () => (Array.isArray(current.environment?.nearbyEntities) ? current.environment.nearbyEntities : [])
        .filter((entity) => String(entity?.type || "").toLowerCase() === "minecraft:item")
        .filter((entity) => !entity.itemId || wantedDrops.has(String(entity.itemId).toLowerCase()))
        .filter((entity) => ["x", "y", "z"].every((key) => Number.isFinite(Number(entity[key]))))
        .sort((a, b) => Number(a.distance ?? Infinity) - Number(b.distance ?? Infinity));

    const deferredDrops = new Map();
    const deferredVeins = new Set();
    const deferDrop = (drop) => deferredDrops.set(drop.entityId, { player: { ...current.environment.position }, drop });
    const canRetryDrop = (drop) => {
      const previous = deferredDrops.get(drop.entityId);
      return !previous || distance(previous.player, current.environment.position) >= 1.5 || distance(previous.drop, drop) >= 0.75;
    };
    const collectQuotedDrops = async () => {
      const attempted = new Set();
      const retriedOpening = new Set();
      let pendingLanding;
      let pickupCuts = 0;
      for (let attempt = 0; attempt < MAX_PICKUP_ATTEMPTS && !enough(); attempt++) {
        abortIfNeeded(signal, shouldCancel);
        if (timedOut()) throw new Error("寻矿任务超时");
        if (plan.returnWhenFull && current.inventory.full === true) break;
        const drops = nearbyDrops().filter((drop) => Number.isInteger(drop.entityId)
          && !attempted.has(drop.entityId) && canRetryDrop(drop)).slice(0, 8);
        if (!drops.length) break;
        const maxCuts = Math.max(0, Math.min(MAX_PICKUP_OPENINGS - pickupCuts, remainingBreaks()));
        const quote = await api.quoteOreStands(window, {
          dimension, pickupItems: drops.map((drop) => drop.entityId), maxCuts,
          ...(pendingLanding ? { pickupLanding: pendingLanding } : {}),
        });
        if (quote.dimension !== dimension) throw new Error("寻矿期间维度已切换");
        const route = quote.pickup ?? quote.pickupAdvance;
        const opening = quote.pickupOpening;
        const drop = drops.find((item) => item.entityId === (route ?? opening)?.entityId);
        if (!drop) {
          for (const item of drops) deferDrop(item);
          await update("pickup_unreachable", { pendingDrops: drops.map(({ entityId, itemId, x, y, z }) => ({ entityId, itemId, x, y, z })),
            pickupReason: quote.budgetExhausted ? "route_budget_exhausted" : "no_safe_pickup_route" });
          break;
        }
        const before = collected();
        let advanced = false;
        if (!route) {
          if (maxCuts <= 0 || !opening.landing || ![opening.x, opening.y, opening.z].every(Number.isInteger)
              || !(TUNNEL_BLOCKS.has(opening.blockId) || opening.blockId === "minecraft:grass_block")) break;
          const pickupOpening = { entityId: drop.entityId, landing: quotePosition(opening.landing) };
          if (await breakObstruction(drop, opening, { pickupOpening })) {
            pickupCuts++;
            pendingLanding = pickupOpening.landing;
            continue;
          }
          pendingLanding = undefined;
          await delay(250, undefined, { signal });
        } else if ([route.x, route.y, route.z].every(Number.isInteger) && Math.floor(route.standingY) === route.y) {
          const stand = quotePosition(route);
          await update("collecting_drop", { pickupDrop: drop, pickupStand: stand });
          const arrived = route.here || isCompleted(await moveForMining({ ...stand, dimension, distance: 0.5 },
            { oreCenter: true, standingY: route.standingY }));
          if (arrived) await delay(350, undefined, { signal });
          advanced = arrived && Boolean(quote.pickupAdvance);
          if (advanced) pendingLanding = undefined;
        }
        current.environment = await api.getEnvironment(window);
        current.inventory = await api.getInventory(window);
        if (collected() > before) {
          deferredDrops.clear();
          await update("verifying_drop", { collected: collected(), pendingDrops: [], pickupReason: null });
        }
        if (advanced) continue;
        const remainingDrop = nearbyDrops().find((item) => item.entityId === drop.entityId);
        if (!route && remainingDrop && !retriedOpening.has(drop.entityId)) {
          retriedOpening.add(drop.entityId);
          continue;
        }
        attempted.add(drop.entityId);
        if (remainingDrop) {
          deferDrop(remainingDrop);
          await update("pickup_unreachable", { pendingDrops: [remainingDrop], pickupReason: "pickup_not_confirmed" });
        }
      }
    };

    const collectDrops = async () => {
      current.environment = await api.getEnvironment(window);
      current.inventory = await api.getInventory(window);
      if (enough()) return;
      const drops = nearbyDrops();
      if (api.quoteOreStands && drops.some((drop) => Number.isInteger(drop.entityId))) {
        await collectQuotedDrops();
        return;
      }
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
    const canMine = (block) => {
      const player = current.environment.position;
      return block?.inReach && (block.visible || getAllowThroughWallMining())
        && !(block.y < player.y && Math.abs(block.x + 0.5 - player.x) < 1 && Math.abs(block.z + 0.5 - player.z) < 1);
    };
    const tryStaircase = async (candidates) => {
      if (staircaseMoves >= 8 || !canOpenPath() || current.environment.onGround !== true) return false;
      const origin = positionOf(current.environment);
      const target = candidates.filter((block) => origin.y - block.y >= 2 && origin.y - block.y <= 6
          && Math.hypot(block.x - origin.x, block.z - origin.z) <= 4)
        .sort((a, b) => distance(origin, a) - distance(origin, b))[0];
      if (!target) return false;
      let landing;
      let changed = false;
      for (let cuts = 0; cuts <= 3; cuts++) {
        abortIfNeeded(signal, shouldCancel);
        if (timedOut()) throw new Error("寻矿任务超时");
        const maxCuts = Math.min(3 - cuts, remainingFallbackCuts(), remainingBreaks() - 1);
        const quote = await api.quoteOreStands(window, {
          dimension, stairTarget: quotePosition(target), maxCuts, ...(landing ? { landing } : {}),
        });
        if (quote.dimension !== dimension) throw new Error("寻矿期间维度已切换");
        const point = quote.sideStep ?? quote.stair?.landing;
        if (!point || ![point.x, point.y, point.z].every(Number.isInteger)
            || (landing && blockKey(point) !== blockKey(landing))
            || Math.abs(point.x - origin.x) + Math.abs(point.z - origin.z) !== 1
            || point.y !== origin.y - (quote.sideStep ? 0 : 1)) break;
        if (quote.stair?.obstacle) {
          const obstacle = quote.stair.obstacle;
          if (maxCuts <= 0 || !TUNNEL_BLOCKS.has(obstacle.blockId) || obstacle.x !== point.x || obstacle.z !== point.z
              || !Number.isInteger(obstacle.y) || obstacle.y < point.y || obstacle.y > point.y + 2) break;
          landing = point;
          if (!(await breakObstruction(target, obstacle, { stairLanding: landing }))) break;
          changed = true;
          continue;
        }
        await update(quote.sideStep ? "sidestepping" : "descending", { target, stand: point });
        staircaseMoves++;
        const moved = await moveForMining({ ...point, dimension, distance: 0.5 });
        const arrived = positionOf(current.environment);
        if (isCompleted(moved) && current.environment.onGround === true
            && arrived.x === point.x && arrived.y === point.y && arrived.z === point.z) {
          unreachableTargets.clear();
          return true;
        }
        break;
      }
      return changed;
    };

    const chooseDescent = async (descent, candidates) => {
      if (!descent || current.environment.onGround !== true) return null;
      const origin = positionOf(current.environment);
      const target = candidates.find((block) => block.x === origin.x && block.z === origin.z
        && blockKey(quotePosition(block)) === blockKey(descent.target ?? {}));
      const depth = origin.y - (target?.y ?? origin.y);
      const blockBudget = remainingBreaks();
      if (depth < 1 || depth > blockBudget || descent.x !== origin.x || descent.y !== origin.y - 1 || descent.z !== origin.z) return null;
      const oreDescentTarget = quotePosition(target);
      if (depth === 1 && descent.blockId === target.blockId) return { target, oreDescentTarget };
      if (depth > 1 && (TUNNEL_BLOCKS.has(descent.blockId) || descent.blockId === "minecraft:grass_block")
          && await breakObstruction(target, descent, { oreDescentTarget })) return { opened: true };
      return null;
    };

    const approachDescent = async (approach, candidates) => {
      if (!approach || current.environment.onGround !== true) return null;
      const { stand, target: targetPos } = approach;
      const target = candidates.find((block) => blockKey(quotePosition(block)) === blockKey(targetPos ?? {}));
      const origin = positionOf(current.environment);
      const budget = remainingBreaks();
      if (!target || !stand || stand.x !== target.x || stand.z !== target.z || stand.y !== origin.y
          || Math.abs(stand.x - origin.x) + Math.abs(stand.z - origin.z) > 6
          || stand.y - target.y < 1 || stand.y - target.y > budget) return null;
      await update("approaching_descent", { target, stand });
      const moved = await moveForMining({ ...stand, dimension, distance: 0.5 }, { oreCenter: true });
      if (!isCompleted(moved) || blockKey(quotePosition(positionOf(current.environment))) !== blockKey(stand)) return null;
      const quote = await api.quoteOreStands(window, { dimension, stands: [], targets: [quotePosition(target)] });
      if (quote.dimension !== dimension) throw new Error("寻矿期间维度已切换");
      if (quote.descentRejected) progress.descentRejected = quote.descentRejected;
      return chooseDescent(quote.descent, [target]);
    };

    const recheckDescentAfterMove = async (previous, candidates) => {
      if (!api.quoteOreStands || current.environment.onGround !== true) return null;
      const origin = positionOf(current.environment);
      if (blockKey(origin) === blockKey(previous)) return null;
      const below = candidates.filter((block) => block.x === origin.x && block.z === origin.z && block.y < origin.y);
      if (!below.length) return null;
      abortIfNeeded(signal, shouldCancel);
      const quote = await api.quoteOreStands(window, { dimension, stands: [], targets: below.map(quotePosition) });
      if (quote.dimension !== dimension) throw new Error("寻矿期间维度已切换");
      if (quote.descentRejected) progress.descentRejected = quote.descentRejected;
      return await chooseDescent(quote.descent, below)
        ?? await approachDescent(quote.descentApproach, below);
    };

    const chooseQuotedTarget = async (candidates) => {
      const remaining = Math.min(plan.quantity - collected(), remainingBreaks());
      const allowOpening = remaining > 0 && canOpenPath();
      const targets = candidates.slice(0, 64);
      let shortcutSupported = false;
      let staircaseSupported = false;
      let descent;
      let descentApproach;
      const quote = async (stands) => {
        abortIfNeeded(signal, shouldCancel);
        const result = await api.quoteOreStands(window, {
          dimension, stands, targets: targets.map(quotePosition),
        });
        if (result.dimension !== dimension) throw new Error("寻矿期间维度已切换");
        shortcutSupported = result.shortcutSupported === true;
        staircaseSupported ||= result.staircaseSupported === true;
        descent = result.descent;
        descentApproach = result.descentApproach;
        if (result.descentRejected) progress.descentRejected = result.descentRejected;
        progress.routeQuoteBudgetExhausted ||= result.budgetExhausted === true;
        return rankOreQuotes(result.quotes, targets, remaining, { allowOpening });
      };
      const plans = await quote(oreQuoteStands(targets, positionOf(current.environment)));
      if (!plans.some((plan) => plan.here && !plan.opening && !plan.pillar)) {
        let choice = await chooseDescent(descent, targets);
        if (choice) return choice;
        descent = undefined;
        if (descentApproach?.stand
            && blockKey(descentApproach.stand) === blockKey(quotePosition(positionOf(current.environment)))) {
          choice = await approachDescent(descentApproach, targets);
          if (choice) return choice;
          descentApproach = undefined;
        }
      }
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
            const maxCuts = Math.min(MAX_OPENINGS_PER_ROUTE, remainingFallbackCuts(), remainingBreaks() - 1);
            const result = await api.quoteOreStands(window, { dimension, shortcutStand: quotePosition(stand), maxCuts });
            if (result.dimension !== dimension) throw new Error("寻矿期间维度已切换");
            const shortcut = result.shortcut;
            if (shortcut && shortcut.cuts >= 1 && shortcut.cuts <= maxCuts
                && TUNNEL_BLOCKS.has(shortcut.obstacle?.blockId)
                && shortcut.shortcutTicks + shortcut.openingTicks + 10 < shortcut.walkingTicks) {
              if (await breakObstruction(selected.target, shortcut.obstacle, { routeQuote, shortcut })) return { opened: true };
            }
          }
          const previous = positionOf(current.environment);
          const moved = await moveForMining({ ...stand, dimension, distance: 0.5 });
          confirmed = isCompleted(moved) ? (await quote([])).find((plan) => plan.here) : null;
          if (!confirmed) {
            const choice = await recheckDescentAfterMove(previous, targets);
            if (choice) return choice;
            continue;
          }
        }
        if (!confirmed.opening) return { target: confirmed.target, pillar: confirmed.pillar };
        const obstacle = confirmed.opening;
        if (await breakObstruction(confirmed.target, obstacle, { routeQuote })) return { opened: true };
      }
      return await chooseDescent(descent, targets) ?? await approachDescent(descentApproach, targets) ?? { staircaseSupported };
    };

    const chooseExcavationRoute = async (candidates) => {
      abortIfNeeded(signal, shouldCancel);
      const maxCuts = Math.min(ORE_MAX_BLOCKS_SCHEMA.maximum, remainingBreaks() - 1);
      const targets = candidates.slice(0, 64);
      let quote;
      try {
        quote = await api.quoteOreStands(window, { dimension, directTargets: targets.map(quotePosition), maxCuts });
      } catch (error) {
        if (error.message !== "不支持的参数：directTargets") throw error;
        directRoutingSupported = false;
        return null;
      }
      if (quote.dimension !== dimension) throw new Error("寻矿期间维度已切换");
      progress.routeQuoteBudgetExhausted ||= quote.budgetExhausted === true;
      const route = quote.directRoute;
      const target = route && targets.find((block) => blockKey(quotePosition(block)) === blockKey(route.target));
      if (!target) return null;
      const { landing, obstacle } = route;
      if (!landing) return { target, oreDescentTarget: route.mineBelow ? route.target : undefined };
      await update("route_selected", { target, stand: landing, routeDistance: route.distance });
      if (obstacle) {
        if (maxCuts > 0 && await breakObstruction(target, obstacle, { directOpening: { landing, target: route.target } })) {
          return { advanced: true, target };
        }
        return null;
      }
      const previous = current.environment.position;
      const moved = await moveForMining({ ...landing, dimension, distance: 0.5 }, { oreCenter: true });
      return isCompleted(moved) && distance(previous, current.environment.position) > 0.01 ? { advanced: true, target } : null;
    };

    if (api.quoteOreStands && nearbyDrops().some((drop) => Number.isInteger(drop.entityId))) {
      await collectDrops();
      progress.collected = collected();
    }
    while (!enough()) {
      abortIfNeeded(signal, shouldCancel);
      if (timedOut()) return finish(terminalFailure("寻矿任务超时", "timeout", true, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
      if (remainingBreaks() <= 0) return finish(terminalFailure("达到最大挖掘方块数", "limit_reached", false, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
      if (plan.returnWhenFull && current.inventory?.full === true) return finish(terminalFailure("背包已满", "inventory_full", false, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
      await update("scanning", { collected: collected() });
      const scansForCycle = [Math.min(8, plan.scanRadius), plan.scanRadius].filter((radius, index, list) => index === 0 || radius !== list[index - 1]);
      let candidates = [];
      for (const radius of scansForCycle) {
        abortIfNeeded(signal, shouldCancel);
        const scan = await api.scanBlocks(window, { blocks: plan.targetBlocks, radius, maxResults: 64 });
        scans += 1;
        progress.scans = scans;
        const found = scanTargets(scan, plan.targetBlocks).filter((item) => !seenTargets.has(blockKey(item))
          && !unreachableTargets.has(blockKey(item)) && !deferredVeins.has(blockKey(item)));
        candidates = [...new Map([...candidates, ...found].map((block) => [blockKey(block), block])).values()].sort(targetSort);
        if (!api.quoteOreStands && candidates.some((item) => item.visible || (item.inReach && getAllowThroughWallMining()))) break;
      }

      let quotedTarget;
      let quotedPillar;
      let oreDescentTarget;
      let fromExcavationRoute = false;
      if (api.quoteOreStands && candidates.length) {
        const previousTarget = candidates.find((block) => blockKey(block) === directRouteTarget);
        const preferExcavation = getDirectOreMining() === true || Boolean(previousTarget);
        let choice;
        if (preferExcavation && directRoutingSupported) {
          choice = await chooseExcavationRoute(previousTarget ? [previousTarget] : candidates);
          fromExcavationRoute = Boolean(choice);
        }
        directRouteTarget = undefined;
        if (!choice) {
          choice = await chooseQuotedTarget(candidates);
          if ((!preferExcavation || (previousTarget && candidates.length > 1)) && !choice?.target && !choice?.opened && directRoutingSupported
              && !candidates.some((block) => block.visible && canMine(block))) {
            const route = await chooseExcavationRoute(candidates);
            if (route) {
              choice = route;
              fromExcavationRoute = true;
            }
          }
        }
        if (choice?.advanced) {
          directRouteTarget = blockKey(choice.target);
          continue;
        }
        if (choice?.opened) continue;
        if (choice?.target) {
          quotedTarget = choice.target;
          quotedPillar = choice.pillar;
          oreDescentTarget = choice.oreDescentTarget;
        } else if (choice?.staircaseSupported && !candidates.some(canMine) && await tryStaircase(candidates)) {
          continue;
        }
      }
      if (candidates.length) {
        const clusters = oreClusters(candidates);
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
          let opened = false;
          const blocked = [];
          const confirmAfterMove = async (moved, previous) => {
            if (isCompleted(moved) && await confirmTarget()) return true;
            const choice = await recheckDescentAfterMove(previous, cluster);
            if (choice?.opened) {
              opened = true;
              return true;
            }
            if (!choice?.target) return false;
            target = choice.target;
            oreDescentTarget = choice.oreDescentTarget;
            return true;
          };
          for (const point of points) {
            abortIfNeeded(signal, shouldCancel);
            await update("navigating", { target, stand: { x: point.x, y: point.y, z: point.z }, targetVisible: Boolean(target.visible) });
            const previous = positionOf(current.environment);
            const moved = await moveForMining(point);
            if (moved?.move?.state === "stuck") blocked.push(point);
            if (await confirmAfterMove(moved, previous)) { reachable = true; break; }
          }
          if (!reachable) {
            for (const point of blocked.slice(0, 2)) {
              if (!canOpenPath()) break;
              const previous = positionOf(current.environment);
              if (await confirmAfterMove(await moveWithPossibleOpening(point), previous)) { reachable = true; break; }
            }
          }
          if (opened) continue;
          if (!reachable) {
            for (const block of cluster) unreachableTargets.add(blockKey(block));
            noProgressCycles += 1;
            continue;
          }
        }
        seenTargets.add(blockKey(target));
        await update(oreDescentTarget ? "descending" : quotedPillar ? "pillaring" : "breaking", { target, pillar: quotedPillar ?? null });
        if (remainingBreaks() <= 0) return finish(terminalFailure("达到最大挖掘方块数", "limit_reached", false, { progress: { ...progress, collected: collected() }, taskId: task?.id }));
        const orePillar = api.quoteOreStands ? (quotedPillar ? { height: quotedPillar.height, material: quotedPillar.material } : null) : undefined;
        let broken;
        try {
          broken = await act("breakBlock", { x: target.x, y: target.y, z: target.z, dimension: target.dimension || current.environment?.dimension, expectedBlockId: target.blockId },
            oreDescentTarget ? { oreDescentTarget } : { allowThroughWallMining: !fromExcavationRoute && getAllowThroughWallMining(), orePillar });
        } catch (error) {
          if (api.quoteOreStands && error.message === "寻矿垫高报价已变化") continue;
          if (oreDescentTarget && error.message === "下挖落点已不符合安全条件") {
            seenTargets.delete(blockKey(target));
            unreachableTargets.add(blockKey(target));
            continue;
          }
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
        const dropId = DROP_BY_BLOCK[target.blockId];
        const beforePickup = countItem(current.inventory, dropId);
        await update("verifying_drop", { blocksBroken: progress.blocksBroken });
        await collectDrops();
        if (!fromExcavationRoute && getAllowThroughWallMining() && !target.visible && countItem(current.inventory, dropId) <= beforePickup
            && nearbyDrops().some((drop) => drop.itemId === dropId && deferredDrops.has(drop.entityId) && distance(drop, target) <= 4)) {
          for (const block of cluster) deferredVeins.add(blockKey(block));
          await update("pickup_unreachable", { deferredVein: quotePosition(target), collected: collected() });
        }
        progress.collected = collected();
        noProgressCycles = 0;
        continue;
      }

      if (explorationSteps >= plan.maxExplorationSteps) {
        if (progress.pendingDrops?.length) {
          return finish(terminalFailure("仍有目标掉落物未确认拾取，当前找不到可用的拾取路线", "pickup_unreachable", true,
            { progress: { ...progress, collected: collected() }, taskId: task?.id }));
        }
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

export function registerExplorationTools(registry, { taskState = null, api, getAllowThroughWallMining, getDirectOreMining,
  getMaxBlocks = () => DEFAULT_ORE_MAX_BLOCKS, activeTasks = new Map(), eventQueue = null } = {}) {
  registry.register({
    name: "minecraft_explore_for_ore",
    description: "分阶段扫描已加载区域，安全靠近矿石并在交互范围内挖掘，读取背包确认掉落。是否允许挖掘被遮挡方块由后台配置决定。",
    parameters: EXPLORATION_SCHEMA,
    readOnly: false,
    timeoutMs: 15 * 60_000,
    handler: (args, context) => {
      let taskId = null;
      const configuredLimit = getMaxBlocks();
      let maxBlocks = args.maxBlocks ?? configuredLimit;
      if (configuredLimit > 0 && (maxBlocks === 0 || maxBlocks > configuredLimit)) maxBlocks = configuredLimit;
      return exploreForOre(context.window, { ...args, maxBlocks }, {
        signal: context.signal,
        getAllowThroughWallMining,
        getDirectOreMining,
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
