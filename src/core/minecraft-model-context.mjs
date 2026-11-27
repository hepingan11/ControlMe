const MAX_SCAN_CANDIDATES = 12;
const MAX_TASK_SUMMARIES = 6;
const MAX_RESULT_CHARS = 16000;

function pick(value, fields) {
  return Object.fromEntries(fields.filter((field) => value?.[field] !== undefined).map((field) => [field, value[field]]));
}

function taskSummary(task) {
  return {
    ...pick(task, ["id", "kind", "status", "updatedAt"]),
    target: pick(task.target, ["name", "itemId", "quantity", "blueprintName", "blocks"]),
    progress: pick(task.progress, ["state", "stage", "collected", "broken", "blocksBroken", "placed", "produced", "requestedQuantity", "inventoryVerified", "recoveryRequired", "strikes", "shots", "blocksRaised", "defeatedCount", "weapon", "message"]),
    failure: task.failure ? { ...pick(task.failure, ["category", "retryable"]), reason: String(task.failure.reason ?? "").slice(0, 240) } : null,
  };
}

export function summarizeTasks(tasks, windowId) {
  if (windowId == null) return [];
  return tasks.filter((task) => task?.windowId === String(windowId))
    .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))
    .slice(0, MAX_TASK_SUMMARIES).map(taskSummary);
}

function scanPriority(block) {
  if (!block.visible) return 2;
  return block.inReach ? 0 : 1;
}

function summarizeScan(result) {
  const ranked = result.blocks.slice().sort((left, right) => scanPriority(left) - scanPriority(right)
    || (left.distance ?? Infinity) - (right.distance ?? Infinity));
  const bestByType = new Map();
  for (const block of ranked) if (!bestByType.has(block.blockId)) bestByType.set(block.blockId, block);
  const candidates = [...new Set([...bestByType.values(), ...ranked])].slice(0, MAX_SCAN_CANDIDATES);
  return {
    ...pick(result, ["ok", "dimension", "center", "radius", "verticalRadius", "matchedCount", "maxResults"]),
    totalReturned: result.blocks.length,
    truncated: result.truncated === true || result.blocks.length > candidates.length,
    blocks: candidates.map((block) => pick(block, ["x", "y", "z", "dimension", "blockId", "distance", "loaded", "visible", "inReach"])),
  };
}

export function modelToolResult(name, result, windowId) {
  if (result?.executionError || result?.ok === false || result?.cancelled) return result;
  if (name === "minecraft_scan_blocks" && Array.isArray(result?.blocks)) return summarizeScan(result);
  if (name === "minecraft_combat_targets" && Array.isArray(result?.targets)) {
    const closestByType = new Map();
    for (const target of result.targets) if (!closestByType.has(target.type)) closestByType.set(target.type, target);
    const targets = [...new Set([...closestByType.values(), ...result.targets])].slice(0, 24);
    return { ...result, targets, truncated: targets.length < result.targets.length };
  }
  if (name === "minecraft_tasks") {
    if (Array.isArray(result?.tasks)) return { ok: true, tasks: summarizeTasks(result.tasks, windowId) };
    if (result?.id || result?.task) {
      const [task] = summarizeTasks([result.task ?? result], windowId);
      return task ? { ok: true, task, ...pick(result, ["result"]) } : { ok: false, executionError: "当前窗口没有该任务" };
    }
  }
  return result;
}

export function serializeToolResult(name, result, windowId) {
  try {
    const serialized = JSON.stringify(modelToolResult(name, result, windowId));
    if (typeof serialized === "string" && serialized.length <= MAX_RESULT_CHARS) return serialized;
    if (typeof serialized === "string") return JSON.stringify({
      ...pick(result, ["ok", "state", "changed", "cancelled", "submitted", "recoveryRequired"]),
      ...(typeof result?.executionError === "string" ? { executionError: result.executionError.slice(0, 500) } : {}),
      truncated: true,
      message: "工具结果超过模型上下文预算，请缩小查询范围或查询任务状态。",
    });
  } catch {}
  return JSON.stringify({ ok: false, executionError: "工具结果无法序列化" });
}
