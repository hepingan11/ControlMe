import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG } from "../src/core/auto-reply.mjs";

test("生产接口创建与切换模型预设，游戏提问返回当前模型，密钥不回显", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "mc-profile-api-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const replies = [];
  let modelRequests = 0;
  const mod = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk;
    if (req.url.startsWith("/v1/")) modelRequests++;
    else assert.equal(req.headers.authorization, "Bearer profile-api-mod-token");
    if (req.url === "/chat") replies.push(JSON.parse(raw).message);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ ok: true, connected: true, ...(req.url === "/voice" ? { voiceBridgeVersion: 2 } : {}) }));
  });
  mod.listen(0, "127.0.0.1"); await once(mod, "listening");
  t.after(async () => { mod.closeAllConnections(); await new Promise((resolve) => mod.close(resolve)); });
  const modPort = mod.address().port;
  const config = path.join(directory, "config.json");
  const log = path.join(directory, "game.log");
  await writeFile(config, JSON.stringify({ ...DEFAULT_CONFIG, enabled: true, windowId: "offline-window", model: "initial-model", apiKey: "initial-private-key", experienceLearningEnabled: false }), "utf8");
  await writeFile(log, "", "utf8");
  await writeFile(path.join(directory, "window.json"), JSON.stringify({ id: "profile-window", host: "127.0.0.1", port: modPort, token: "profile-api-mod-token" }), "utf8");
  const probe = createServer(); probe.listen(0, "127.0.0.1"); await once(probe, "listening");
  const port = probe.address().port; await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.execPath, ["ControlMe-dashboard.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, CONTROLME_DASHBOARD_PORT: String(port), CONTROLME_DASHBOARD_HOST: "127.0.0.1", CONTROLME_CONFIG_PATH: config, CONTROLME_REGISTRY_DIR: directory, CONTROLME_LOG_PATH: log,
      CONTROLME_TASKS_PATH: path.join(directory, "tasks.json"), CONTROLME_KNOWLEDGE_PATH: path.join(directory, "knowledge.json"), CONTROLME_EXPERIENCE_PATH: path.join(directory, "experiences.json"), CONTROLME_TRACES_DIR: path.join(directory, "traces") },
  });
  t.after(async () => { if (child.exitCode === null) { const exited = once(child, "exit"); child.kill(); await exited; } });
  await once(child.stdout, "data", { signal: AbortSignal.timeout(5000) });
  const api = async (route, method = "GET", body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, signal: AbortSignal.timeout(3000), ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const waitFor = async (read, check) => {
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) { const value = await read(); if (check(value)) return value; await new Promise((resolve) => setTimeout(resolve, 30)); }
    assert.fail("model profile API did not settle");
  };
  await waitFor(() => api("/api/status"), (value) => value.data.automation?.status?.lastEventAt);
  const endpoint = "/api/automation/model-profiles";
  assert.deepEqual((await api(endpoint)).data.profiles, []);
  const created = await api(endpoint, "POST", { name: "游戏对话模型", model: "active-route-model", baseUrl: `http://127.0.0.1:${modPort}/v1`, apiFormat: "responses", apiKey: "preset-private-api-key", temperature: 0.2, maxTokens: 128 });
  assert.equal(created.status, 200);
  const profile = created.data.config.modelProfiles[0];
  assert.equal(profile.apiKeySet, true);
  assert.equal(Object.hasOwn(profile, "apiKey"), false);
  assert.equal(created.data.config.model, "initial-model");
  const activated = await api(`${endpoint}/${profile.id}/activate`, "POST");
  assert.equal(activated.status, 200);
  assert.equal(activated.data.config.model, "active-route-model");
  assert.equal(activated.data.modelIdentity.profileId, profile.id);
  assert.equal(activated.data.config.activeModelProfileId, profile.id);
  for (const raw of [created.data, activated.data, (await api(endpoint)).data, (await api("/api/status")).data]) {
    assert.equal(JSON.stringify(raw).includes("preset-private-api-key"), false);
    assert.equal(JSON.stringify(raw).includes("initial-private-key"), false);
  }
  await appendFile(log, "[12:00:00] [Render thread/INFO]: [CHAT] <Player> @ControlMe what model are you using?\n", "utf8");
  await waitFor(async () => replies, (value) => value.length > 0);
  assert.ok(replies[0].includes("active-route-model"));
  assert.equal(modelRequests, 0, "the backend must identify its active configuration without asking the provider to guess");
  const conversations = await waitFor(() => api("/api/conversations"), (value) => value.data.traces?.[0]?.status === "success");
  const trace = (await api(`/api/conversations/${conversations.data.traces[0].id}`)).data.trace;
  assert.equal(trace.events.find((event) => event.type === "trigger.accepted").data.configuredWindowId, "offline-window");
  assert.equal(trace.windowId, "profile-window");
  assert.equal(trace.model, "active-route-model");
  assert.equal(trace.modelProfileId, profile.id);
  assert.ok(trace.events.some((event) => event.type === "model.identity"));
  assert.equal((await api(endpoint, "POST", { name: "bad", enabled: false })).status, 400);
  assert.equal((await api(`${endpoint}/invalid-id/activate`, "POST")).status, 400);
  assert.equal((await api(`${endpoint}/${profile.id}/activate`, "DELETE")).status, 405);
  assert.equal((await api("/api/automation/config", "PUT", { modelProfiles: [] })).status, 400);
  await api(`${endpoint}/${profile.id}`, "PUT", { name: "重命名后的预设", apiKey: "" });
  assert.equal(JSON.parse(await readFile(config, "utf8")).modelProfiles[0].apiKey, "preset-private-api-key");
  const deleted = await api(`${endpoint}/${profile.id}`, "DELETE");
  assert.equal(deleted.data.config.model, "active-route-model");
  assert.deepEqual(deleted.data.config.modelProfiles, []);
  assert.equal(deleted.data.config.activeModelProfileId, null);
  assert.equal(deleted.data.config.windowId, "offline-window");
  assert.equal((await api("/api/voice/status")).data.windowId, "profile-window");
  assert.equal((await api("/api/voice/status?windowId=offline-window")).status, 400);
  await writeFile(path.join(directory, "second-window.json"), JSON.stringify({ id: "second-window", host: "127.0.0.1", port: modPort, token: "profile-api-mod-token" }), "utf8");
  const ambiguous = await api("/api/voice/status");
  assert.equal(ambiguous.status, 400);
  assert.match(ambiguous.data.error, /检测到多个 Minecraft 窗口/u);
  assert.equal((await api("/api/automation/config", "PUT", { windowId: "second-window" })).status, 200);
  assert.equal((await api("/api/voice/status")).data.windowId, "second-window");
});
