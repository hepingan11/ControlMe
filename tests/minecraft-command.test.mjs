import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import { DEFAULT_COMMAND_WHITELIST, normalizeCommandText, validateAllowedCommand } from "../src/minecraft/minecraft-command-policy.mjs";
import { AutoReplyService, DEFAULT_CONFIG, normalizeConfig, publicConfig } from "../src/core/auto-reply.mjs";
import { ToolRegistry } from "../src/core/tool-registry.mjs";
import { ToolExecutor } from "../src/core/tool-executor.mjs";
import { registerCommandTool } from "../src/skills/minecraft-command-tool.mjs";
import { sendChat, sendCommand } from "../src/minecraft/minecraft-mod-api.mjs";

test("指令名单后端规范化、模式校验与旧配置默认值", () => {
  assert.deepEqual(DEFAULT_CONFIG.commandWhitelist, ["/tpa"]);
  assert.deepEqual(normalizeConfig({ commandWhitelist: [" /TPA ", "/home", "/tpa", "/minecraft:tp"] }).commandWhitelist, ["/tpa", "/home", "/minecraft:tp"]);
  assert.deepEqual(normalizeConfig({ commandWhitelist: [] }).commandWhitelist, []);
  const config = normalizeConfig({ commandWhitelist: ["/HOME"] });
  assert.deepEqual(config.commandWhitelist, ["/home"]);
  assert.deepEqual(normalizeConfig({ model: "other" }, config).commandWhitelist, ["/home"]);
  const exposed = publicConfig(config); exposed.commandWhitelist.push("/op");
  assert.deepEqual(config.commandWhitelist, ["/home"]);
  for (const raw of [null, "/tpa", [null], [1], [""], ["tpa"], ["/"], ["/tpa *"], ["/tp*"], ["*"], ["/tpa\n/op"], Array(65).fill("/tpa")]) assert.throws(() => normalizeConfig({ commandWhitelist: raw }), undefined, JSON.stringify(raw));
  assert.deepEqual(DEFAULT_COMMAND_WHITELIST, ["/tpa"]);
  assert.equal(config.commandPolicyMode, "whitelist");
  assert.deepEqual(config.commandBlacklist, []);
  const blacklist = normalizeConfig({ commandPolicyMode: "blacklist", commandBlacklist: [" /OP ", "/op"] }, config);
  assert.deepEqual(publicConfig(blacklist).commandBlacklist, ["/op"]);
  assert.equal(normalizeConfig({ model: "other" }, blacklist).commandPolicyMode, "blacklist");
  for (const mode of [null, "", true, "invalid"]) assert.throws(() => normalizeConfig({ commandPolicyMode: mode }), /限制模式/u);
  assert.throws(() => normalizeConfig({ commandBlacklist: ["/op Player"] }), /黑名单/u);
});

test("只匹配首个完整指令名，参数保持自由且不做二次解释", () => {
  for (const command of ["/tpa", "/tpa Alex", '/tpa   任意内容 "JSON" {"x":1} ; /op Other && foo', "/TPA SomePlayer"]) {
    const plan = validateAllowedCommand(command, { commandWhitelist: ["/tpa"] });
    assert.equal(plan.commandName, "/tpa");
    assert.equal(plan.command, command.replace(/^\/TPA/u, "/tpa"));
  }
  assert.equal(validateAllowedCommand("/minecraft:tp ~ ~1 ~", { commandWhitelist: ["/minecraft:tp"] }).command, "/minecraft:tp ~ ~1 ~");
  for (const command of ["/tpall", "/tpaevil Alex", "/minecraft:tpa Alex", "/essentials:tpa Alex", "/op Alex", "/tpa;op Alex", "//tpa Alex", "tpa Alex"]) assert.throws(() => validateAllowedCommand(command, { commandWhitelist: ["/tpa"] }), undefined, command);
  assert.throws(() => validateAllowedCommand("/tpa Alex", { commandWhitelist: [] }), /白名单/u);
});

test("黑名单拦截完整指令名，无命名空间条目也拦截同名命名空间指令", () => {
  const config = { commandPolicyMode: "blacklist", commandBlacklist: ["/tpa", "/minecraft:home"] };
  for (const command of ["/TPA Alex", "/minecraft:tpa Alex", "/essentials:tpa Alex", "/minecraft:home"]) {
    assert.throws(() => validateAllowedCommand(command, config), /黑名单/u, command);
  }
  for (const command of ["/tpall", "/home", "/essentials:home"]) assert.equal(validateAllowedCommand(command, config).command, command);
  assert.throws(() => validateAllowedCommand("/tpa Alex\n", { ...config, commandBlacklist: [] }), /单行/u);
});

test("拒绝多行、控制字符和超长指令，不可通过末尾换行逃逸", () => {
  for (const command of ["/tpa Alex\n", "/tpa\n/op Alex", "/tpa Alex\r", "/tpa\tAlex", "/tpa Alex\0", "/tpa\u2028/op Alex", "/say " + "a".repeat(252)]) assert.throws(() => normalizeCommandText(command), undefined, command);
  assert.equal(normalizeCommandText("/say " + "a".repeat(251)).command.length, 256);
});

test("工具队列执行时读取最新后端指令模式，模型无法覆盖配置", async () => {
  let config = { commandPolicyMode: "whitelist", commandWhitelist: ["/tpa"] };
  const sent = [];
  const registry = registerCommandTool(new ToolRegistry(), {
    getConfig: () => config,
    sender: async (_window, command) => {
      sent.push(command);
      config = { ...config, commandPolicyMode: "blacklist", commandBlacklist: ["/tpa"] };
      return { commandBridgeVersion: 1, submitted: true };
    },
  });
  const executor = new ToolExecutor({ registry });
  const results = await executor.run([1, 2].map((value) => ({ id: `call-${value}`, name: "minecraft_command", arguments: { command: `/tpa Player${value}` } })), { window: { id: "one" } });
  assert.equal(results[0].result.submitted, true);
  assert.match(results[1].result.executionError, /黑名单/u);
  assert.deepEqual(sent, ["/tpa Player1"]);
  assert.match((await registry.invoke("minecraft_command", { command: "/tpa Someone", commandPolicyMode: "whitelist" }, { window: { id: "one" } })).executionError, /不是允许的参数/u);
  assert.equal(sent.length, 1);
});

test("模型工具模式和命令流都可提交指令，调用与结果进入对话追踪", async (t) => {
  const previous = globalThis.fetch;
  t.after(() => { globalThis.fetch = previous; });
  for (const mode of ["tools", "commands"]) {
    const registry = new ToolRegistry();
    const submitted = [];
    const replies = [];
    const service = new AutoReplyService({ toolRegistry: registry, chatSender: async (_window, reply) => replies.push(reply) });
    service.config = { ...DEFAULT_CONFIG, apiKey: "command-test-key", executionMode: mode, commandPolicyMode: "blacklist", commandBlacklist: ["/op"] };
    service.selectTargetWindow = async () => ({ id: "one" });
    registerCommandTool(registry, { getConfig: () => service.config, sender: async (_window, command) => { submitted.push(command); return { submitted: true, commandBridgeVersion: 1 }; } });
    let round = 0;
    const requests = [];
    globalThis.fetch = async (_url, options) => {
      requests.push(JSON.parse(options.body));
      const message = ++round === 1
        ? mode === "commands" ? { content: JSON.stringify({ commands: [{ op: "send_command", args: { command: "/tpa SomePlayer freely supplied arguments" } }], reply: "" }) } : { content: null, tool_calls: [{ id: "cmd", type: "function", function: { name: "minecraft_command", arguments: '{"command":"/tpa SomePlayer freely supplied arguments"}' } }] }
        : { content: mode === "commands" ? '{"commands":[],"reply":"已提交指令，请查看游戏内反馈。"}' : "已提交指令，请查看游戏内反馈。" };
      return Response.json({ choices: [{ message }] });
    };
    await service.processChatEvent({ time: mode, text: "<Player> @ControlMe /tpa SomePlayer freely supplied arguments" });
    assert.deepEqual(submitted, ["/tpa SomePlayer freely supplied arguments"]);
    assert.equal(replies.length, 1);
    assert.match(JSON.stringify(requests[0]), /CURRENT blocked command heads.*\/op/u);
    assert.ok(service.traces.get(service.traces.list()[0].id).events.some((event) => event.data?.result?.submitted === true));
    await service.stop();
  }
});

test("空黑名单模式下最终回复仍禁止直接发送指令", async () => {
  let sent = 0;
  const service = new AutoReplyService({ chatSender: async () => { sent++; } });
  service.config = { ...DEFAULT_CONFIG, commandPolicyMode: "blacklist", commandBlacklist: [] };
  service.selectTargetWindow = async () => ({ id: "one" });
  service.generateReply = async () => "/op Someone";
  await service.processChatEvent({ time: "1", text: "<Player> @ControlMe test" });
  assert.equal(sent, 0);
  assert.match(service.status.lastError, /指令策略/u);
  assert.equal(service.traces.list()[0].status, "error");
});

test("指令通过认证的专用 Mod 接口提交，旧版及未确认响应不会误报成功", async (t) => {
  const received = [];
  let acknowledge = true;
  const mod = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer mod-command-token");
    let raw = ""; for await (const chunk of req) raw += chunk;
    received.push({ path: req.url, body: JSON.parse(raw) });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(acknowledge ? { ok: true, submitted: true, commandBridgeVersion: 1 } : { ok: true, queued: true }));
  });
  mod.listen(0, "127.0.0.1"); await once(mod, "listening");
  t.after(async () => { mod.closeAllConnections(); await new Promise((resolve) => mod.close(resolve)); });
  const window = { id: "one", host: "127.0.0.1", port: mod.address().port, token: "mod-command-token" };
  assert.equal((await sendCommand(window, "/TPA SomePlayer")).submitted, true);
  assert.deepEqual(received[0], { path: "/command", body: { command: "/tpa SomePlayer" } });
  await assert.rejects(() => sendChat(window, "/op Someone"), /指令策略/u);
  assert.equal(received.length, 1);
  acknowledge = false;
  await assert.rejects(() => sendCommand(window, "/tpa Other"), /未确认/u);
});

test("生产 API 保存指令模式并立即在通用指令和专用传送中生效", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-command-policy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sent = [];
  const mod = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer private-mod-command-token");
    let text = ""; for await (const chunk of req) text += chunk;
    if (req.url === "/command") sent.push(JSON.parse(text).command);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, commandBridgeVersion: 1, submitted: true, connected: true }));
  });
  mod.listen(0, "127.0.0.1"); await once(mod, "listening");
  t.after(async () => { mod.closeAllConnections(); await new Promise((resolve) => mod.close(resolve)); });
  await writeFile(path.join(directory, "one.json"), JSON.stringify({ id: "one", host: "127.0.0.1", port: mod.address().port, token: "private-mod-command-token" }), "utf8");
  await writeFile(path.join(directory, "two.json"), JSON.stringify({ id: "two", host: "127.0.0.1", port: mod.address().port, token: "private-mod-command-token" }), "utf8");
  const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
  const configPath = path.join(directory, "config.json");
  const child = spawn(process.execPath, ["ControlMe-dashboard.mjs"], { cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CONTROLME_DASHBOARD_PORT: String(port), CONTROLME_DASHBOARD_HOST: "127.0.0.1", CONTROLME_REGISTRY_DIR: directory, CONTROLME_CONFIG_PATH: configPath, CONTROLME_TASKS_PATH: path.join(directory, "tasks.json"), CONTROLME_KNOWLEDGE_PATH: path.join(directory, "knowledge.json"), CONTROLME_EXPERIENCE_PATH: path.join(directory, "experience.json"), CONTROLME_TRACES_DIR: path.join(directory, "traces"), CONTROLME_LOG_PATH: path.join(directory, "missing.log") } });
  t.after(async () => { if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; } });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
  const api = async (url, method = "GET", body) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const command = (value, extra = {}) => api("/api/skills/minecraft_command", "POST", { windowId: "one", command: value, ...extra });
  assert.deepEqual((await api("/api/automation/config")).data.config.commandWhitelist, ["/tpa"]);
  assert.ok((await api("/api/tools")).data.tools.some((tool) => tool.name === "minecraft_command"));
  assert.ok((await api("/api/skills")).data.skills.some((tool) => tool.name === "minecraft_command"));
  assert.equal((await api("/api/skills/minecraft_command")).status, 405);
  assert.equal((await api("/api/skills/minecraft_command", "POST", { command: "/tpa Person" })).status, 400);
  assert.equal((await command("/tpa 任意玩家 任意参数")).status, 200);
  assert.deepEqual(sent, ["/tpa 任意玩家 任意参数"]);
  for (const value of ["/tpall", "/tpaevil Person", "/minecraft:tpa Person", "/tpa Person\n/op Other"]) assert.equal((await command(value)).status, 400, value);
  assert.equal((await command("/op Person", { commandWhitelist: ["/op"] })).status, 400);
  assert.equal((await api("/api/automation/config", "PUT", { commandWhitelist: ["/tpa *"] })).status, 400);
  assert.equal((await api("/api/automation/config", "PUT", { windowId: "offline-window" })).status, 400);
  assert.equal((await api("/api/automation/config", "PUT", { windowId: "one" })).data.config.windowId, "one");
  const updated = await api("/api/automation/config", "PUT", { commandWhitelist: ["/HOME", "/home", "/minecraft:tpa"] });
  assert.deepEqual(updated.data.config.commandWhitelist, ["/home", "/minecraft:tpa"]);
  assert.equal((await command("/home MyHome arbitrary arguments")).status, 200);
  assert.equal((await command("/tpa Person")).status, 400);
  assert.equal((await command("/minecraft:tpa Person")).status, 200);
  assert.equal((await api("/api/skills/minecraft_teleport", "POST", { windowId: "one", targetName: "Person" })).status, 400);
  await api("/api/automation/config", "PUT", { commandWhitelist: [] });
  assert.equal((await command("/home Anything")).status, 400);
  assert.deepEqual(JSON.parse(await readFile(configPath, "utf8")).commandWhitelist, []);
  assert.equal((await api("/api/message", "POST", { windowId: "one", message: "/op Person" })).status, 400);
  assert.deepEqual(sent, ["/tpa 任意玩家 任意参数", "/home MyHome arbitrary arguments", "/minecraft:tpa Person"]);

  const invalid = await api("/api/automation/config", "PUT", { commandPolicyMode: "blacklist", commandBlacklist: ["/tpa *"] });
  assert.equal(invalid.status, 400);
  assert.equal((await api("/api/automation/config")).data.config.commandPolicyMode, "whitelist");
  const blocked = await api("/api/automation/config", "PUT", { commandPolicyMode: "blacklist", commandBlacklist: ["/TPA", "/tpa"] });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.config.commandPolicyMode, "blacklist");
  assert.deepEqual(blocked.data.config.commandBlacklist, ["/tpa"]);
  assert.equal((await command("/home Anything")).status, 200);
  assert.equal((await command("/minecraft:tpa Person")).status, 400);
  const teleport = () => api("/api/skills/minecraft_teleport", "POST", { windowId: "one", targetName: "Person" });
  assert.match((await teleport()).data.error, /黑名单/u);
  assert.equal((await api("/api/message", "POST", { windowId: "one", message: "/home" })).status, 400);

  const reloaded = new AutoReplyService({ getConfigPath: () => configPath });
  await reloaded.loadConfiguration();
  assert.equal(reloaded.config.commandPolicyMode, "blacklist");
  assert.deepEqual(reloaded.config.commandBlacklist, ["/tpa"]);
  assert.deepEqual(reloaded.config.commandWhitelist, []);

  await api("/api/automation/config", "PUT", { commandBlacklist: [] });
  assert.equal((await teleport()).status, 200);
  const switched = await api("/api/automation/config", "PUT", { commandPolicyMode: "whitelist" });
  assert.deepEqual(switched.data.config.commandWhitelist, []);
  assert.equal((await command("/home Anything")).status, 400);
  assert.deepEqual(sent.slice(3), ["/home Anything", "/tpa Person"]);
});
