const REACH = 4.5;
const MAX_PILLAR_HEIGHT = 4;
const PLACEMENT_TICKS_PER_BLOCK = 2;
const OFFSETS = [-3, -2, -1, 0, 1, 2, 3];
const key = ({ x, y, z }) => `${x},${y},${z}`;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

export function oreQuoteStands(blocks, origin) {
  const clusters = oreClusters(blocks).sort((a, b) =>
    Math.min(...a.map((block) => distance(block, origin))) - Math.min(...b.map((block) => distance(block, origin))));
  const queues = clusters.slice(0, 8).map((cluster) => {
    const points = new Map();
    for (const ore of cluster.slice(0, 8)) {
      const floors = new Set([origin.y, origin.y - 1, origin.y + 1, ore.y - 2, ore.y - 1, ore.y, ore.y + 1]);
      for (const dx of OFFSETS) for (const dz of OFFSETS) for (const y of floors) {
        const point = { x: ore.x + dx, y, z: ore.z + dz };
        if (point.y <= -64 || point.y >= 320 || Math.abs(point.x - origin.x) > 12 || Math.abs(point.z - origin.z) > 12) continue;
        points.set(key(point), point);
      }
    }
    const coverage = (point) => cluster.filter((ore) => {
      const delta = ore.y - point.y - 1.12;
      return Math.hypot(ore.x - point.x, delta - Math.min(MAX_PILLAR_HEIGHT, Math.max(0, delta)), ore.z - point.z) <= REACH;
    }).length;
    return [...points.values()].map((point) => ({ point, count: coverage(point) }))
      .filter(({ count }) => count > 0)
      .sort((a, b) => distance(a.point, origin) - distance(b.point, origin) + (b.count - a.count) * 2)
      .map(({ point }) => point);
  });
  const stands = new Map();
  for (let index = 0; stands.size < 24 && queues.some((queue) => index < queue.length); index++) {
    for (const queue of queues) {
      if (queue[index]) stands.set(key(queue[index]), queue[index]);
      if (stands.size === 24) break;
    }
  }
  return [...stands.values()];
}

export function rankOreQuotes(quotes, candidates, remaining, { allowOpening = true } = {}) {
  const targets = new Map(candidates.map((block) => [key(block), block]));
  const plans = [];
  for (const quote of quotes ?? []) {
    if (!quote.stand || !Number.isFinite(quote.travelTicks) || quote.travelTicks < 0) continue;
    const direct = new Map();
    const openings = new Map();
    for (const ore of quote.ores ?? []) {
      const coord = key(ore);
      const target = targets.get(coord);
      if (!target || target.blockId !== ore.blockId || !Number.isFinite(ore.miningTicks) || ore.miningTicks <= 0
          || !Number.isFinite(ore.pickupTicks) || ore.pickupTicks < 0) continue;
      const entry = { target, ticks: ore.miningTicks + ore.pickupTicks };
      if (ore.pillar) {
        const { height, material, recoveryTicks } = ore.pillar;
        if (remaining < 1 || ore.opening || !Number.isInteger(height) || height < 1 || height > MAX_PILLAR_HEIGHT
            || typeof material !== "string" || !Number.isFinite(recoveryTicks) || recoveryTicks < 0) continue;
        const placementTicks = height * PLACEMENT_TICKS_PER_BLOCK;
        const ticks = quote.travelTicks + placementTicks + recoveryTicks + entry.ticks;
        plans.push({ stand: quote.stand, standingY: quote.standingY, here: quote.here, travelTicks: quote.travelTicks,
          pillar: { height, material, placementTicks, recoveryTicks }, target, gain: 1, totalTicks: ticks, score: ticks });
      } else if (!ore.opening) {
        direct.set(coord, entry);
      } else if (allowOpening && Number.isFinite(ore.opening.ticks) && ore.opening.ticks > 0) {
        const openingKey = key(ore.opening);
        if (!openings.has(openingKey)) openings.set(openingKey, { opening: ore.opening, ores: new Map() });
        openings.get(openingKey).ores.set(coord, entry);
      }
    }
    const add = (entries, opening = null) => {
      const ordered = [...entries.values()].sort((a, b) => a.ticks - b.ticks);
      let ticks = quote.travelTicks + (opening?.ticks ?? 0);
      let needsOpening = false;
      for (let index = 0; index < Math.min(remaining, ordered.length); index++) {
        const entry = ordered[index];
        ticks += entry.ticks;
        needsOpening ||= !direct.has(key(entry.target));
        if (opening && !needsOpening) continue;
        const gain = index + 1;
        plans.push({ stand: quote.stand, standingY: quote.standingY, here: quote.here, travelTicks: quote.travelTicks,
          opening, target: ordered[0].target, gain, totalTicks: ticks, score: ticks / gain });
      }
    };
    add(direct);
    for (const { ores, opening } of openings.values()) add(new Map([...direct, ...ores]), opening);
  }
  return plans.sort((a, b) => a.score - b.score || Number(Boolean(a.opening)) - Number(Boolean(b.opening))
    || Number(Boolean(a.pillar)) - Number(Boolean(b.pillar)) || b.gain - a.gain || a.travelTicks - b.travelTicks);
}

export function oreClusters(blocks) {
  const remaining = new Map(blocks.map((block) => [key(block), block]));
  const clusters = [];
  while (remaining.size) {
    const [first, block] = remaining.entries().next().value;
    const cluster = [block];
    remaining.delete(first);
    for (const { x, y, z } of cluster) {
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
        const neighbor = key({ x: x + dx, y: y + dy, z: z + dz });
        if (remaining.has(neighbor)) {
          cluster.push(remaining.get(neighbor));
          remaining.delete(neighbor);
        }
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

export async function oreStandPoints(window, cluster, origin, dimension, inspect) {
  const points = new Map();
  const ore = new Set(cluster.map(key));
  for (const block of cluster.slice(0, 8)) {
    for (const dx of OFFSETS) for (const dz of OFFSETS) for (const dy of [-2, -1, 0, 1]) {
      const point = { x: block.x + dx, y: block.y + dy, z: block.z + dz };
      if (point.y <= -64 || point.y >= 320 || distance(origin, point) > 31) continue;
      if ([-1, 0, 1].some((offset) => ore.has(key({ ...point, y: point.y + offset })))) continue;
      points.set(key(point), point);
    }
  }
  const ranked = [...points.values()].map((point) => {
    const covers = cluster.filter((block) => Math.hypot(block.x - point.x, block.y - point.y - 1.12, block.z - point.z) <= REACH);
    return { point, covers, score: distance(origin, point) - Math.min(8, covers.length) * 2 };
  }).filter(({ covers }) => covers.length).sort((a, b) => a.score - b.score);
  const candidates = ranked.slice(0, 80);
  const positions = new Map();
  for (const { point } of candidates) {
    for (const offset of [-1, 0, 1]) {
      const pos = { ...point, y: point.y + offset };
      positions.set(key(pos), pos);
    }
  }
  if (!positions.size) return [];
  const result = await inspect(window, { dimension, positions: [...positions.values()] });
  if (result.dimension !== dimension) throw new Error("寻矿期间维度已切换");
  const world = new Map((result.blocks ?? []).filter((block) => block.loaded === true && block.position).map((block) => [key(block.position), block]));
  return candidates.filter(({ point }) => {
    const feet = world.get(key(point));
    const head = world.get(key({ ...point, y: point.y + 1 }));
    const support = world.get(key({ ...point, y: point.y - 1 }));
    return feet?.air === true && head?.air === true && support?.collision === true
      && !/(?:magma_block|campfire|cactus|pointed_dripstone|powder_snow|lava)$/u.test(support.blockId ?? "");
  }).slice(0, 6);
}
