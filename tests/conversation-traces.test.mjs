import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { ConversationTraces, MAX_CONVERSATION_TRACES, sanitizeTrace } from "../src/core/conversation-traces.mjs";
import { AutoReplyService, DEFAULT_CONFIG } from "../src/core/auto-reply.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";

async function temporary(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-conversations-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function serviceFor(t, options = {}) {
  const sent = [];
  const service = new AutoReplyService({ ...options, chatSender: options.chatSender || (async (_window, reply) => { sent.push(reply); return { ok: true }; }) });
  service.config = { ...DEFAULT_CONFIG, enabled: true, apiKey: "private-model-key", voiceApiKey: "private-voice-key" };
  service.selectTargetWindow = async () => ({ id: "test-window", title: "测试窗口", token: "private-mod-token" });
  const previousFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = previousFetch; await service.stop(); });
  return { service, sent, traces: service.traces };
}

test("追踪在后端脱敏密钥、认证信息、嵌套字段和内部推理", () => {
  const alias = { fact: "实时游戏状态" };
  const input = { apiKey: "unknown-secret", headers: { authorization: "Bearer private-bearer" }, value: "private-model-key / private-mod-token", url: "https://user:pass@example.com/v1?key=private-query&other=ok", reasoning_content: "private reasoning", content: [{ type: "thinking", thinking: "private text" }, { type: "text", text: "公开回复" }], json: '{"token":"embedded-token"}', xml: "<think>private internal steps</think>最终回答", one: alias, two: alias };
  const safe = sanitizeTrace(input, ["private-model-key", "private-mod-token"]);
  const serialized = JSON.stringify(safe);
  for (const secret of ["unknown-secret", "private-bearer", "private-model-key", "private-mod-token", "user:pass", "private-query", "private reasoning", "private text", "embedded-token", "private internal steps"]) assert.equal(serialized.includes(secret), false, secret);
  assert.equal(safe.one.fact, safe.two.fact);
  assert.equal(safe.content[1].text, "公开回复");
});

test("容量限制显式记录截断和遗漏，状态筛选与 ID 由后端校验", () => {
  const store = new ConversationTraces({ maxTraces: 2, maxEvents: 4, maxEventBytes: 1024, maxTraceBytes: 4096 });
  store.subscribe(() => { throw new Error("broken UI observer"); });
  const id = store.start({ userMessage: "test" });
  store.record(id, "large.data", "大数据", { text: "中文".repeat(5000) });
  for (let i = 0; i < 10; i++) store.record(id, "step", "步骤", { i });
  store.finish(id, "success", { reply: "完成" });
  const trace = store.get(id);
  assert.ok(trace.events.length <= 4);
  assert.ok(trace.droppedEvents > 0);
  assert.equal(trace.events[1].data.truncated, true);
  assert.equal(trace.events.at(-1).type, "trace.finished");
  assert.equal(trace.status, "success");
  store.start({ userMessage: "second" });
  store.start({ userMessage: "third" });
  assert.equal(store.list().length, 2);
  assert.equal(store.get(id), null);
  assert.throws(() => store.get("../config.json"), /ID/u);
  assert.throws(() => store.list({ limit: 0 }), /limit/u);
  assert.throws(() => store.list({ status: "anything" }), /状态/u);
});

test("追踪持久化、重启中断、损坏文件隔离与保留上限", async (t) => {
  const directory = await temporary(t);
  const store = new ConversationTraces({ directory, maxTraces: 2 });
  const finished = store.start({ userMessage: "已完成" }, { secrets: ["private-secret"] });
  store.record(finished, "model.request", "请求", { key: "private-secret" }, { round: 1 });
  store.finish(finished, "success", { reply: "成功" });
  const running = store.start({ userMessage: "未完成" });
  await store.flush();
  assert.equal((await readFile(path.join(directory, `${finished}.json`), "utf8")).includes("private-secret"), false);
  await writeFile(path.join(directory, `${randomUUID()}.json`), "broken", "utf8");
  const reloaded = new ConversationTraces({ directory, maxTraces: 2 });
  await reloaded.load();
  assert.equal(reloaded.get(finished).reply, "成功");
  assert.equal(reloaded.get(running).status, "interrupted");
  const third = reloaded.start({ userMessage: "新的对话" });
  reloaded.finish(third, "success");
  await reloaded.flush();
  assert.equal(reloaded.list({ limit: 2 }).length, 2);
  assert.equal((await readdir(directory)).includes(`${finished}.json`), false);
});

test("严格保留最新 50 条，较早的进行中记录不占用保留名额", () => {
  assert.equal(MAX_CONVERSATION_TRACES, 50);
  assert.throws(() => new ConversationTraces({ maxTraces: 51 }), /50/u);
  const store = new ConversationTraces();
  const oldest = store.start({ userMessage: "仍在运行的最早对话" });
  const latest = [];
  for (let i = 0; i < 50; i++) {
    const id = store.start({ userMessage: `新对话 ${i}` });
    store.finish(id, "success");
    latest.push(id);
  }
  assert.deepEqual(store.list().map((trace) => trace.id), latest.toReversed());
  assert.equal(store.get(oldest), null);
  store.record(oldest, "reply.sent", "旧对话的迟到结果", { reply: "完成" });
  store.finish(oldest, "success");
  assert.equal(store.get(oldest), null, "late completion must not resurrect an evicted trace");
  assert.equal(store.list().length, 50);
});

test("运行中淘汰会清理持久化文件，重启后只恢复最新 50 条", async (t) => {
  const directory = await temporary(t);
  const store = new ConversationTraces({ directory });
  const oldest = store.start({ userMessage: "最早的进行中对话" });
  await store.flush();
  const latest = [];
  for (let i = 0; i < 50; i++) {
    const id = store.start({ userMessage: `最新对话 ${i}` });
    store.finish(id, "success");
    latest.push(id);
  }
  await store.flush();
  assert.equal((await readdir(directory)).filter((file) => file.endsWith(".json") && file !== "token-usage.json").length, 50);
  await assert.rejects(() => readFile(path.join(directory, `${oldest}.json`)), { code: "ENOENT" });
  const reloaded = new ConversationTraces({ directory });
  await reloaded.load();
  assert.deepEqual(reloaded.list().map((trace) => trace.id), latest.toReversed());
  assert.equal(reloaded.get(oldest), null);
});

test("累计 Token 从历史记录初始化，清理追踪和重启后继续累计", async (t) => {
  const directory = await temporary(t);
  const legacy = new ConversationTraces({ now: () => 100 });
  for (const count of [7, 12]) {
    const id = legacy.start({ userMessage: "旧对话" });
    legacy.record(id, "model.response", "收到回复", { usage: { total_tokens: count } });
    legacy.finish(id, "success");
    await writeFile(path.join(directory, id + ".json"), JSON.stringify(legacy.get(id)), "utf8");
  }
  const store = new ConversationTraces({ directory, maxTraces: 1 });
  await store.load();
  assert.equal(store.totalTokens, 19);
  assert.equal(store.list().length, 1);

  const older = store.start({ userMessage: "进行中的对话" });
  store.record(older, "model.response", "第一轮回复", { usage: { input_tokens: 13, output_tokens: 2 } });
  const newer = store.start({ userMessage: "新对话" });
  assert.equal(store.get(older), null);
  store.record(older, "model.response", "旧对话继续执行", { usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 29 } });
  store.finish(older, "error");
  store.record(older, "model.response", "已结束的对话", { usage: { total_tokens: 99 } });
  store.record(newer, "model.response", "服务未报告用量", { usage: null });
  store.record(newer, "model.response", "无效用量", { usage: { total_tokens: "999", input_tokens: -2, output_tokens: 1.25 } });
  store.record(newer, "model.response", "新对话回复", { usage: { total_tokens: 50 } });
  assert.equal(store.totalTokens, 113);
  store.finish(newer, "success");
  await store.flush();

  const reloaded = new ConversationTraces({ directory, maxTraces: 1 });
  await reloaded.load();
  assert.equal(reloaded.totalTokens, 113);
  assert.deepEqual(reloaded.list().map(({ id }) => id), [newer]);
});

test("启动时清理旧版超额记录及损坏的追踪文件，保留无关文件", async (t) => {
  const directory = await temporary(t);
  const source = new ConversationTraces({ now: () => 1000 });
  const ids = [];
  for (let i = 0; i < 60; i++) {
    const id = source.start({ userMessage: `旧版记录 ${i}` });
    source.finish(id, "success");
    await writeFile(path.join(directory, `${id}.json`), JSON.stringify(source.get(id)), "utf8");
    ids.push(id);
  }
  const damaged = randomUUID();
  await writeFile(path.join(directory, `${damaged}.json`), "broken", "utf8");
  await writeFile(path.join(directory, "notes.json"), "unrelated file", "utf8");
  const store = new ConversationTraces({ directory });
  await store.load();
  assert.deepEqual(store.list().map((trace) => trace.id), ids.slice(-50).toReversed());
  const files = await readdir(directory);
  assert.equal(files.length, 52);
  assert.ok(files.includes("token-usage.json"));
  for (const id of [...ids.slice(0, 10), damaged]) assert.equal(files.includes(`${id}.json`), false);
  assert.equal(await readFile(path.join(directory, "notes.json"), "utf8"), "unrelated file");
});

test("磁盘错误不会让已完成的业务失败", async (t) => {
  const directory = await temporary(t);
  const blocked = path.join(directory, "file");
  await writeFile(blocked, "occupied", "utf8");
  const store = new ConversationTraces({ directory: blocked });
  const id = store.start({ userMessage: "test" });
  store.finish(id, "success", { reply: "业务成功" });
  await store.flush();
  assert.ok(store.persistenceError);
  assert.equal(store.get(id).status, "success");
});

test("真实对话串联上下文、每轮模型调用、后端参数失败、工具结果和发送确认", async (t) => {
  const registry = new ToolRegistry();
  let executed = 0;
  registry.register({ name: "minecraft_inventory", description: "背包", parameters: { type: "object", properties: {}, additionalProperties: false }, handler: async () => { executed++; return { ok: true, items: ["minecraft:stone"] }; } });
  const { service, sent, traces } = serviceFor(t, { toolRegistry: registry, knowledgeBase: { contextFor: () => "匹配的知识" }, experienceStore: { contextFor: () => "已审核经验", recordConversation: async () => ({ id: "experience-1", status: "pending" }) } });
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    const round = requests.length;
    return Response.json({ id: `model-${round}`, usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 }, choices: [{ finish_reason: round < 3 ? "tool_calls" : "stop", message: { role: "assistant", reasoning_content: "unexposed internal trace", content: round < 3 ? null : "背包里有石头。", ...(round < 3 ? { tool_calls: [{ id: `call-${round}`, type: "function", function: { name: "minecraft_inventory", arguments: round === 1 ? '{"invalid":true}' : "{}" } }] } : {}) } }] });
  };
  await service.processChatEvent({ time: "12:00:00", text: "<PlayerOne> @ControlMe 看看背包" });
  const [summary] = traces.list();
  const trace = traces.get(summary.id);
  assert.equal(trace.status, "success");
  assert.equal(trace.sender, "PlayerOne");
  assert.equal(trace.rounds, 3);
  assert.equal(trace.toolCalls, 2);
  assert.equal(trace.usage.total, 36);
  assert.equal(executed, 1);
  assert.deepEqual(sent, ["背包里有石头。"]);
  assert.equal(trace.events.filter((event) => event.type === "model.request").length, 3);
  assert.ok(trace.events.some((event) => event.type === "context.prepared" && event.data.knowledgeContext === "匹配的知识"));
  assert.ok(trace.events.some((event) => event.type === "agent.tool_result" && event.data.result.executionError));
  assert.ok(trace.events.some((event) => event.type === "reply.sent"));
  assert.ok(trace.events.some((event) => event.type === "experience.saved"));
  assert.match(JSON.stringify(requests[1]), /executionError/u);
  assert.match(JSON.stringify(requests[2]), /minecraft:stone/u);
  for (const secret of ["private-model-key", "private-voice-key", "private-mod-token", "unexposed internal trace"]) assert.equal(JSON.stringify(trace).includes(secret), false);
});

test("鉴权失败、窗口选择失败、冷却跳过、重复消息和语音警告分别收尾", async (t) => {
  const { service, traces, sent } = serviceFor(t);
  globalThis.fetch = async () => new Response("unauthorized", { status: 401 });
  await service.processChatEvent({ time: "1", text: "<Player> @ControlMe hello" });
  assert.equal(traces.list()[0].status, "error");
  assert.ok(traces.get(traces.list()[0].id).events.some((event) => event.type === "model.failed" && event.data.httpStatus === 401));
  assert.deepEqual(sent, []);
  service.selectTargetWindow = async () => { throw new Error("窗口已离线"); };
  await service.processChatEvent({ time: "2", text: "<Player> @ControlMe hello" });
  assert.equal(traces.list()[0].error, "窗口已离线");
  service.selectTargetWindow = async () => ({ id: "test-window" });
  service.config.voiceReplyEnabled = true;
  service.generateAndSendVoice = async () => { throw new Error("private-voice-key 语音不可用"); };
  globalThis.fetch = async () => Response.json({ choices: [{ message: { content: "你好" } }] });
  await service.processChatEvent({ time: "3", text: "<Player> @ControlMe hello" });
  assert.equal(traces.list()[0].status, "warning");
  assert.deepEqual(sent, ["你好"]);
  assert.equal(JSON.stringify(traces.list()).includes("private-voice-key"), false);
  await service.processChatEvent({ time: "4", text: "<Player> @ControlMe hello" });
  assert.match(traces.list()[0].reason, /冷却/u);
  await service.processChatEvent({ time: "3", text: "<Player> @ControlMe hello" });
  assert.match(traces.list()[0].reason, /重复/u);
  assert.equal(service.processing, false);
});

test("命令流记录变量、分支、逐次循环判断和解析后的参数", async (t) => {
  const registry = new ToolRegistry();
  let count = 0;
  registry.register({ name: "minecraft_observe", description: "观察", parameters: { type: "object", properties: {}, additionalProperties: false }, handler: async () => ({ ok: true, count: ++count }) });
  const { service, traces } = serviceFor(t, { toolRegistry: registry });
  service.config.executionMode = "commands";
  let round = 0;
  globalThis.fetch = async () => Response.json({ choices: [{ message: { content: JSON.stringify(++round === 1 ? { commands: [{ op: "set", name: "target", value: 2 }, { op: "observe" }, { op: "repeat_until", condition: { path: "last.result.count", gte: 2 }, maxIterations: 3, steps: [{ op: "observe" }] }, { op: "if", condition: { path: "last.result.ok", equals: true }, then: [{ op: "set", name: "finished", value: true }] }], reply: "" } : { commands: [], reply: "观察完成" }) } }] });
  await service.processChatEvent({ time: "1", text: "<Player> @ControlMe 观察一下" });
  const trace = traces.get(traces.list()[0].id);
  assert.equal(trace.status, "success");
  assert.equal(count, 2);
  assert.ok(trace.events.some((event) => event.type === "command.step" && event.data.command.op === "set"));
  assert.ok(trace.events.some((event) => event.type === "command.step" && event.data.result.branch === "then"));
  assert.deepEqual(trace.events.filter((event) => event.type === "command.condition").map((event) => event.data.conditionMet), [false, true]);
});

test("Anthropic 兼容重试单独记录，内部 thinking 不进入追踪", async (t) => {
  const { service, traces } = serviceFor(t);
  service.config.apiFormat = "anthropic";
  let attempts = 0;
  globalThis.fetch = async () => ++attempts === 1
    ? Response.json({ error: { message: "temperature is not supported" } }, { status: 400 })
    : Response.json({ id: "anthropic-public", content: [{ type: "thinking", thinking: "hidden-anthropic-thought", signature: "private-signature" }, { type: "text", text: "公开回答" }], usage: { input_tokens: 20, output_tokens: 5 }, stop_reason: "end_turn" });
  await service.processChatEvent({ time: "anthropic", text: "<Player> @ControlMe hello" });
  const trace = traces.get(traces.list()[0].id);
  assert.equal(trace.status, "success");
  assert.equal(trace.rounds, 1);
  assert.equal(trace.usage.total, 25);
  const requests = trace.events.filter((event) => event.type === "model.request");
  assert.deepEqual(requests.map((event) => event.data.attempt), [1, 2]);
  assert.equal(Object.hasOwn(requests[1].data.payload, "temperature"), false);
  assert.ok(trace.events.some((event) => event.type === "model.retry"));
  assert.equal(JSON.stringify(trace).includes("hidden-anthropic-thought"), false);
  assert.equal(JSON.stringify(trace).includes("private-signature"), false);
});

test("端到端：游戏日志触发 → 运行中的追踪与 SSE → 模型响应 → 游戏发送 → 本地保存", async (t) => {
  const directory = await temporary(t);
  let releaseModel;
  const modelGate = new Promise((resolve) => { releaseModel = resolve; });
  let sentMessage;
  const mock = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/chat/completions") {
      assert.equal(req.headers.authorization, "Bearer e2e-model-secret");
      await modelGate;
      res.end(JSON.stringify({ id: "response-e2e", usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 }, choices: [{ message: { content: "Hello from test model" }, finish_reason: "stop" }] }));
    } else {
      assert.equal(req.headers.authorization, "Bearer e2e-mod-secret");
      if (req.url === "/chat") sentMessage = JSON.parse(text).message;
      res.end(JSON.stringify({ ok: true, connected: true }));
    }
  });
  mock.listen(0, "127.0.0.1");
  await once(mock, "listening");
  t.after(async () => { releaseModel(); mock.closeAllConnections(); await new Promise((resolve) => mock.close(resolve)); });
  const mockPort = mock.address().port;
  const config = path.join(directory, "config.json");
  const log = path.join(directory, "game.log");
  await writeFile(config, JSON.stringify({ ...DEFAULT_CONFIG, enabled: true, baseUrl: `http://127.0.0.1:${mockPort}/v1`, apiKey: "e2e-model-secret", experienceLearningEnabled: false }), "utf8");
  await writeFile(log, "", "utf8");
  await writeFile(path.join(directory, "window.json"), JSON.stringify({ id: "e2e-window", host: "127.0.0.1", port: mockPort, token: "e2e-mod-secret" }), "utf8");
  const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["ControlMe-dashboard.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CONTROLME_DASHBOARD_PORT: String(port), CONTROLME_DASHBOARD_HOST: "127.0.0.1", CONTROLME_CONFIG_PATH: config, CONTROLME_REGISTRY_DIR: directory,
      CONTROLME_TASKS_PATH: path.join(directory, "tasks.json"), CONTROLME_KNOWLEDGE_PATH: path.join(directory, "knowledge.json"), CONTROLME_EXPERIENCE_PATH: path.join(directory, "experiences.json"),
      CONTROLME_TRACES_DIR: path.join(directory, "traces"), CONTROLME_LOG_PATH: log },
  });
  t.after(async () => { if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; } });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
  const api = async (route) => (await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(3000) })).json();
  const waitFor = async (read, check) => {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) { const value = await read(); if (check(value)) return value; await new Promise((resolve) => setTimeout(resolve, 30)); }
    assert.fail("production trace did not settle");
  };
  await waitFor(() => api("/api/status"), (data) => data.automation?.status?.lastEventAt);
  const stream = await fetch(`http://127.0.0.1:${port}/api/conversations/stream`, { signal: AbortSignal.timeout(10000) });
  const reader = stream.body.getReader();
  await reader.read(); // initial snapshot, before any trigger
  await appendFile(log, "[12:00:00] [Render thread/INFO]: [CHAT] <TracePlayer> @ControlMe hello\n", "utf8");
  const live = await waitFor(() => api("/api/conversations"), (data) => data.traces?.[0]?.rounds === 1);
  assert.equal(live.traces[0].status, "running");
  const id = live.traces[0].id;
  const running = await api(`/api/conversations/${id}`);
  assert.ok(running.trace.events.some((event) => event.type === "model.request"));
  assert.match(new TextDecoder().decode((await reader.read()).value), /traceId/u);
  releaseModel();
  const completed = await waitFor(() => api(`/api/conversations/${id}`), (data) => data.trace?.status === "success");
  assert.equal(completed.trace.reply, "Hello from test model");
  assert.equal(completed.trace.usage.total, 14);
  assert.equal((await api("/api/conversations?status=skipped&limit=1")).totalTokens, 14);
  assert.equal(sentMessage, "Hello from test model");
  assert.equal(JSON.stringify(completed).includes("e2e-model-secret"), false);
  assert.equal(JSON.stringify(completed).includes("e2e-mod-secret"), false);
  const persisted = await waitFor(async () => JSON.parse(await readFile(path.join(directory, "traces", `${id}.json`), "utf8")), (trace) => trace.status === "success");
  assert.ok(persisted.events.some((event) => event.type === "reply.sent"));
  await reader.cancel();
});
