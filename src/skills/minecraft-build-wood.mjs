import { TREE_LOGS } from "../minecraft/minecraft-tree-schema.mjs";
import { chopTrees } from "./minecraft-tree-tools.mjs";

const MAX_SUPPLY_LOGS = 256;
const SUPPLY_RADIUS = 64;
const PLANKS_PER_LOG = 4;
const plankSources = new Map(TREE_LOGS.map((log) => [log.replace(/_(?:log|stem)$/u, "_planks"), log]));
const supported = (itemId) => TREE_LOGS.includes(itemId) || plankSources.has(itemId);

export function canSupplyWood(missing) {
  return Object.keys(missing).some(supported);
}

export async function supplyBlueprintWood(window, { needed, missing, inventory, origin, targets, dimension, api, signal, guard, progress, deadline, logsAlreadyGathered }) {
  const protectedBlocks = new Set(targets.map(({ x, y, z }) => `${x},${y},${z}`));
  const nearSite = (point) => Math.hypot(point.x - origin.x, point.z - origin.z) <= SUPPLY_RADIUS;
  const verifyPosition = async () => {
    await guard();
    const environment = await api.getEnvironment(window);
    if (environment.dimension !== dimension || !environment.position || !nearSite(environment.position)) {
      throw new Error("补木需要在施工点附近的同一维度进行");
    }
    return environment;
  };
  const treeApi = {
    ...api,
    getEnvironment: verifyPosition,
    scanBlocks: async (selected, args, options) => {
      const scan = await api.scanBlocks(selected, args, options);
      return { ...scan, blocks: scan.blocks.filter((block) => nearSite(block) && !protectedBlocks.has(`${block.x},${block.y},${block.z}`)) };
    },
    moveTo: async (selected, point, options) => nearSite(point)
      ? api.moveTo(selected, point, options) : { ok: false, executionError: "目标超出施工点补木范围" },
    breakBlock: async (selected, point, options) => nearSite(point) && !protectedBlocks.has(`${point.x},${point.y},${point.z}`)
      ? api.breakBlock(selected, point, options) : { ok: false, executionError: "目标不在补木范围内或属于蓝图" },
  };
  const count = (itemId) => (inventory.items || []).reduce((sum, item) => sum + (item.itemId === itemId && !(item.slot >= 36) ? item.count : 0), 0);
  const plans = TREE_LOGS.map((log) => {
    const planks = log.replace(/_(?:log|stem)$/u, "_planks");
    const plankShortage = missing[planks] ?? 0;
    const logsNeeded = (needed[log] ?? 0) + Math.ceil(plankShortage / PLANKS_PER_LOG);
    return { log, planks, plankShortage, harvest: Math.max(0, logsNeeded - count(log)) };
  }).filter(({ harvest, plankShortage }) => harvest || plankShortage);
  if (plans.reduce((sum, { harvest }) => sum + harvest, logsAlreadyGathered) > MAX_SUPPLY_LOGS) {
    throw new Error(`本次建造补木上限为 ${MAX_SUPPLY_LOGS} 根，请先准备部分材料`);
  }

  const replenished = { logs: {}, planks: {} };
  for (const { log, planks, harvest, plankShortage } of plans) {
    await verifyPosition();
    if (harvest) {
      await progress("gathering_wood", { itemId: log, quantity: harvest });
      const result = await chopTrees(window, {
        itemId: log, quantity: harvest, maxBlocks: harvest * 2,
        maxMinutes: Math.min(10, Math.max(1 / 60, (deadline - Date.now()) / 60_000)), returnWhenFull: true,
      }, { api: treeApi, signal, beforeAction: guard });
      if (!result.ok) throw new Error(result.executionError || "补木未达到目标数量");
      replenished.logs[log] = result.collected;
      inventory = await api.getInventory(window);
    }
    for (let remaining = plankShortage; remaining > 0;) {
      await verifyPosition();
      const quantity = Math.min(remaining, 64);
      const before = count(planks);
      if (count(log) - (needed[log] ?? 0) < Math.ceil(quantity / PLANKS_PER_LOG)) throw new Error(`保留蓝图所需原木后，${planks} 的合成材料不足`);
      const recipes = await api.getCraftingRecipes(window, { itemId: planks, quantity });
      const recipe = recipes.recipes?.find((entry) => entry.itemId === planks && entry.station === "inventory"
        && entry.outputPerCraft === PLANKS_PER_LOG && entry.craftable === true && Number.isInteger(entry.recipeId));
      if (!recipe) throw new Error(`没有找到可执行的背包木板配方 ${planks}`);
      await progress("crafting_planks", { itemId: planks, quantity });
      await guard();
      const result = await api.craftItem(window, { itemId: planks, quantity, dimension, recipeId: recipe.recipeId }, { signal });
      if (result.ok === false || result.craft?.state !== "completed" || result.craft.recoveryRequired) {
        throw new Error(result.executionError || "木板合成未完成，请检查合成格");
      }
      await guard();
      inventory = await api.getInventory(window);
      const produced = count(planks) - before;
      if (produced < quantity || count(log) < (needed[log] ?? 0)) throw new Error(`背包未核验到足够的建造木料 ${planks}`);
      replenished.planks[planks] = (replenished.planks[planks] ?? 0) + produced;
      remaining -= produced;
    }
  }
  return replenished;
}
