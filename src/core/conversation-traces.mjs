import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const STATUSES = new Set(["running", "success", "warning", "error", "skipped", "interrupted"]);
const TOKEN_USAGE_FILE = "token-usage.json";
export const MAX_CONVERSATION_TRACES = 50;
const SECRET_KEY = /^(?:authorization|proxy.authorization|x.api.key|api.?key|voiceApiKey|token|access.?token|refresh.?token|password|secret|cookie|set.cookie)$/iu;
const PRIVATE_KEY = /^(?:reasoning(?:_content|Content)?|thinking|analysis|redacted_thinking|encrypted_content|signature)$/iu;

export function sanitizeTrace(value, secrets = []) {
  const seen = new WeakSet();
  const redact = (text) => {
    let result = String(text);
    for (const secret of secrets.filter((item) => typeof item === "string" && item.length).sort((a, b) => b.length - a.length)) result = result.replaceAll(secret, "[已脱敏]");
    return result
      .replace(/\bBearer\s+[^\s"'<>]+/giu, "Bearer [已脱敏]")
      .replace(/\bsk-[a-zA-Z0-9_-]{8,}/gu, "[已脱敏]")
      .replace(/([?&](?:api[_-]?key|key|token|access_token|secret)=)[^&\s"']+/giu, "$1[已脱敏]")
      .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/giu, "$1[已脱敏]@")
      .replace(/("(?:api[_-]?key|voiceApiKey|authorization|token|password|secret)"\s*:\s*")[^"\r\n]*(")/giu, "$1[已脱敏]$2")
      .replace(/<(?:think|thinking|analysis)>[\s\S]*?(?:<\/(?:think|thinking|analysis)>|$)/giu, "[模型内部推理不记录]");
  };
  const visit = (item, depth = 0) => {
    if (typeof item === "string") {
      if (depth < 30 && /^[\[{]/u.test(item.trim())) {
        try { return JSON.stringify(visit(JSON.parse(item), depth + 1)); } catch { /* ordinary text */ }
      }
      return redact(item);
    }
    if (typeof item === "bigint") return String(item);
    if (item === null || typeof item !== "object") return item ?? null;
    if (depth > 30) return "[嵌套深度超限]";
    if (seen.has(item)) return "[重复或循环引用]";
    seen.add(item);
    if (["reasoning", "thinking", "analysis", "redacted_thinking"].includes(item.type)) return { type: item.type, omitted: "模型内部推理不记录" };
    if (item instanceof Error) return { name: item.name, message: redact(item.message) };
    const result = Array.isArray(item) ? item.map((value) => visit(value, depth + 1)) : Object.fromEntries(Object.entries(item).map(([key, value]) => [redact(key), SECRET_KEY.test(key) ? "[已脱敏]" : PRIVATE_KEY.test(key) ? "[模型内部推理不记录]" : visit(value, depth + 1)]));
    seen.delete(item);
    return result;
  };
  return visit(value);
}

function bounded(value, maxBytes) {
  const serialized = JSON.stringify(value);
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) return value;
  // A visible marker preserves the fact that the diagnostic copy was bounded.
  return { truncated: true, originalBytes: Buffer.byteLength(serialized, "utf8"), preview: Buffer.from(serialized).subarray(0, Math.max(0, maxBytes - 512)).toString("utf8"), note: "追踪副本达到容量上限，实际执行数据未修改" };
}

function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** Backend-owned, bounded diagnostics. Observers cannot change execution. */
export class ConversationTraces {
  constructor({ directory = null, maxTraces = MAX_CONVERSATION_TRACES, maxEvents = 1000, maxEventBytes = 192 * 1024, maxTraceBytes = 4 * 1024 * 1024, now = Date.now } = {}) {
    if (!Number.isInteger(maxTraces) || maxTraces < 1 || maxTraces > MAX_CONVERSATION_TRACES) throw new Error(`追踪保留条数必须在 1～${MAX_CONVERSATION_TRACES} 之间`);
    if (!Number.isInteger(maxEvents) || maxEvents < 4 || maxEvents > 5000) throw new Error("追踪事件容量无效");
    if (!Number.isInteger(maxEventBytes) || maxEventBytes < 1024 || !Number.isInteger(maxTraceBytes) || maxTraceBytes < maxEventBytes * 2) throw new Error("追踪数据容量无效");
    this.directory = directory;
    this.maxTraces = maxTraces;
    this.maxEvents = maxEvents;
    this.maxEventBytes = maxEventBytes;
    this.maxTraceBytes = maxTraceBytes;
    this.now = now;
    this.traces = new Map();
    this.evictedRunning = new Set();
    this.secrets = new Map();
    this.listeners = new Set();
    this.dirty = new Set();
    this.removed = new Set();
    this.revision = 0;
    this.sequence = 0;
    this.writeChain = Promise.resolve();
    this.persistenceError = null;
    this.totalTokens = 0;
    this.tokenUsageDirty = false;
  }

  async load() {
    if (!this.directory) return;
    await mkdir(this.directory, { recursive: true });
    const files = (await readdir(this.directory, { withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.endsWith(".json") && ID.test(entry.name.slice(0, -5))).map((entry) => entry.name);
    const stored = [];
    for (const file of files) {
      try {
        const filePath = path.join(this.directory, file);
        if ((await stat(filePath)).size > this.maxTraceBytes + this.maxEventBytes) { this.removed.add(file.slice(0, -5)); continue; }
        const trace = sanitizeTrace(JSON.parse(await readFile(filePath, "utf8")));
        if (trace.id !== file.slice(0, -5) || !STATUSES.has(trace.status) || !Array.isArray(trace.events) || trace.events.length > this.maxEvents + 1 || !Number.isFinite(trace.startedAt)) { this.removed.add(file.slice(0, -5)); continue; }
        trace.bytes = Buffer.byteLength(JSON.stringify(trace));
        trace.revision = ++this.revision;
        stored.push(trace);
      } catch { this.removed.add(file.slice(0, -5)); /* Discard only files owned by this trace store. */ }
    }
    stored.sort((a, b) => a.startedAt - b.startedAt || (a.createdSequence || 0) - (b.createdSequence || 0));
    try {
      const { totalTokens } = JSON.parse(await readFile(path.join(this.directory, TOKEN_USAGE_FILE), "utf8"));
      if (totalTokens !== tokenCount(totalTokens)) throw new Error("累计 Token 用量无效");
      this.totalTokens = totalTokens;
    } catch (error) {
      if (error.code === "ENOENT") {
        this.totalTokens = stored.reduce((total, trace) => total + tokenCount(trace.usage?.total), 0);
        this.tokenUsageDirty = true;
      } else this.totalTokens = null;
    }
    this.sequence = Math.max(0, ...stored.map((trace) => Number(trace.createdSequence) || 0));
    this.traces.clear();
    this.evictedRunning.clear();
    this.secrets.clear();
    for (const trace of stored.slice(-this.maxTraces)) {
      this.traces.set(trace.id, trace);
      if (trace.status === "running") this.finish(trace.id, "interrupted", { error: "服务重启，原对话未确认完成" });
    }
    for (const trace of stored.slice(0, -this.maxTraces)) this.removed.add(trace.id);
    await this.flush();
  }

  start(metadata, { secrets = [] } = {}) {
    const id = randomUUID();
    const safe = bounded(sanitizeTrace(metadata, secrets), 24 * 1024);
    const trace = { ...safe, id, createdSequence: ++this.sequence, status: "running", startedAt: this.now(), finishedAt: null, events: [], bytes: 0, droppedEvents: 0, rounds: 0, toolCalls: 0, usage: { input: 0, output: 0, total: 0 }, revision: 0 };
    this.traces.set(id, trace);
    this.secrets.set(id, secrets.filter(Boolean));
    while (this.traces.size > this.maxTraces) {
      // Retention follows trigger order, including older still-running traces.
      // Removing diagnostics never cancels the underlying conversation or task.
      const oldestId = this.traces.keys().next().value;
      if (this.traces.get(oldestId).status === "running") this.evictedRunning.add(oldestId);
      this.traces.delete(oldestId);
      this.secrets.delete(oldestId);
      this.dirty.delete(oldestId);
      this.removed.add(oldestId);
    }
    this.record(id, "trigger.received", "收到对话触发", safe);
    return id;
  }

  protect(id, secrets) {
    if (this.secrets.has(id)) this.secrets.set(id, [...this.secrets.get(id), ...secrets.filter(Boolean)]);
  }

  setWindow(id, windowId) {
    const trace = this.traces.get(id);
    if (trace?.status === "running") { trace.windowId = windowId; this.changed(id); }
  }

  record(id, type, title, data = {}, { level = "info", round = null } = {}) {
    const trace = this.traces.get(id);
    if (trace ? trace.status !== "running" : !this.evictedRunning.has(id)) return;
    if (type === "model.response" && data.usage) {
      const input = tokenCount(data.usage.input_tokens ?? data.usage.prompt_tokens);
      const output = tokenCount(data.usage.output_tokens ?? data.usage.completion_tokens);
      const total = tokenCount(data.usage.total_tokens) || tokenCount(input + output);
      if (trace) {
        trace.usage.input += input;
        trace.usage.output += output;
        trace.usage.total += total;
      }
      if (this.totalTokens !== null && total > 0 && Number.isSafeInteger(this.totalTokens + total)) {
        this.totalTokens += total;
        this.tokenUsageDirty = true;
        if (!trace) this.changed(id);
      }
    }
    if (!trace) return;
    if (type === "model.request" && Number.isInteger(round)) trace.rounds = Math.max(trace.rounds, round);
    if (type === "agent.tool_started" || type === "agent.command_started" || type === "skill.started") trace.toolCalls++;
    if (trace.events.length >= this.maxEvents - 1 || trace.bytes >= this.maxTraceBytes - this.maxEventBytes) {
      trace.droppedEvents++;
    } else {
      const at = this.now();
      const event = { sequence: trace.events.length + 1, type, title, level, at, elapsedMs: Math.max(0, at - trace.startedAt), round, data: bounded(sanitizeTrace(data, this.secrets.get(id)), this.maxEventBytes) };
      trace.events.push(event);
      trace.bytes += Buffer.byteLength(JSON.stringify(event));
      trace.stage = title;
    }
    this.changed(id);
  }

  finish(id, status, data = {}) {
    this.evictedRunning.delete(id);
    const trace = this.traces.get(id);
    if (!trace || trace.status !== "running") return;
    if (!STATUSES.has(status) || status === "running") throw new Error("对话终态无效");
    const safe = bounded(sanitizeTrace(data, this.secrets.get(id)), 24 * 1024);
    const at = this.now();
    trace.events.push({ sequence: trace.events.length + 1, type: "trace.finished", title: "对话处理结束", level: status === "error" ? "error" : "info", at, elapsedMs: Math.max(0, at - trace.startedAt), round: null, data: { status, ...safe, droppedEvents: trace.droppedEvents } });
    Object.assign(trace, safe, { status, finishedAt: at, stage: "对话处理结束" });
    this.secrets.delete(id);
    this.changed(id);
  }

  changed(id) {
    this.revision++;
    const trace = this.traces.get(id);
    if (trace) {
      trace.revision = this.revision;
      this.dirty.add(id);
    }
    if (!this.timer && this.directory) {
      this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 250);
      this.timer.unref?.();
    }
    for (const listener of this.listeners) { try { listener({ traceId: id, revision: this.revision }); } catch { /* diagnostics only */ } }
  }

  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  list({ limit = this.maxTraces, status, windowId } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > this.maxTraces) throw new Error(`limit 必须在 1～${this.maxTraces} 之间`);
    if (status && !STATUSES.has(status)) throw new Error("对话状态筛选无效");
    if (windowId !== undefined && (typeof windowId !== "string" || windowId.length > 200)) throw new Error("窗口筛选无效");
    return [...this.traces.values()].reverse().filter((trace) => (!status || trace.status === status) && (windowId === undefined || trace.windowId === windowId)).slice(0, limit).map(({ events, bytes, ...trace }) => ({ ...trace, eventCount: events.length }));
  }

  get(id) {
    if (typeof id !== "string" || !ID.test(id)) throw new Error("对话追踪 ID 无效");
    const trace = this.traces.get(id);
    return trace ? structuredClone(trace) : null;
  }

  async flush() {
    if (!this.directory) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const writes = [...this.dirty].map((id) => this.traces.get(id)).filter(Boolean).map((trace) => [trace.id, JSON.stringify(trace)]);
    const removed = [...this.removed];
    const totalTokens = this.tokenUsageDirty ? this.totalTokens : null;
    this.tokenUsageDirty = false;
    this.dirty.clear(); this.removed.clear();
    const operation = this.writeChain.then(async () => {
      await mkdir(this.directory, { recursive: true });
      if (totalTokens !== null) {
        const temporary = path.join(this.directory, TOKEN_USAGE_FILE + ".tmp");
        await writeFile(temporary, JSON.stringify({ totalTokens }), "utf8");
        await rename(temporary, path.join(this.directory, TOKEN_USAGE_FILE));
      }
      for (const [id, content] of writes) {
        const temporary = path.join(this.directory, `${id}.tmp`);
        await writeFile(temporary, content, "utf8");
        await rename(temporary, path.join(this.directory, `${id}.json`));
      }
      for (const id of removed) await unlink(path.join(this.directory, `${id}.json`)).catch((error) => { if (error.code !== "ENOENT") throw error; });
      this.persistenceError = null;
    }).catch((error) => {
      this.persistenceError = "追踪写入失败，请检查追踪目录权限和磁盘空间";
      if (totalTokens !== null) this.tokenUsageDirty = true;
      for (const [id] of writes) if (this.traces.has(id)) this.dirty.add(id);
      for (const id of removed) this.removed.add(id);
    });
    this.writeChain = operation;
    await operation;
  }
}
