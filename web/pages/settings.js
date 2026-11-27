import { createModelProfileControls } from "./model-profiles.js";

export function createPage(root, context) {
  const { state, showToast } = context;
  const $ = (selector) => root.querySelector(selector);
  let automationSaving = false;
  let aiCheckVersion = 0;
  const profiles = createModelProfileControls(root, {
    getAutomation: () => state.automation, onState: renderAutomation, showToast,
    isAutomationSaving: () => automationSaving,
    applyConnection: (config) => {
      renderModelFields(config);
      $("#aiApiKey").value = "";
      aiCheckVersion++;
      $("#aiCheckStatus").textContent = "";
      $("#aiCheckStatus").className = "";
      $("#aiCheckButton").disabled = false;
    },
  });

  function renderModelFields(config) {
    $("#aiBaseUrl").value = config.baseUrl ?? "";
    $("#aiApiFormat").value = config.apiFormat ?? "chat_completions";
    $("#aiModel").value = config.model ?? "";
    $("#aiTemperature").value = config.temperature ?? 0.7;
    $("#aiMaxTokens").value = config.maxTokens ?? 256;
  }
  function renderAutomationWindow(config, status) {
    const windowId = state.selectedWindowId;
    const window = state.windows.find((entry) => String(entry.id) === windowId);
    $("#automationWindowId").value = window ? `${window.title || "Minecraft"} #${windowId}` : "";
    const hint = $("#automationWindowHint");
    if (!window) hint.textContent = state.windows.length ? "请在顶部选择操作窗口" : "等待 Minecraft 窗口连接";
    else if (config?.enabled && status?.chatError) hint.textContent = status.chatError;
    else if (state.windows.length === 1) hint.textContent = "自动回复使用当前唯一在线窗口";
    else hint.textContent = windowId === (status?.chatWindowId ?? config?.windowId) ? "已同步到自动回复" : "尚未同步到自动回复，可在顶部应用当前窗口或保存本页设置";
  }

  function updateCommandPolicyFields() {
    const blacklistMode = $("#commandPolicyMode").value === "blacklist";
    $("#commandWhitelistField").hidden = blacklistMode;
    $("#commandBlacklistField").hidden = !blacklistMode;
  }

  function renderCommandPolicy(config) {
    $("#commandPolicyMode").value = config.commandPolicyMode ?? "whitelist";
    $("#commandWhitelist").value = (config.commandWhitelist ?? ["/tpa"]).join("\n");
    $("#commandBlacklist").value = (config.commandBlacklist ?? []).join("\n");
    updateCommandPolicyFields();
  }

  function readCommandList(selector) {
    return $(selector).value.split(/[\r\n,，]+/u).map((entry) => entry.trim()).filter(Boolean);
  }

  function renderAutomation(value) {
    renderAutomationWindow(value?.config, value?.status);
    if (!value || !value.config) return;
    state.automation = value;
    const config = value.config;
    profiles.render(value);
    if (!state.automationInitialized) {
      $("#automationEnabled").checked = Boolean(config.enabled);
      $("#experienceLearningEnabled").checked = config.experienceLearningEnabled !== false;
      $("#voiceReplyEnabled").checked = Boolean(config.voiceReplyEnabled);
      $("#triggerName").value = config.triggerName ?? "";
      renderModelFields(config);
      $("#executionMode").value = config.executionMode ?? "tools";
      renderCommandPolicy(config);
      $("#voiceProvider").value = config.voiceProvider ?? "openai";
      $("#voiceOutput").value = config.voiceOutput ?? "local";
      $("#voiceBaseUrl").value = config.voiceBaseUrl ?? "";
      $("#voiceModel").value = config.voiceModel ?? "";
      $("#voiceName").value = config.voice ?? "";
      $("#voiceLanguage").value = config.voiceLanguage ?? "zh-cn";
      $("#voiceRate").value = config.voiceRate ?? 0;
      $("#contextMessages").value = config.contextMessages ?? 16;
      $("#contextChars").value = config.contextChars ?? 6000;
      $("#aiSystemPrompt").value = config.systemPrompt ?? "";
      state.automationInitialized = true;
    }
    $("#automationState").textContent = config.enabled ? "已启用" : "未启用";
    $("#apiKeyHint").textContent = config.apiKeySet ? "（已保存，留空保持不变）" : "（未设置）";
    $("#voiceApiKeyHint").textContent = config.voiceApiKeySet ? "（已保存，留空保持不变）" : "（未设置）";
    updateVoiceProviderFields();
    const status = value.status ?? {};
    $("#automationMonitor").textContent = status.lastError
      ? `错误：${status.lastError}`
      : `已处理 ${status.processed ?? 0} 条聊天，已回复 ${status.replied ?? 0} 条${status.lastSkills?.length ? `，最近技能 ${status.lastSkills.join("、")}` : ""}${status.lastReplyAt ? `，最近回复 ${status.lastReplyAt}` : ""}${config.voiceReplyEnabled ? `，语音完成 ${status.voicePlayed ?? 0} 条` : ""}${status.lastVoiceError ? `，语音错误：${status.lastVoiceError}` : ""}`;
  }

  async function checkAiConnection() {
    const version = ++aiCheckVersion;
    const button = $("#aiCheckButton");
    const status = $("#aiCheckStatus");
    button.disabled = true;
    status.textContent = "正在检测 AI 接口…";
    const payload = {
      baseUrl: $("#aiBaseUrl").value,
      apiFormat: $("#aiApiFormat").value,
      executionMode: $("#executionMode").value,
      model: $("#aiModel").value,
      temperature: Number($("#aiTemperature").value),
      maxTokens: Number($("#aiMaxTokens").value),
    };
    const apiKey = $("#aiApiKey").value;
    if (apiKey) payload.apiKey = apiKey;
    try {
      const response = await fetch("/api/automation/check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        cache: "no-store",
      });
      const result = await response.json();
      if (version !== aiCheckVersion) return;
      if (!response.ok) throw new Error(result.error || "AI 接口检测失败");
      const endpointDetail = result.endpoint ? ` \u00b7 ${result.endpoint}` : "";
      if (result.available) {
        status.textContent = `可用 · ${result.protocol} · HTTP ${result.httpStatus} · ${result.latencyMs} ms${endpointDetail}`;
        status.className = "status-success";
      } else {
        const responseDetail = result.contentType ? ` \u00b7 ${result.contentType}` : "";
        status.textContent = `不可用 · ${result.error || "未收到有效回复"}${Number.isFinite(result.latencyMs) ? ` \u00b7 ${result.latencyMs} ms` : ""}${responseDetail}${endpointDetail}`;
        status.className = "status-error";
      }
    } catch (error) {
      if (version !== aiCheckVersion) return;
      status.textContent = `检测失败 · ${error.message}`;
      status.className = "status-error";
    } finally {
      if (version === aiCheckVersion) button.disabled = false;
    }
  }

  async function checkVoiceConnection() {
    const monitor = $("#voiceMonitor");
    const windowId = state.selectedWindowId;
    if (!windowId) {
      monitor.textContent = state.windows.length ? "请在顶部选择操作窗口" : "未检测到 Minecraft 窗口";
      return;
    }
    const button = $("#voiceCheckButton");
    button.disabled = true;
    monitor.textContent = "正在检查语音连接…";
    try {
      const response = await fetch(`/api/voice/status?windowId=${encodeURIComponent(windowId)}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || "语音检查失败");
      const voice = result.voice;
      monitor.textContent = `窗口 #${result.windowId}：${voice.microphoneReady ? `附近语音已就绪，距离 ${voice.distance} 格` : voice.microphoneError || "麦克风上行未就绪"}。最近发送：${voice.state}${voice.lastError ? `，${voice.lastError}` : ""}。模拟麦克风由附近另一位玩家收听，发送者默认没有回放。`;
    } catch (error) {
      monitor.textContent = error.message;
    } finally { button.disabled = false; }
  }

  function updateVoiceProviderFields(event) {
    const provider = $("#voiceProvider")?.value;
    const voice = $("#voiceName");
    const base = $("#voiceBaseUrl");
    const model = $("#voiceModel");
    if (!provider || !voice) return;
    if (event?.type === "change") {
      voice.value = provider === "qwen" ? "Cherry" : provider === "voicerss" ? "Luli" : "alloy";
      model.value = provider === "qwen" ? "qwen3-tts-flash-realtime" : "gpt-4o-mini-tts";
      base.value = "";
    }
    const qwen = provider === "qwen";
    $("#voiceBaseUrlHint").textContent = qwen ? "留空使用千问官方 WebSocket 地址" : "留空使用 AI Base URL";
    base.placeholder = qwen ? "wss://cn-beijing.maas.qianwenaiapi.com/api-ws/v1/realtime" : "留空则使用上面的 Base URL";
    model.placeholder = qwen ? "qwen3-tts-flash-realtime" : "gpt-4o-mini-tts";
    voice.placeholder = qwen ? "Cherry / Serena / Ethan" : provider === "voicerss" ? "Luli" : "alloy";
    $("#voiceApiKey").placeholder = qwen ? "填写千问平台 API Key，留空保留已保存的 Key" : "选择 VoiceRSS 时填写，留空保留已保存的 Key";
    $("#voiceApiKey").disabled = provider === "openai";
    $("#voiceLanguage").disabled = provider === "openai";
    $("#voiceRate").disabled = provider === "openai";
    if (provider === "voicerss") {
      if (!voice.value || voice.value === "alloy") voice.value = "Luli";
      if (base) base.disabled = true;
      if (model) model.disabled = true;
    } else {
      if (voice.value === "Luli" || voice.value === "Shu" || voice.value === "Chow") voice.value = "alloy";
      if (base) base.disabled = false;
      if (model) model.disabled = false;
    }
  }

  async function saveAutomation(event) {
    event.preventDefault();
    if (automationSaving || profiles.isBusy()) { showToast("正在保存配置，请稍后再试"); return; }
    automationSaving = true;
    profiles.updateButtons();
    const payload = {
      enabled: $("#automationEnabled").checked,
      experienceLearningEnabled: $("#experienceLearningEnabled").checked,
      voiceReplyEnabled: $("#voiceReplyEnabled").checked,
      triggerName: $("#triggerName").value,
      ...(state.selectedWindowId ? { windowId: state.selectedWindowId } : {}),
      baseUrl: $("#aiBaseUrl").value,
      apiFormat: $("#aiApiFormat").value,
      executionMode: $("#executionMode").value,
      model: $("#aiModel").value,
      voiceProvider: $("#voiceProvider").value,
      voiceOutput: $("#voiceOutput").value,
      voiceBaseUrl: $("#voiceBaseUrl").value,
      voiceLanguage: $("#voiceLanguage").value,
      voiceRate: Number($("#voiceRate").value),
      voiceModel: $("#voiceModel").value,
      voice: $("#voiceName").value,
      temperature: Number($("#aiTemperature").value),
      maxTokens: Number($("#aiMaxTokens").value),
      contextMessages: Number($("#contextMessages").value),
      contextChars: Number($("#contextChars").value),
      systemPrompt: $("#aiSystemPrompt").value,
      commandPolicyMode: $("#commandPolicyMode").value,
      commandWhitelist: readCommandList("#commandWhitelist"),
      commandBlacklist: readCommandList("#commandBlacklist"),
    };
    const apiKey = $("#aiApiKey").value;
    if (apiKey) payload.apiKey = apiKey;
    const voiceApiKey = $("#voiceApiKey").value;
    if (voiceApiKey) payload.voiceApiKey = voiceApiKey;
    const status = $("#automationSaveStatus");
    const commandFields = root.querySelectorAll("#commandPolicyMode, #commandWhitelist, #commandBlacklist");
    commandFields.forEach((field) => { field.disabled = true; });
    status.textContent = "保存中...";
    try {
      const response = await fetch("/api/automation/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || "保存失败");
      $("#aiApiKey").value = "";
      $("#voiceApiKey").value = "";
      renderCommandPolicy(result.config);
      renderAutomation(result);
      status.textContent = "已保存";
      showToast("自动回复设置已保存");
    } catch (error) {
      status.textContent = error.message || "保存失败";
      showToast(status.textContent);
    } finally {
      commandFields.forEach((field) => { field.disabled = false; });
      automationSaving = false;
      profiles.updateButtons();
    }
  }

  $("#automationForm").addEventListener("submit", saveAutomation);
  $("#commandPolicyMode").addEventListener("change", updateCommandPolicyFields);
  $("#aiCheckButton").addEventListener("click", checkAiConnection);
  $("#voiceProvider").addEventListener("change", updateVoiceProviderFields);
  $("#voiceCheckButton").addEventListener("click", checkVoiceConnection);
  return { refresh: () => renderAutomation(state.automation) };
}
