import { CommandRuntime } from "./command-runtime.mjs";
import { companionSession, normalizePlayerUuid } from "./companion-memory.mjs";
import { ToolExecutor } from "./tool-executor.mjs";
import { parseMinecraftChat } from "../skills/follow-skill.mjs";
import { treeInventoryFull } from "../skills/minecraft-tree-tools.mjs";
import { TREE_DEFAULTS, TREE_LOGS } from "../minecraft/minecraft-tree-schema.mjs";

export const COLLECTION_GOAL = "collection_goal";
const MAX_QUANTITY = 64;
const CLARIFICATION_TTL_MS = 120_000;
const LOG_NAMES = {
  橡木原木: "minecraft:oak_log", 云杉原木: "minecraft:spruce_log", 白桦原木: "minecraft:birch_log",
  丛林原木: "minecraft:jungle_log", 金合欢原木: "minecraft:acacia_log", 深色橡木原木: "minecraft:dark_oak_log",
  红树原木: "minecraft:mangrove_log", 樱花原木: "minecraft:cherry_log", 苍白橡木原木: "minecraft:pale_oak_log",
  绯红菌柄: "minecraft:crimson_stem", 诡异菌柄: "minecraft:warped_stem",
};
const names = Object.entries(LOG_NAMES);
const logAliases = new Map(names.flatMap(([name, itemId]) => {
  const base = name.replace(/原木$/u, "");
  return [[name, itemId], [base, itemId], [base + "木头", itemId], [base.replace(/木$/u, "") + "木头", itemId]];
}));
const digits = "零一二三四五六七八九";
const RECOVERABLE = new Set(["timeout", "target_not_found", "interrupted"]);

function quantityOf(text) {
  if (/^\d+$/u.test(text)) return Number(text);
  const normalized = text.replaceAll("两", "二");
  if (normalized.length === 1 && normalized !== "十") return digits.indexOf(normalized);
  const [tens, units = "零"] = normalized.split("十");
  return (tens ? digits.indexOf(tens) : 1) * 10 + digits.indexOf(units || "零");
}

export function collectionRequest(chatText, triggerName) {
  const escaped = triggerName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const text = parseMinecraftChat(chatText).text
    .replace(new RegExp(`^@${escaped}(?![\\p{L}\\p{N}_])[\\s,，:：]*`, "iu"), "")
    .trim().replace(/[。！!]$/u, "").trim();
  if (/^(?:(?:请|帮我|请帮我|开始|去)\s*)*砍\s*树(?:吧)?$/u.test(text)) {
    return { itemId: null, quantity: TREE_DEFAULTS.quantity };
  }
  if (logAliases.has(text)) return { species: logAliases.get(text) };
  const command = text.match(/^(?:(?:请|帮我|请帮我|开始|去)\s*)*(?:采集|采|收集|砍|搜集)\s*(\d+|[一二两三四五六七八九]?十[一二三四五六七八九]?|[一二两三四五六七八九])\s*(?:个|块|根)?\s*([\p{Script=Han}]+)$/u);
  if (!command) return null;
  const [, amount, name] = command;
  const itemId = logAliases.get(name);
  const generic = name === "原木" || name === "木头";
  if (!generic && !itemId) return null;
  const quantity = quantityOf(amount);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY) return { reply: `每个采集目标可指定 1 到 ${MAX_QUANTITY} 个物品。` };
  if (generic) return { clarifyQuantity: quantity, reply: `要采哪种原木？请带上同一触发名回复树种，比如「金合欢」。数量按 ${quantity} 块算。` };
  return { itemId, quantity };
}

function itemName(itemId) {
  return names.find(([, value]) => value === itemId)?.[0] || itemId || "原木或菌柄";
}

export function scopedWorld(state) {
  if (state?.connected !== true || typeof state.world !== "string" || !state.world) return null;
  const localWorld = normalizePlayerUuid(state.localWorldId);
  const account = normalizePlayerUuid(state.accountId);
  const session = localWorld && account ? JSON.stringify(["local", account, localWorld]) : companionSession(state);
  return session ? { session, world: state.world } : null;
}

export function matchesCollectionAccount(state, boundAccount) {
  if (normalizePlayerUuid(state?.localWorldId)) {
    const localAccount = normalizePlayerUuid(state.accountId);
    return Boolean(localAccount && (!boundAccount || boundAccount === localAccount));
  }
  return Boolean(boundAccount && boundAccount === normalizePlayerUuid(state?.playerUuid));
}

function requireCollectionIdentity(state, boundAccount) {
  const identity = scopedWorld(state);
  if (!identity) {
    if (state?.connected !== true) throw new Error("请先进入单人存档或多人服务器");
    throw new Error("无法识别当前存档或服务器，请确认 Minecraft 已加载新版 Mod");
  }
  if (!matchesCollectionAccount(state, boundAccount)) throw new Error("请在自动回复设置中保存当前操作窗口的账号绑定");
  return identity;
}

function countItem(inventory, itemId) {
  if (inventory?.ok === false || !Array.isArray(inventory?.items)) throw new Error("无法核验伴侣背包");
  return inventory.items.reduce((total, stack) => {
    if (itemId == null ? !TREE_LOGS.includes(stack.itemId) : stack.itemId !== itemId) return total;
    if (!Number.isSafeInteger(stack.count) || stack.count < 0) throw new Error("背包物品数量无效");
    return total + stack.count;
  }, 0);
}

export function collectionReply(task) {
  const { itemId, quantity } = task.target;
  const name = itemName(itemId);
  if (task.status === "pending" || task.status === "running") return `已接下采集目标：${quantity} 个${name}。有结果后我会汇报。`;
  if (task.status === "succeeded") return `采集完成，背包已核验增加 ${task.progress.collected} 个${name}。`;
  const progress = task.progress.inventoryVerified ? `已核验 ${task.progress.collected}/${quantity} 个${name}` : `${quantity} 个${name}的采集进度待核验`;
  if (task.status === "cancelled") return `已取消采集。${progress}。`;
  const reason = String(task.failure?.reason || "未达到目标数量").replace(/\s+/gu, " ").slice(0, 100);
  return `采集${task.status === "interrupted" ? "中断" : "未完成"}，${progress}。${reason}`;
}

export class CollectionGoals {
  constructor({ registry, taskState, eventQueue, stateReader }) {
    this.registry = registry;
    this.taskState = taskState;
    this.eventQueue = eventQueue;
    this.stateReader = stateReader;
    this.active = new Map();
    this.writes = new Map();
    this.exclusiveWrites = new Set();
    this.clarifications = new Map();
    eventQueue.subscribe((event) => {
      if (event.type === "minecraft.disconnected") {
        this.clarifications.delete(event.windowId);
        for (const job of this.active.values()) {
          if (job.key === event.windowId) job.controller.abort("连接已断开");
        }
      }
    });
  }

  async resolveRequest(window, request, chat, accountId) {
    const key = String(window.id);
    const peer = chat.speaker?.replace(/^\[[^\]]+ head\]/u, "").trim().toLowerCase();
    if (!peer || chat.outgoing) return request.clarifyQuantity
      ? { reply: "请在同一条消息里写明数量和树种，例如「砍 64 块金合欢木头」。" }
      : request.species ? null : request;
    const thread = JSON.stringify([peer, chat.recipient?.toLowerCase() ?? null]);
    let pending = this.clarifications.get(key);
    if (request.clarifyQuantity) {
      const state = await this.stateReader(window);
      const identity = requireCollectionIdentity(state, accountId);
      if (!pending) this.clarifications.set(key, pending = new Map());
      const now = Date.now();
      for (const [other, entry] of pending) if (entry.expires <= now) pending.delete(other);
      pending.delete(thread);
      if (pending.size >= 64) pending.delete(pending.keys().next().value);
      pending.set(thread, { identity, quantity: request.clarifyQuantity, expires: now + CLARIFICATION_TTL_MS });
      return request;
    }
    const entry = pending?.get(thread);
    if (request.species) {
      if (!entry || entry.expires <= Date.now()) {
        pending?.delete(thread);
        return null;
      }
      const identity = scopedWorld(await this.stateReader(window));
      pending.delete(thread);
      if (identity?.session !== entry.identity.session || identity?.world !== entry.identity.world) return null;
      return { itemId: request.species, quantity: entry.quantity, identity };
    }
    if (!request.reply) pending?.delete(thread);
    return request;
  }

  async recover() {
    for (const task of this.taskState.list({ kind: COLLECTION_GOAL })) {
      if (!["pending", "running"].includes(task.status) || this.active.has(task.id)) continue;
      await this.complete(task, "interrupted", { ...task.progress, inventoryVerified: false }, "服务已重启，请重新确认后续跑", "interrupted");
    }
  }

  async accept(window, goal, accountId) {
    if ((goal.itemId !== null && !TREE_LOGS.includes(goal.itemId)) || !Number.isInteger(goal.quantity) || goal.quantity < 1 || goal.quantity > MAX_QUANTITY) {
      throw new Error("采集目标的物品或数量无效");
    }
    const job = this.reserve(window);
    try {
      const state = await this.stateReader(window);
      const identity = requireCollectionIdentity(state, accountId);
      if (goal.identity && !this.matches(identity, { params: goal.identity })) throw new Error("伴侣会话已切换，请重新下达采集目标");
      this.assertIdle(state);
      const target = { itemId: goal.itemId, quantity: goal.quantity };
      const task = await this.taskState.create({ kind: COLLECTION_GOAL, windowId: window.id, goal: target, target, params: identity });
      this.launch(job, task);
      return task;
    } catch (error) {
      this.active.delete(job.key);
      throw error;
    }
  }

  assertIdle(state) {
    if (["mining", "follow", "move", "action", "craft", "blueprint", "combat"].some((kind) => state[kind]?.active === true)) {
      throw new Error("伴侣正在执行其他游戏任务，请先停止该任务");
    }
  }

  async runWrite(window, action, collectionJob, { exclusive = false } = {}) {
    const key = String(window.id);
    const active = this.active.get(key);
    if (active && active !== collectionJob) throw new Error("伴侣正在执行采集目标，请等待完成或先取消该目标");
    if (collectionJob) {
      if (active !== collectionJob || collectionJob.controller.signal.aborted) throw new Error("采集目标已中止");
      return action();
    }
    if (this.exclusiveWrites.has(key) || (exclusive && this.writes.has(key))) throw new Error("伴侣正在执行其他游戏操作");
    if (exclusive) this.exclusiveWrites.add(key);
    this.writes.set(key, (this.writes.get(key) || 0) + 1);
    try { return await action(); }
    finally {
      if (exclusive) this.exclusiveWrites.delete(key);
      const remaining = this.writes.get(key) - 1;
      if (remaining) this.writes.set(key, remaining);
      else this.writes.delete(key);
    }
  }

  reserve(window, taskId = null) {
    const key = String(window.id);
    if (this.active.has(key) || this.writes.has(key) || (taskId && [...this.active.values()].some((job) => job.taskId === taskId))) {
      throw new Error("伴侣正在执行其他任务");
    }
    const job = { window, key, taskId, controller: new AbortController(), executor: new ToolExecutor({ registry: this.registry, waitForCleanup: true }) };
    this.active.set(key, job);
    job.controller.signal.addEventListener("abort", () => job.executor.cancel(job.controller.signal.reason), { once: true });
    return job;
  }

  async resume(task, window) {
    const job = this.reserve(window, task.id);
    try {
      const state = await this.stateReader(window);
      if (!this.matches(scopedWorld(state), task)) throw new Error("伴侣账号、服务器或维度已变更，无法续跑原目标");
      this.assertIdle(state);
      if (!this.taskState.resumable().some((entry) => entry.id === task.id)) throw new Error("任务当前不可续跑");
      if (task.windowId !== window.id) task = await this.taskState.update(task.id, { windowId: window.id });
      return await this.taskState.resume(task.id, (current) => {
        this.launch(job, current);
        return { ok: true, accepted: true, taskId: current.id };
      });
    } catch (error) {
      this.active.delete(job.key);
      throw error;
    }
  }

  async cancel(task) {
    if (!["pending", "running", "interrupted", "paused"].includes(task.status)) throw new Error("目标已结束");
    const job = [...this.active.values()].find((entry) => entry.taskId === task.id);
    if (job) {
      if (!job.done) throw new Error("正在准备续跑，请稍后取消");
      job.cancelled = true;
      job.controller.abort("用户取消采集目标");
      await job.done;
      return this.taskState.get(task.id);
    }
    return this.complete(task, "cancelled", { ...task.progress, inventoryVerified: false }, "用户取消采集目标", "cancelled");
  }

  matches(identity, task) {
    return Boolean(identity && identity.session === task.params.session && identity.world === task.params.world);
  }

  matchesState(state, task) {
    return this.matches(scopedWorld(state), task);
  }

  hasReport(state) {
    const identity = scopedWorld(state);
    return identity && this.taskState.list({ kind: COLLECTION_GOAL }).some((task) => this.canReport(task, identity));
  }

  canReport(task, identity) {
    return task?.kind === COLLECTION_GOAL && ["succeeded", "failed", "cancelled", "interrupted"].includes(task.status)
      && task.finishedAt && !task.progress.reportedAt && this.matches(identity, task);
  }

  async report(window, state, send, taskId = null) {
    const identity = scopedWorld(state);
    const tasks = taskId ? [this.taskState.get(taskId)] : this.taskState.list({ kind: COLLECTION_GOAL });
    for (const task of tasks) {
      if (!this.canReport(task, identity)) continue;
      const live = scopedWorld(await this.stateReader(window));
      const currentTask = this.taskState.get(task.id);
      if (!this.canReport(currentTask, live) || currentTask.finishedAt !== task.finishedAt) continue;
      await send(collectionReply(task));
      const current = this.taskState.get(task.id);
      if (current?.status === task.status && current.finishedAt === task.finishedAt) {
        await this.taskState.update(task.id, { progress: { ...current.progress, reportedAt: new Date().toISOString() } });
      }
    }
  }

  launch(job, task) {
    job.taskId = task.id;
    job.done = new Promise((resolve) => setImmediate(resolve)).then(() => this.execute(job, task)).catch((error) => {
      this.eventQueue.publish("agent.goal_error", { taskId: task.id, error: error.message }, { source: "collection-goal", windowId: job.window.id });
    }).finally(() => this.active.delete(job.key));
  }

  async complete(task, status, progress, reason = "", category = "") {
    return this.taskState.update(task.id, {
      status, progress: { ...progress, reportedAt: null }, finishedAt: new Date().toISOString(),
      failure: reason ? { failed: status !== "cancelled", retryable: RECOVERABLE.has(category), score: 0, reason, category } : null,
    });
  }

  async execute(job, task) {
    const { itemId, quantity } = task.target;
    const { window, controller, executor } = job;
    const progress = { ...task.progress, stage: "baseline", inventoryVerified: false };
    const runtime = new CommandRuntime({ registry: this.registry, executor });
    const guard = async () => {
      if (controller.signal.aborted) throw new Error(String(controller.signal.reason));
      let identity;
      try { identity = scopedWorld(await this.stateReader(window)); }
      catch { controller.abort("无法读取伴侣状态，连接可能已断开"); }
      if (controller.signal.aborted) throw new Error(String(controller.signal.reason));
      if (!this.matches(identity, task)) {
        controller.abort("伴侣账号、服务器或维度已变更");
        throw new Error(String(controller.signal.reason));
      }
      if (controller.signal.aborted) throw new Error(String(controller.signal.reason));
    };
    const run = async (op, args = {}) => {
      await guard();
      const [step] = await runtime.run([{ op, args }], { window, collectionJob: job, beforeCollectionAction: guard });
      if (controller.signal.aborted) throw new Error(String(controller.signal.reason));
      return step.result;
    };
    const observe = async () => {
      const inventory = await run("inventory");
      await guard();
      return { inventory, count: countItem(inventory, itemId) };
    };
    let finalTask;
    try {
      if (task.status === "pending") await this.taskState.markStarted(task.id);
      const before = await observe();
      progress.baseline ??= before.count;
      progress.collected = Math.max(0, before.count - progress.baseline);
      progress.inventoryVerified = true;
      if (progress.collected >= quantity) {
        finalTask = await this.complete(task, "succeeded", { ...progress, stage: "verified" });
      } else if (treeInventoryFull(before.inventory, itemId)) {
        finalTask = await this.complete(task, "failed", progress, "背包已满", "inventory_full");
      } else {
        const remaining = quantity - progress.collected;
        progress.stage = "collecting";
        await this.taskState.update(task.id, { progress });
        const args = { quantity: remaining, maxBlocks: remaining * 2, maxMinutes: TREE_DEFAULTS.maxMinutes, returnWhenFull: true };
        if (itemId != null) args.itemId = itemId;
        const result = await run("chop_tree", args);
        progress.inventoryVerified = false;
        progress.stage = "verifying";
        await this.taskState.update(task.id, { progress });
        const after = await observe();
        progress.collected = Math.max(0, after.count - progress.baseline);
        progress.inventoryVerified = true;
        finalTask = progress.collected >= quantity
          ? await this.complete(task, "succeeded", { ...progress, stage: "verified" })
          : await this.complete(task, "failed", progress, result.executionError || "背包中的目标原木增量不足", result.timedOut ? "timeout" : result.failure?.category || "inventory_mismatch");
      }
    } catch (error) {
      finalTask = await this.complete(task, job.cancelled ? "cancelled" : controller.signal.aborted ? "interrupted" : "failed",
        { ...progress, inventoryVerified: false }, error.message, job.cancelled ? "cancelled" : controller.signal.aborted ? "interrupted" : "execution_error");
    }
    this.eventQueue.publish("agent.goal_finished", { taskId: task.id, status: finalTask.status }, { source: "collection-goal", windowId: window.id });
  }
}
