import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AutoReplyService, DEFAULT_CONFIG } from "../src/core/auto-reply.mjs";
import { isModelIdentityQuestion, runtimeModelIdentity } from "../src/core/model-profiles.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";

async function fixture(t, options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-model-profiles-"));
  const filePath = path.join(directory, "config.json");
  const service = new AutoReplyService({ taskState: null, getConfigPath: () => filePath, getLogPath: () => path.join(directory, "missing.log"), ...options });
  service.config = { ...DEFAULT_CONFIG, modelProfiles: [], apiKey: "active-current-key" };
  t.after(async () => { await service.stop(); await rm(directory, { recursive: true, force: true }); });
  return { service, directory, filePath };
}

const profile = (name, model, apiKey, apiFormat = "chat_completions") => ({ name, baseUrl: `https://${name.toLowerCase()}.example/v1`, model, apiKey, apiFormat, temperature: 0.4, maxTokens: 300 });

test("模型预设 CRUD、Key 隔离和空 Key 不会继承其他预设的凭据", async (t) => {
  const { service, filePath } = await fixture(t);
  await service.saveModelProfile(profile("First", "model-a", "profile-a-secret"));
  await service.saveModelProfile(profile("Second", "model-b", "profile-b-secret", "responses"));
  const [a, b] = service.config.modelProfiles;
  assert.equal(service.config.model, DEFAULT_CONFIG.model, "saving a preset does not activate it");
  await service.activateModelProfile(a.id);
  assert.equal(service.config.model, "model-a");
  assert.equal(service.config.apiKey, "profile-a-secret");
  await service.activateModelProfile(b.id);
  assert.equal(service.config.apiFormat, "responses");
  assert.equal(service.config.apiKey, "profile-b-secret");
  await service.saveModelProfile({ name: "First renamed", apiKey: "" }, a.id);
  assert.equal(service.config.modelProfiles[0].apiKey, "profile-a-secret");
  await service.saveModelProfile({ clearApiKey: true }, a.id);
  assert.equal(service.config.modelProfiles[0].apiKey, "");
  const publicState = JSON.stringify(await service.getPublicState());
  assert.equal(publicState.includes("profile-a-secret"), false);
  assert.equal(publicState.includes("profile-b-secret"), false);
  const reloaded = new AutoReplyService({ taskState: null, getConfigPath: () => filePath, getLogPath: () => "missing" });
  await reloaded.start();
  t.after(() => reloaded.stop());
  assert.equal(reloaded.config.modelProfiles[0].apiKey, "", "restart must not replace an empty preset key with the active key");
  assert.equal(reloaded.config.activeModelProfileId, b.id);
  await reloaded.activateModelProfile(a.id);
  assert.equal(reloaded.config.apiKey, "");
  assert.equal(reloaded.config.model, "model-a");
  assert.equal(JSON.parse(await readFile(filePath, "utf8")).activeModelProfileId, a.id);
});

test("后台校验预设名称、容量、参数、ID 与可修改字段", async (t) => {
  const { service } = await fixture(t);
  for (const raw of [{ name: "" }, { name: "bad", baseUrl: "file:///secret" }, { name: "bad", apiFormat: "invented" }, { name: "bad", temperature: 9 }, { name: "bad", maxTokens: 2 }, { name: "bad", commandWhitelist: ["/op"] }, { name: "bad", enabled: true }, { name: "bad", clearApiKey: "true" }]) await assert.rejects(() => service.saveModelProfile(raw));
  await service.saveModelProfile({ name: "One" });
  await assert.rejects(() => service.saveModelProfile({ name: " one " }), /已存在/u);
  assert.throws(() => service.activateModelProfile("../config.json"), /ID/u);
  await assert.rejects(() => service.activateModelProfile("00000000-0000-0000-0000-000000000000"), /不存在/u);
  for (let i = 1; i < 20; i++) await service.saveModelProfile({ name: `Preset-${i}` });
  await assert.rejects(() => service.saveModelProfile({ name: "overflow" }), /最多/u);
  await assert.rejects(() => service.update({ modelProfiles: [], activeModelProfileId: "fake" }), /专用/u);
});

test("切换不修改指令、语音和窗口配置，修改/删除生效预设不偷偷切换模型", async (t) => {
  const { service } = await fixture(t);
  service.config = { ...service.config, commandWhitelist: ["/home"], windowId: "my-window", voice: "my-voice", systemPrompt: "我的系统提示词" };
  await service.saveModelProfile(profile("First", "model-a", "secret-for-a"));
  const id = service.config.modelProfiles[0].id;
  await service.activateModelProfile(id);
  assert.deepEqual(service.config.commandWhitelist, ["/home"]);
  assert.equal(service.config.voice, "my-voice");
  assert.equal(service.config.windowId, "my-window");
  assert.equal(service.config.systemPrompt, "我的系统提示词");
  await service.saveModelProfile({ model: "edited-model" }, id);
  assert.equal(service.config.model, "model-a");
  assert.equal(service.config.activeModelProfileId, null);
  await service.activateModelProfile(id);
  await service.deleteModelProfile(id);
  assert.equal(service.config.model, "edited-model");
  assert.equal(service.config.apiKey, "secret-for-a");
  assert.equal(service.config.activeModelProfileId, null);
});

test("空 Key 预设不能在自动回复开启时生效，失败切换保留原配置", async (t) => {
  const { service } = await fixture(t);
  service.config.enabled = true;
  await service.saveModelProfile({ name: "No key", clearApiKey: true });
  const previous = service.config;
  await assert.rejects(() => service.activateModelProfile(service.config.modelProfiles[0].id), /API Key/u);
  assert.equal(service.config, previous);
});

test("并发保存串行持久化，写入失败不会提前改变生效模型", async (t) => {
  const { service, filePath } = await fixture(t);
  await Promise.all([service.saveModelProfile({ name: "A" }), service.saveModelProfile({ name: "B" }), service.update({ commandWhitelist: ["/home"] })]);
  const disk = JSON.parse(await readFile(filePath, "utf8"));
  assert.equal(disk.modelProfiles.length, 2);
  assert.deepEqual(disk.commandWhitelist, ["/home"]);
  await rm(filePath);
  await mkdir(filePath);
  const previous = service.config;
  await assert.rejects(() => service.activateModelProfile(previous.modelProfiles[0].id));
  assert.equal(service.config, previous);
  await rm(filePath, { recursive: true });
  await service.activateModelProfile(previous.modelProfiles[0].id);
  assert.equal(service.config.activeModelProfileId, previous.modelProfiles[0].id);
});

test("旧配置可加载，不要求用户先创建预设", async (t) => {
  const { service, filePath } = await fixture(t);
  await writeFile(filePath, JSON.stringify({ model: "legacy-model", apiKey: "old-key", enabled: false }), "utf8");
  await service.start();
  assert.deepEqual(service.config.modelProfiles, []);
  assert.equal(service.config.activeModelProfileId, null);
  assert.equal(service.config.model, "legacy-model");
});

test("启动读取期间保存预设会等待磁盘配置，不能用默认值覆盖已有模型", async (t) => {
  const { service, filePath } = await fixture(t);
  await writeFile(filePath, JSON.stringify({ model: "saved-on-disk", apiKey: "disk-private-key", enabled: false }), "utf8");
  const loading = service.loadConfiguration();
  const saving = service.saveModelProfile({ name: "After startup" });
  await Promise.all([loading, saving]);
  assert.equal(service.config.modelProfiles[0].model, "saved-on-disk");
  assert.equal(service.config.modelProfiles[0].apiKey, "disk-private-key");
  assert.equal(service.config.model, "saved-on-disk");
});

test("当前模型提问只识别本条直接问题，不拦截游戏任务或混合请求", () => {
  for (const text of ["你是什么模型？", "请问你现在使用的是什么模型", "你目前用的是哪个模型？", "你的模型名称是什么", "你是什么模型呀？", "what model are you using?", "which model are you?"]) assert.equal(isModelIdentityQuestion(text), true, text);
  for (const text of ["帮我建造一个模型", "问一下其他人是什么模型", "你是什么模型？然后帮我挖矿", "我刚才问了你是什么模型"]) assert.equal(isModelIdentityQuestion(text), false, text);
});

test("游戏里直接询问模型由后端回答，切换后识别新模型且不访问模型 API", async (t) => {
  const replies = [];
  const { service } = await fixture(t, { chatSender: async (_window, text) => replies.push(text) });
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("identity question should not call the provider"); };
  t.after(() => { globalThis.fetch = previousFetch; });
  service.selectTargetWindow = async () => ({ id: "window" });
  await service.saveModelProfile(profile("First", "model-a", "key-a"));
  await service.activateModelProfile(service.config.modelProfiles[0].id);
  await service.processChatEvent({ time: "one", text: "<Player> @MinecraftAI 你是什么模型？" });
  assert.ok(replies[0].includes("model-a"));
  await service.update({ model: "new-routing-alias" });
  service.lastReplyAt = 0;
  await service.processChatEvent({ time: "two", text: "<Player> @MinecraftAI 你现在是什么模型" });
  assert.ok(replies[1].includes("new-routing-alias"));
  const latest = service.traces.get(service.traces.list()[0].id);
  assert.ok(latest.events.some((event) => event.type === "model.identity" && event.data.model === "new-routing-alias"));
  assert.equal(runtimeModelIdentity(service.config).profileId, null);
});

test("三种协议均收到当前模型身份，正文不含 API Key", async (t) => {
  const { service } = await fixture(t);
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  for (const format of ["chat_completions", "responses", "anthropic"]) {
    service.config = { ...service.config, model: `identity-${format}`, apiFormat: format, apiKey: "very-private-model-key" };
    let payload;
    globalThis.fetch = async (_url, options) => {
      payload = JSON.parse(options.body);
      return Response.json(format === "responses" ? { output_text: "收到", output: [] } : format === "anthropic" ? { content: [{ type: "text", text: "收到" }] } : { choices: [{ message: { content: "收到" } }] });
    };
    assert.equal(await service.generateReply("请介绍你的模型并看看附近", { id: "window" }), "收到");
    assert.equal(payload.model, `identity-${format}`);
    assert.ok(JSON.stringify(payload).includes("runtime_model_identity"));
    assert.ok(JSON.stringify(payload).includes(`identity-${format}`));
    assert.equal(JSON.stringify(payload).includes("very-private-model-key"), false);
  }
});

test("多轮对话在切换预设后仍使用原模型、协议、Key，下一次对话使用新预设", async (t) => {
  const registry = new ToolRegistry();
  registry.register({ name: "minecraft_inventory", description: "背包", parameters: { type: "object", properties: {}, additionalProperties: false }, handler: async () => ({ ok: true, items: [] }) });
  const { service } = await fixture(t, { toolRegistry: registry });
  await service.saveModelProfile(profile("First", "model-a", "secret-key-a"));
  await service.saveModelProfile(profile("Second", "model-b", "secret-key-b", "responses"));
  const [a, b] = service.config.modelProfiles;
  await service.activateModelProfile(a.id);
  const previousFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = previousFetch; });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url, headers: options.headers, payload: JSON.parse(options.body) });
    if (requests.length === 1) {
      await gate;
      return Response.json({ choices: [{ message: { tool_calls: [{ id: "call", type: "function", function: { name: "minecraft_inventory", arguments: "{}" } }] } }] });
    }
    return Response.json(requests.length === 2 ? { choices: [{ message: { content: "第一轮对话完成" } }] } : { output_text: "新模型回答", output: [] });
  };
  const running = service.generateReply("查询背包", { id: "window" });
  while (!requests.length) await new Promise((resolve) => setTimeout(resolve, 1));
  await service.activateModelProfile(b.id);
  release();
  assert.equal(await running, "第一轮对话完成");
  assert.deepEqual(requests.map((request) => request.payload.model), ["model-a", "model-a"]);
  assert.ok(requests.every((request) => request.headers.Authorization === "Bearer secret-key-a"));
  assert.ok(requests.every((request) => request.url === "https://first.example/v1/chat/completions"));
  assert.equal(await service.generateReply("你好，新模型", { id: "window" }), "新模型回答");
  assert.equal(requests[2].payload.model, "model-b");
  assert.equal(requests[2].url, "https://second.example/v1/responses");
  assert.equal(requests[2].headers.Authorization, "Bearer secret-key-b");
});
