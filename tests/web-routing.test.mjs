import test from "node:test";
import assert from "node:assert/strict";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { parseHTML } from "linkedom";
import { routes, findRoute } from "../web/routes.js";
import { createRouter } from "../web/router.js";
import { AutoReplyService, DEFAULT_CONFIG, normalizeConfig } from "../src/core/auto-reply.mjs";
import { ConversationTraces } from "../src/core/conversation-traces.mjs";

const web = new URL("../web/", import.meta.url);
const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const escapeHtml = (value) => String(value).replace(/[&<>"']/gu, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("UI did not settle");
}

async function harness(t, { url = "/", importPage, respond } = {}) {
  const { window, document } = parseHTML(await readFile(new URL("index.html", web), "utf8"));
  // Linkedom exposes select.value as read-only; browsers also provide its setter.
  const selectValue = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, "value");
  Object.defineProperty(window.HTMLSelectElement.prototype, "value", {
    configurable: true,
    get: selectValue.get,
    set(value) {
      const options = [...this.querySelectorAll("option")];
      for (const option of options) option.removeAttribute("selected");
      options.find((option) => option.value === String(value))?.setAttribute("selected", "");
    },
  });
  let focused;
  const originalFocus = window.HTMLElement.prototype.focus;
  window.HTMLElement.prototype.focus = function () { focused = this.id; };
  const requests = [];
  const messages = [{ time: "10:00", text: '<img src=x onerror="bad()">中文聊天' }];
  const state = { messages: [], windows: [{ id: "window-a", title: "Minecraft" }], selectedWindowId: "window-a", automationInitialized: false,
    automation: { config: { ...DEFAULT_CONFIG }, status: { replied: 3 } }, status: { ok: true, logAvailable: true },
    knowledgeEntries: [], experiences: [], selectedExperienceIds: new Set() };
  const location = new URL(url, "http://localhost");
  const entries = [location.href];
  let position = 0;
  const history = {
    pushState(_state, _title, next) { location.href = new URL(next, location).href; entries.splice(++position, entries.length, location.href); },
    replaceState(_state, _title, next) { location.href = new URL(next, location).href; entries[position] = location.href; },
    back() { if (position > 0) { location.href = entries[--position]; window.dispatchEvent(new window.Event("popstate")); } },
    forward() { if (position + 1 < entries.length) { location.href = entries[++position]; window.dispatchEvent(new window.Event("popstate")); } },
  };
  const globals = { window, document, location, history, fetch: async (input, options) => {
    const url = String(input);
    requests.push({ url, options });
    const overridden = await respond?.(url, options);
    if (overridden) return overridden;
    if (url.startsWith("/pages/")) return new Response(await readFile(new URL(url.slice(1), web), "utf8"));
    if (url.startsWith("/api/chat")) return json({ ok: true, messages });
    if (url.startsWith("/api/skills/minecraft_environment")) return json({ ok: true, environment: { dimension: "minecraft:overworld" } });
    if (url.startsWith("/api/skills/minecraft_inventory")) return json({ ok: true, inventory: { items: [] } });
    if (url.startsWith("/api/skills/")) return json({ ok: true, result: { status: "idle" } });
    if (url === "/api/message") return json({ ok: true });
    if (url === "/api/automation/config") return json({ ok: true, ...state.automation });
    return json({ ok: true, entries: [], total: 0 });
  } };
  const originals = Object.fromEntries(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  window.scrollTo = () => {};
  const toasts = [];
  const context = { state, escapeHtml, showToast: (message) => toasts.push(message), refreshStatus: async () => {}, navigate: (...args) => router.navigate(...args) };
  const router = createRouter(context, { importPage: importPage ?? ((page) => import(new URL(`pages/${page}.js`, web))) });
  t.after(() => {
    window.HTMLElement.prototype.focus = originalFocus;
    Object.defineProperty(window.HTMLSelectElement.prototype, "value", selectValue);
    for (const key of Object.keys(globals)) {
      if (originals[key]) Object.defineProperty(globalThis, key, originals[key]);
      else delete globalThis[key];
    }
  });
  return { router, document, window, state, requests, location, history, toasts, focused: () => focused };
}

test("页面路由白名单支持默认页、尾斜杠并拒绝未知路径", () => {
  assert.equal(findRoute("/").path, "/overview");
  assert.equal(findRoute("/index.html").path, "/overview");
  assert.equal(findRoute("/settings/").path, "/settings");
  for (const value of ["/missing", "/api/status", "/pages/missing.js", "/constructor"]) assert.equal(findRoute(value), undefined);
});

test("独立页面仅挂载自身内容，按需请求且保留草稿", async (t) => {
  const h = await harness(t);
  await h.router.start();
  assert.equal(h.location.pathname, "/overview");
  assert.ok(h.document.querySelector(".hero-card"));
  assert.equal(h.document.querySelector("#settingsPanel"), null);
  assert.equal(h.document.querySelector("#recentChat img"), null, "chat text must be escaped");

  const panels = { chat: "chatPanel", traces: "tracePage", automation: "miningPanel", settings: "settingsPanel", parameters: "parametersPanel", knowledge: "knowledgePanel", experiences: "experiencePanel", world: "environmentData" };
  for (const [page, id] of Object.entries(panels)) {
    const start = h.requests.length;
    await h.router.navigate(`/${page}`);
    assert.ok(h.document.getElementById(id), page);
    assert.equal(h.document.querySelectorAll("#routeOutlet > .route-page").length, 1);
    assert.equal(h.document.querySelector(".hero-card"), null);
    assert.equal(h.document.title, `ControlMe · ${routes.find((route) => route.page === page).title}`);
    assert.equal(h.document.querySelector('[aria-current="page"]').getAttribute("href"), `/${page}`);
    const calls = h.requests.slice(start).filter((item) => item.url.startsWith("/api/"));
    if (page !== "chat") assert.ok(calls.every((item) => !item.url.startsWith("/api/chat")), page);
    if (page !== "automation") assert.ok(calls.every((item) => !/minecraft_(mining|follow)/u.test(item.url)), page);
  }
  await h.router.navigate("/settings");
  h.document.querySelector("#aiModel").value = "draft-model";
  await h.router.refresh({ polling: true });
  assert.equal(h.document.querySelector("#aiModel").value, "draft-model");
  await h.router.navigate("/chat");
  h.document.querySelector("#messageInput").value = "未发送的中文草稿";
  await h.router.navigate("/settings");
  assert.equal(h.document.querySelector("#aiModel").value, "draft-model");
  await h.router.navigate("/chat", { focusChat: true });
  assert.equal(h.document.querySelector("#messageInput").value, "未发送的中文草稿");
  assert.equal(h.focused(), "messageInput");
  assert.equal(h.document.querySelectorAll("#routeOutlet img").length, 0);
  for (const route of routes) assert.equal(h.requests.filter((item) => item.url === `/pages/${route.page}.html`).length, 1, "templates should be cached");
});

test("参数页读取并保存扫描范围和采矿开关", async (t) => {
  const limits = { radius: 64, verticalRadius: 32 };
  let saved;
  const h = await harness(t, { url: "/parameters", respond: (url, options) => {
    if (url !== "/api/parameters") return;
    if (options?.method === "PUT") saved = JSON.parse(options.body);
    return json({ ok: true, limits, range: saved?.range ?? limits, allowThroughWallMining: saved?.allowThroughWallMining ?? false,
      directOreMining: saved?.directOreMining ?? false, oreMaxBlocks: saved?.oreMaxBlocks ?? 64, oreMaxBlocksLimit: 512 });
  } });
  await h.router.start();
  const form = h.document.querySelector("#scanRangeForm");
  const horizontal = form.querySelector('[name="radius"]');
  const vertical = form.querySelector('[name="verticalRadius"]');
  const throughWall = form.querySelector('[name="allowThroughWallMining"]');
  const direct = form.querySelector('[name="directOreMining"]');
  const maxBlocks = form.querySelector('[name="oreMaxBlocks"]');
  assert.equal(horizontal.value, "64");
  assert.equal(vertical.getAttribute("max"), "32");
  assert.equal(throughWall.checked, false);
  assert.equal(direct.checked, false);
  assert.equal(maxBlocks.value, "64");
  assert.equal(maxBlocks.getAttribute("max"), "512");
  horizontal.value = "24";
  vertical.value = "12";
  throughWall.checked = true;
  direct.checked = true;
  maxBlocks.value = "0";
  horizontal.dispatchEvent(new h.window.Event("input"));
  await h.router.refresh({ polling: true });
  assert.equal(horizontal.value, "24");
  form.dispatchEvent(new h.window.Event("submit", { cancelable: true }));
  await until(() => h.document.querySelector("#scanRangeStatus").textContent.includes("已保存"));
  assert.deepEqual(saved, { range: { radius: 24, verticalRadius: 12 }, allowThroughWallMining: true, directOreMining: true, oreMaxBlocks: 0 });
  assert.equal(maxBlocks.value, "0");
  assert.equal(direct.checked, true);
});

test("世界状态绘制实体、脚下切片与快捷栏，切换窗口后丢弃旧响应", async (t) => {
  const environment = {
    player: "原窗口", dimension: "minecraft:overworld", position: { x: -2.1, y: 65, z: 8.5 }, yaw: -90, health: 17, food: 13,
    nearbyEntities: [
      { type: "minecraft:cow", name: "牛", x: -2.1, y: 65, z: 13.5, distance: 5 },
      { type: "minecraft:item", name: "橡木原木", itemId: "minecraft:oak_log", count: 3, x: -0.1, y: 65, z: 8.5, distance: 2 },
    ],
    nearbyBlocks: [{ x: -3, y: 64, z: 8, blockId: "minecraft:grass_block" }, { x: -3, y: 65, z: 8, blockId: "minecraft:air" }],
  };
  const inventory = { selectedSlot: 2, slotCount: 37, items: [{ slot: 2, name: "铁镐", count: 1, damage: 50, maxDamage: 250 }] };
  let holdOld = false;
  let releaseOld;
  const oldResponse = new Promise((resolve) => { releaseOld = resolve; });
  const h = await harness(t, { url: "/world", respond: async (url) => {
    if (url === "/api/skills/minecraft_environment?windowId=window-a") {
      if (holdOld) await oldResponse;
      return json({ ok: true, environment });
    }
    if (url === "/api/skills/minecraft_environment?windowId=window-b") {
      return json({ ok: true, environment: { ...environment, player: "新窗口", dimension: "minecraft:the_nether" } });
    }
    if (url === "/api/skills/minecraft_inventory?windowId=window-b") return json({ ok: false, error: "尚未进入世界" }, 409);
    if (url === "/api/skills/minecraft_inventory?windowId=window-a") return json({ ok: true, inventory });
  } });
  await h.router.start();
  const query = (selector) => h.document.querySelector(selector);
  assert.equal(query("#worldDimension").textContent, "主世界");
  assert.match(query("#worldFacing").textContent, /朝向 东/u);
  assert.equal(query("#worldHealth").value, 17);
  assert.equal(query("#worldEntities .world-entity-name").textContent, "橡木原木 ×3");
  assert.equal(query("#worldRadarMarkers .loot").style.left, "60%");
  assert.equal(query(".world-block-center").textContent, "grass block");
  const layer = query("#worldBlockLayer");
  layer.value = "0";
  layer.dispatchEvent(new h.window.Event("change"));
  assert.equal(query(".world-block-center").textContent, "空气");
  assert.equal(query(".world-slot-selected .world-slot-name").textContent, "铁镐");
  assert.equal(query(".world-slot-selected meter").value, 200);
  assert.equal(h.document.querySelectorAll(".world-slot").length, 37);
  assert.match(query("#inventoryData").textContent, /铁镐/u);

  holdOld = true;
  const pending = h.router.refresh({ polling: true });
  await until(() => h.requests.filter(({ url }) => url === "/api/skills/minecraft_environment?windowId=window-a").length === 2);
  h.state.selectedWindowId = "window-b";
  await h.router.refresh();
  releaseOld();
  await pending;
  assert.equal(query("#worldPlayer").textContent, "新窗口");
  assert.equal(query("#worldDimension").textContent, "下界");
  assert.equal(query(".world-block-center").textContent, "空气");
  assert.equal(query("#worldInventory").hidden, true);
  assert.match(query("#worldInventoryStatus").textContent, /尚未进入世界/u);
  h.state.selectedWindowId = null;
  await h.router.refresh();
  assert.equal(query("#worldVitals").hidden, true);
  assert.equal(query("#worldTerrain").hidden, true);
  assert.match(query("#environmentData").textContent, /选择 Minecraft 窗口/u);
});

test("前进后退恢复页面，非实时数据不被后台轮询反复覆盖", async (t) => {
  const h = await harness(t, { url: "/knowledge?source=test" });
  await h.router.start();
  const count = () => h.requests.filter((item) => item.url === "/api/knowledge-base").length;
  const initial = count();
  await h.router.refresh({ polling: true });
  assert.equal(count(), initial);
  await h.router.refresh();
  assert.equal(count(), initial + 1);
  await h.router.navigate("/experiences");
  h.history.back();
  await until(() => h.document.querySelector("#knowledgePanel") && h.document.querySelector("#routeOutlet").getAttribute("aria-busy") === "false");
  assert.equal(h.location.search, "?source=test");
  h.history.forward();
  await until(() => h.document.querySelector("#experiencePanel") && h.document.querySelector("#routeOutlet").getAttribute("aria-busy") === "false");
});

test("快速切换页面时慢响应不能覆盖当前路由", async (t) => {
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  const h = await harness(t, { importPage: async (page) => {
    if (page === "settings") await pending;
    return import(new URL(`pages/${page}.js`, web));
  } });
  const slow = h.router.navigate("/settings");
  await h.router.navigate("/chat");
  release();
  await slow;
  assert.equal(h.location.pathname, "/chat");
  assert.ok(h.document.querySelector("#chatPanel"));
  assert.equal(h.document.querySelector("#settingsPanel"), null);
});

test("模板加载失败可重试，多窗口发消息要求先选择且保留输入", async (t) => {
  let fail = true;
  const h = await harness(t, { url: "/chat", respond: async (url) => {
    if (fail && url === "/pages/chat.html") return new Response("missing", { status: 404 });
  } });
  await h.router.start();
  assert.ok(h.document.querySelector('[role="alert"]'));
  fail = false;
  await h.router.navigate("/chat");
  h.state.windows.push({ id: "window-b" });
  h.state.selectedWindowId = null;
  const input = h.document.querySelector("#messageInput");
  input.value = "hello";
  h.document.querySelector("#messageForm").dispatchEvent(new h.window.Event("submit", { cancelable: true }));
  assert.equal(h.focused(), "windowSelect");
  assert.ok(h.toasts.some((message) => message.includes("多个")));
  assert.equal(input.value, "hello");
  assert.equal(h.requests.filter((item) => item.url === "/api/message").length, 0);
  h.state.selectedWindowId = "window-b";
  h.document.querySelector("#messageForm").dispatchEvent(new h.window.Event("submit", { cancelable: true }));
  await until(() => input.value === "");
  assert.deepEqual(JSON.parse(h.requests.find((item) => item.url === "/api/message").options.body), { message: "hello", windowId: "window-b" });
});

test("顶部窗口显式切换时同步自动回复，恢复浏览器选择时等待确认", async (t) => {
  let configuredId = "offline-window";
  let savedWindowId = "window-a";
  let windows = [{ id: "window-a" }, { id: "window-b" }];
  let chatError;
  const updates = [];
  const h = await harness(t, { url: "/unknown-route", respond: (url, options) => {
    if (url === "/api/status") return json({ ok: true, directApiAvailable: true,
      windows, automation: { config: { enabled: true, windowId: configuredId }, status: { chatError } } });
    if (url !== "/api/automation/config" || options?.method !== "PUT") return;
    const body = JSON.parse(options.body);
    updates.push(body);
    configuredId = body.windowId;
    return json({ ok: true, config: { windowId: configuredId } });
  } });
  const scheduleTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => delay >= 2800 ? undefined : scheduleTimeout(callback, delay, ...args));
  const globals = {
    localStorage: { getItem: () => savedWindowId, setItem: (_key, value) => { savedWindowId = value; } },
    Option: function (label, value) {
      const option = h.document.createElement("option");
      option.value = value;
      option.textContent = label;
      return option;
    },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else delete globalThis[key]; });
  }
  await import(new URL("app.js", web));
  h.document.querySelector("#refreshButton").click();
  const applyButton = h.document.querySelector("#applyAutomationWindow");
  await until(() => !applyButton.hidden);
  assert.deepEqual(updates, []);
  applyButton.click();
  await until(() => applyButton.hidden);
  assert.deepEqual(updates, [{ windowId: "window-a" }]);

  const select = h.document.querySelector("#windowSelect");
  select.value = "window-b";
  select.dispatchEvent(new h.window.Event("change"));
  await until(() => applyButton.hidden && updates.length === 2);
  assert.deepEqual(updates[1], { windowId: "window-b" });
  assert.equal(savedWindowId, "window-b");

  windows = [{ id: "window-a" }];
  chatError = "未找到唯一匹配的伴侣账号窗口";
  h.document.querySelector("#refreshButton").click();
  await until(() => !applyButton.hidden);
  assert.match(h.document.querySelector("#connectionText").textContent, /自动回复未监听/u);
  assert.equal(updates.length, 2);
});

test("设置页跟随全局窗口，保存和语音检查使用当前选择", async (t) => {
  const saved = [];
  const h = await harness(t, { url: "/settings", respond: async (url, options) => {
    if (url.startsWith("/api/voice/status?")) return json({ ok: true, windowId: "window-b", voice: { state: "idle" } });
    if (url !== "/api/automation/config" || options?.method !== "PUT") return;
    const payload = JSON.parse(options.body);
    saved.push(payload);
    return json({ ok: true, config: normalizeConfig(payload, h.state.automation.config), status: {} });
  } });
  h.state.automation.config.windowId = "offline-window";
  await h.router.start();
  const target = h.document.querySelector("#automationWindowId");
  const hint = h.document.querySelector("#automationWindowHint");
  assert.ok(target.hasAttribute("readonly"));
  assert.match(target.value, /#window-a$/u);
  assert.match(hint.textContent, /唯一在线窗口/u);

  h.document.querySelector("#aiSystemPrompt").value = "尚未保存的提示词";
  h.state.windows.push({ id: "window-b", title: "Minecraft 26.2" });
  h.state.selectedWindowId = "window-b";
  await h.router.refresh();
  assert.equal(target.value, "Minecraft 26.2 #window-b");
  assert.match(hint.textContent, /尚未同步/u);
  assert.equal(h.document.querySelector("#aiSystemPrompt").value, "尚未保存的提示词");
  assert.equal(saved.length, 0);
  h.document.querySelector("#voiceCheckButton").click();
  await until(() => h.document.querySelector("#voiceMonitor").textContent.includes("#window-b"));
  assert.ok(h.requests.some(({ url }) => url === "/api/voice/status?windowId=window-b"));

  const submit = () => h.document.querySelector("#automationForm").dispatchEvent(new h.window.Event("submit", { cancelable: true }));
  submit();
  await until(() => h.document.querySelector("#automationSaveStatus").textContent === "已保存");
  assert.equal(saved[0].windowId, "window-b");
  assert.equal(hint.textContent, "已同步到自动回复");

  h.state.selectedWindowId = null;
  await h.router.refresh();
  assert.equal(target.value, "");
  assert.equal(hint.textContent, "请在顶部选择操作窗口");
  h.document.querySelector("#voiceCheckButton").click();
  assert.equal(h.requests.filter(({ url }) => url.startsWith("/api/voice/status?")).length, 1);
  submit();
  await until(() => saved.length === 2 && h.document.querySelector("#automationSaveStatus").textContent === "已保存");
  assert.equal(Object.hasOwn(saved[1], "windowId"), false);
  assert.equal(h.state.automation.config.windowId, "window-b");
});

test("设置页切换指令模式，保留两份草稿并提交各自的名单", async (t) => {
  const saved = [];
  let config = normalizeConfig({ commandWhitelist: ["/tpa"] });
  const respond = async (url, options) => {
    if (url !== "/api/automation/config") return;
    if (options?.method !== "PUT") return json({ ok: true, config, status: {} });
    const payload = JSON.parse(options.body);
    try {
      config = normalizeConfig(payload, config);
      saved.push(config);
      return json({ ok: true, config, status: {} });
    } catch (error) { return json({ ok: false, error: error.message }, 400); }
  };
  const h = await harness(t, { url: "/settings", respond });
  await h.router.start();
  const $ = (selector) => h.document.querySelector(selector);
  const setMode = (mode) => {
    $("#commandPolicyMode").value = mode;
    $("#commandPolicyMode").dispatchEvent(new h.window.Event("change"));
  };
  assert.equal($("#commandPolicyMode").value, "whitelist");
  assert.equal($("#commandBlacklistField").hidden, true);
  assert.equal($("#commandWhitelist").value, "/tpa");
  $("#commandWhitelist").value = "/HOME\n/tpa\n/home";
  setMode("blacklist");
  assert.equal($("#commandWhitelistField").hidden, true);
  assert.equal($("#commandBlacklistField").hidden, false);
  $("#commandBlacklist").value = "/OP，/op\n/stop";
  await h.router.refresh({ polling: true });
  await h.router.navigate("/chat");
  await h.router.navigate("/settings");
  assert.equal($("#commandPolicyMode").value, "blacklist");
  assert.equal($("#commandWhitelist").value, "/HOME\n/tpa\n/home");
  assert.equal($("#commandBlacklist").value, "/OP，/op\n/stop");
  const submit = () => $("#automationForm").dispatchEvent(new h.window.Event("submit", { cancelable: true }));
  submit();
  await until(() => $("#automationSaveStatus").textContent === "已保存");
  assert.equal(saved[0].commandPolicyMode, "blacklist");
  assert.deepEqual(saved[0].commandWhitelist, ["/home", "/tpa"]);
  assert.deepEqual(saved[0].commandBlacklist, ["/op", "/stop"]);
  assert.equal($("#commandBlacklist").value, "/op\n/stop");
  setMode("whitelist");
  assert.equal($("#commandWhitelist").value, "/home\n/tpa");
  $("#commandWhitelist").value = "";
  submit();
  await until(() => saved.length === 2 && $("#automationSaveStatus").textContent === "已保存");
  assert.equal(saved[1].commandPolicyMode, "whitelist");
  assert.deepEqual(saved[1].commandWhitelist, []);
  assert.deepEqual(saved[1].commandBlacklist, ["/op", "/stop"]);
  await h.router.refresh({ polling: true });
  assert.equal($("#commandWhitelist").value, "");
  setMode("blacklist");
  $("#commandBlacklist").value = "/op invalid-arguments";
  submit();
  await until(() => $("#automationSaveStatus").textContent.includes("黑名单"));
  assert.equal(saved.length, 2);
});

test("设置页保存、编辑和切换模型预设，Key 不回显且保留其他表单草稿", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-profile-ui-"));
  const backend = new AutoReplyService({ taskState: null, getConfigPath: () => path.join(directory, "config.json") });
  backend.config = { ...DEFAULT_CONFIG, modelProfiles: [], apiKey: "current-backend-private-key" };
  t.after(async () => { await backend.stop(); await rm(directory, { recursive: true, force: true }); });
  let holdActivation = false;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let releaseCheck;
  let checkFinished = false;
  const checkGate = new Promise((resolve) => { releaseCheck = resolve; });
  const h = await harness(t, { url: "/settings", respond: async (url, options) => {
    if (url === "/api/automation/check") {
      await checkGate;
      checkFinished = true;
      return json({ ok: true, available: true, protocol: "chat_completions", httpStatus: 200, latencyMs: 20, endpoint: "https://old.example/v1/chat/completions" });
    }
    if (!url.startsWith("/api/automation/model-profiles")) return;
    try {
      const id = url.split("/")[4];
      let value;
      if (url.endsWith("/activate")) {
        if (holdActivation) await gate;
        value = await backend.activateModelProfile(id);
      } else if (options.method === "PUT") value = await backend.saveModelProfile(JSON.parse(options.body), id);
      else value = await backend.saveModelProfile(JSON.parse(options.body));
      return json({ ok: true, ...value });
    } catch (error) { return json({ ok: false, error: error.message }, 400); }
  } });
  h.state.automation = await backend.getPublicState();
  await h.router.start();
  h.document.querySelector("#newModelProfileButton").click();
  h.document.querySelector("#modelProfileName").value = '预设 <img src=x onerror="bad()">';
  h.document.querySelector("#modelProfileModel").value = "model-from-preset";
  h.document.querySelector("#modelProfileBaseUrl").value = "https://preset.example/v1";
  h.document.querySelector("#modelProfileApiFormat").value = "responses";
  h.document.querySelector("#modelProfileApiKey").value = "saved-preset-private-key";
  const submit = () => h.document.querySelector("#modelProfileForm").dispatchEvent(new h.window.Event("submit", { cancelable: true }));
  submit();
  await until(() => h.document.querySelector("#modelProfileForm").hidden);
  assert.equal(backend.config.model, DEFAULT_CONFIG.model);
  assert.equal(h.document.querySelector("#modelProfileApiKey").value, "");
  assert.equal(h.document.querySelector("#modelProfilesPanel img"), null);
  assert.equal(h.document.body.innerHTML.includes("current-backend-private-key"), false);
  h.document.querySelector("#commandWhitelist").value = "/warp";
  h.document.querySelector("#aiSystemPrompt").value = "未保存的系统提示词";
  h.document.querySelector("#voiceName").value = "DraftVoice";
  h.document.querySelector("#aiApiKey").value = "unsaved-connection-key";
  h.document.querySelector("#aiCheckButton").click();
  holdActivation = true;
  h.document.querySelector("#activateModelProfileButton").click();
  await until(() => h.document.querySelector("#modelProfileSelect").disabled);
  h.document.querySelector("#automationForm").dispatchEvent(new h.window.Event("submit", { cancelable: true }));
  assert.equal(h.requests.filter((entry) => entry.url === "/api/automation/config" && entry.options?.method === "PUT").length, 0);
  release();
  await until(() => h.document.querySelector("#modelProfileStatus").textContent.includes("已切换"));
  releaseCheck();
  await until(() => checkFinished);
  assert.equal(h.document.querySelector("#aiCheckStatus").textContent, "", "an old connection check cannot mark a newly activated model as checked");
  assert.equal(h.document.querySelector("#aiModel").value, "model-from-preset");
  assert.equal(h.document.querySelector("#aiApiFormat").value, "responses");
  assert.equal(h.document.querySelector("#aiApiKey").value, "");
  assert.equal(h.document.querySelector("#commandWhitelist").value, "/warp");
  assert.equal(h.document.querySelector("#aiSystemPrompt").value, "未保存的系统提示词");
  assert.equal(h.document.querySelector("#voiceName").value, "DraftVoice");
  assert.deepEqual(backend.config.commandWhitelist, ["/tpa"]);
  h.document.querySelector("#editModelProfileButton").click();
  assert.equal(h.document.querySelector("#modelProfileApiKey").value, "");
  h.document.querySelector("#modelProfileTemperature").value = "0.9";
  submit();
  await until(() => h.document.querySelector("#modelProfileForm").hidden);
  assert.equal(backend.config.modelProfiles[0].apiKey, "saved-preset-private-key");
  assert.equal(h.document.body.innerHTML.includes("saved-preset-private-key"), false);
  assert.ok(h.document.querySelector("#activeModelProfile").textContent.includes("自定义配置"));
  h.document.querySelector("#newModelProfileButton").click();
  h.document.querySelector("#modelProfileName").value = "未保存的预设草稿";
  await h.router.navigate("/chat");
  await h.router.navigate("/settings");
  assert.equal(h.document.querySelector("#modelProfileName").value, "未保存的预设草稿");
});

test("追踪页增量渲染真实记录，保留展开状态并清理实时连接", async (t) => {
  const store = new ConversationTraces();
  const first = store.start({ userMessage: '<Player> <img src=x onerror="bad()">', model: "test-model", protocol: "chat_completions", mode: "tools" });
  store.record(first, "context.prepared", "准备对话上下文");
  store.record(first, "model.request", "发送模型请求", { protocol: "chat_completions", attempt: 1, timeoutMs: 20000, payload: { model: "test-model", messages: [{ role: "user", content: "中文上下文" }] } }, { round: 1 });
  const previousSource = Object.getOwnPropertyDescriptor(globalThis, "EventSource");
  const sources = [];
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.listeners = new Map(); sources.push(this); }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    close() { this.closed = true; }
  };
  t.after(() => { if (previousSource) Object.defineProperty(globalThis, "EventSource", previousSource); else delete globalThis.EventSource; });
  const h = await harness(t, { url: "/traces", respond: async (url) => {
    if (url.startsWith("/api/conversations?")) return json({ ok: true, traces: store.list(), totalTokens: store.totalTokens, retention: { maxTraces: 50 } });
    if (url.startsWith("/api/conversations/")) return json({ ok: true, trace: store.get(url.split("/").at(-1)) });
  } });
  await h.router.start();
  assert.equal(sources[0].url, "/api/conversations/stream");
  assert.equal(h.document.querySelector("#traceTotalTokens").textContent, "0");
  assert.ok(h.document.querySelector("#traceMessage").textContent.includes("Player"));
  assert.equal(h.document.querySelector("#tracePage img"), null);
  const modelNode = h.document.querySelector('[data-stage="model"] button');
  const actionsNode = h.document.querySelector('[data-stage="actions"] button');
  const loop = h.document.querySelector("#traceFlowLoop");
  assert.equal(modelNode.getAttribute("aria-current"), "step");
  assert.equal(actionsNode.disabled, true);
  assert.equal(loop.hidden, true);
  modelNode.click();
  assert.match(h.document.querySelector(".trace-event.is-located pre").textContent, /中文上下文/u);
  h.document.querySelector("#traceExpand").click();
  assert.ok(h.document.querySelector(".trace-event pre"));
  const node = h.document.querySelector(".trace-event");
  store.record(first, "model.response", "收到模型响应", { text: "公开回复", toolCalls: [], usage: { total_tokens: 10 } }, { round: 1 });
  store.record(first, "agent.tool_started", "开始执行工具", {}, { round: 1 });
  store.record(first, "agent.tool_result", "工具执行失败", { error: "执行失败" }, { round: 1, level: "error" });
  store.record(first, "tool.feedback", "结果加入下一轮", { results: [] }, { round: 1 });
  await h.router.refresh();
  assert.equal(h.document.querySelector(".trace-event"), node, "new events must not replace expanded details");
  assert.equal(node.open, true);
  assert.equal(h.document.querySelector('[data-stage="model"] button'), modelNode);
  assert.equal(modelNode.hasAttribute("aria-current"), false);
  assert.equal(actionsNode.getAttribute("aria-current"), "step");
  assert.equal(loop.hidden, false);
  h.document.querySelector("#traceFlowFeedback").click();
  assert.match(h.document.querySelector(".trace-event.is-located .trace-event-type").textContent, /^tool\.feedback/u);
  store.finish(first, "warning", { reply: "公开回复" });
  await h.router.refresh();
  assert.equal(actionsNode.hasAttribute("aria-current"), false);
  assert.equal(h.document.querySelector('#traceFlowStatus').textContent, "部分失败");
  actionsNode.click();
  assert.match(h.document.querySelector(".trace-event.is-located .trace-event-type").textContent, /^agent\.tool_result/u);
  h.document.querySelector("#traceFollow").checked = true;
  const second = store.start({ userMessage: "第二条触发", model: "test-model", protocol: "responses", mode: "tools" });
  store.record(second, "model.response", "收到模型响应", { usage: { total_tokens: 1240 } });
  await h.router.refresh();
  assert.equal(h.document.querySelector("#traceMessage").textContent, "第二条触发");
  assert.equal(loop.hidden, true);
  assert.equal(actionsNode.disabled, true);
  assert.equal(h.document.querySelector("#traceTotalTokens").textContent, "1,250");
  h.document.querySelector(`[data-trace-id="${first}"]`).click();
  await until(() => h.document.querySelector("#traceMessage").textContent.includes("Player"));
  assert.equal(h.document.querySelector("#traceFollow").checked, false);
  assert.equal(h.location.search, `?trace=${first}`);
  assert.equal(h.document.querySelector("#traceTotalTokens").textContent, "1,250");
  store.finish(second, "error", { error: "model error" });
  await h.router.refresh();
  assert.ok(h.document.querySelector("#traceMessage").textContent.includes("Player"));
  await h.router.navigate("/chat");
  assert.equal(sources[0].closed, true);
});

test("已选追踪被淘汰后清空旧详情并转到最新记录", async (t) => {
  const store = new ConversationTraces({ maxTraces: 1 });
  const first = store.start({ userMessage: "较早记录", model: "old", protocol: "responses", mode: "tools" });
  store.finish(first, "success");
  const h = await harness(t, { url: `/traces?trace=${first}`, respond: async (url) => {
    if (url.startsWith("/api/conversations?")) return json({ ok: true, traces: store.list(), retention: { maxTraces: 1 } });
    if (url.startsWith("/api/conversations/")) {
      const trace = store.get(url.split("/").at(-1));
      return trace ? json({ ok: true, trace }) : json({ ok: false, error: "追踪已清理" }, 404);
    }
  } });
  await h.router.start();
  assert.equal(h.document.querySelector("#traceMessage").textContent, "较早记录");
  const newest = store.start({ userMessage: "最新记录", model: "new", protocol: "responses", mode: "tools" });
  await h.router.refresh();
  assert.equal(h.document.querySelector("#traceContent").hidden, true);
  assert.equal(h.document.querySelector("#traceTimeline").children.length, 0);
  await until(() => h.document.querySelector("#traceMessage").textContent === "最新记录");
  assert.equal(h.location.search, `?trace=${newest}`);
  assert.equal(h.document.querySelector(`[data-trace-id="${first}"]`), null);
  assert.ok(h.toasts.some((message) => message.includes("保留范围")));
  await h.router.navigate("/chat");
});

test("后端提供已知路由与模块，缺失资源及接口保持 404", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-routing-"));
  const traceStore = new ConversationTraces({ directory: path.join(directory, "traces") });
  const traceId = traceStore.start({ userMessage: "seed trace", model: "test-model" });
  traceStore.finish(traceId, "success", { reply: "seed reply" });
  await traceStore.flush();
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["ControlMe-dashboard.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CONTROLME_DASHBOARD_PORT: String(port), CONTROLME_DASHBOARD_HOST: "127.0.0.1", CONTROLME_REGISTRY_DIR: directory,
      CONTROLME_CONFIG_PATH: path.join(directory, "config.json"), CONTROLME_TASKS_PATH: path.join(directory, "tasks.json"),
      CONTROLME_KNOWLEDGE_PATH: path.join(directory, "knowledge.json"), CONTROLME_EXPERIENCE_PATH: path.join(directory, "experience.json"),
      CONTROLME_LOG_PATH: path.join(directory, "missing.log"), CONTROLME_TRACES_DIR: path.join(directory, "traces") },
  });
  t.after(async () => {
    if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; }
    await rm(directory, { recursive: true, force: true });
  });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(10000) });
  const get = (route, options) => fetch(`http://127.0.0.1:${port}${route}`, options);
  const duplicate = spawn(process.execPath, ["ControlMe-dashboard.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, CONTROLME_DASHBOARD_PORT: String(port), CONTROLME_DASHBOARD_HOST: "127.0.0.1" },
  });
  t.after(() => { if (duplicate.exitCode === null) duplicate.kill(); });
  let duplicateError = "";
  duplicate.stderr.setEncoding("utf8").on("data", (chunk) => { duplicateError += chunk; });
  const [duplicateExit] = await once(duplicate, "close", { signal: AbortSignal.timeout(5000) });
  assert.equal(duplicateExit, 1);
  assert.ok(duplicateError.includes(`端口 127.0.0.1:${port} 已被占用`));
  assert.doesNotMatch(duplicateError, /Unhandled 'error' event/u);
  for (const route of ["/", "/index.html", ...routes.flatMap((route) => [route.path, `${route.path}/?refresh=1`])]) {
    const response = await get(route);
    assert.equal(response.status, 200, route);
    assert.match(response.headers.get("content-type"), /text\/html.*utf-8/u);
    const html = await response.text();
    assert.match(html, /id="routeOutlet"/u);
    assert.doesNotMatch(html, /id="(settingsPanel|chatPanel|knowledgePanel)"/u);
  }
  for (const route of routes) {
    assert.equal((await get(`/pages/${route.page}.html`)).status, 200);
    const response = await get(`/pages/${route.page}.js`);
    assert.match(response.headers.get("content-type"), /javascript/u);
  }
  for (const route of ["/not-a-page", "/missing.js", "/pages/missing.html", "/api/missing"]) assert.equal((await get(route)).status, 404, route);
  assert.equal((await get("/settings", { method: "POST" })).status, 405);
  const head = await get("/chat", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.ok(Number(head.headers.get("content-length")) > 0);
  assert.equal((await get("/%2e%2e%2fpackage.json")).status, 403);
  const rejected = await get("/api/message", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: "unsafe\nmessage" }) });
  assert.equal(rejected.status, 400, "backend still validates actions independently of the frontend");
  const listed = await (await get("/api/conversations?limit=50")).json();
  assert.equal(listed.traces[0].id, traceId);
  assert.equal((await (await get(`/api/conversations/${traceId}`)).json()).trace.reply, "seed reply");
  for (const route of ["/api/conversations?limit=-1", "/api/conversations?limit=51", "/api/conversations?status=invalid", "/api/conversations/not-valid"]) assert.equal((await get(route)).status, 400, route);
  assert.equal((await get("/api/conversations/00000000-0000-0000-0000-000000000000")).status, 404);
  assert.equal((await get("/api/conversations", { method: "POST" })).status, 405);
  const stream = await get("/api/conversations/stream");
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get("content-type"), /text\/event-stream/u);
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: trace/u);
  await reader.cancel();
});
