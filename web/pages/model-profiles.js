export function createModelProfileControls(root, { getAutomation, onState, applyConnection, isAutomationSaving, showToast }) {
  const $ = (selector) => root.querySelector(selector);
  let editingId = null;
  let selectedId = null;
  let busy = false;

  function updateButtons() {
    const disabled = busy || isAutomationSaving();
    const selected = $("#modelProfileSelect").value;
    $("#modelProfileSelect").disabled = disabled;
    for (const id of ["activateModelProfileButton", "editModelProfileButton", "deleteModelProfileButton"]) $("#" + id).disabled = disabled || !selected;
    for (const id of ["newModelProfileButton", "saveModelProfileButton", "cancelModelProfileButton"]) $("#" + id).disabled = disabled;
  }

  function render(value) {
    const config = value?.config;
    if (!config) return;
    const profiles = config.modelProfiles || [];
    const select = $("#modelProfileSelect");
    select.replaceChildren();
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = profiles.length ? "选择已保存的预设" : "尚无预设，请先保存当前模型";
    select.appendChild(placeholder);
    for (const profile of profiles) {
      const option = document.createElement("option");
      option.value = profile.id;
      option.textContent = `${profile.id === config.activeModelProfileId ? "当前 · " : ""}${profile.name} · ${profile.model}`;
      select.appendChild(option);
    }
    if (selectedId === null) selectedId = config.activeModelProfileId || "";
    if (!profiles.some((profile) => profile.id === selectedId)) selectedId = "";
    select.value = selectedId;
    const active = profiles.find((profile) => profile.id === config.activeModelProfileId);
    $("#activeModelProfile").textContent = `当前：${active?.name || "自定义配置"} · ${config.model}`;
    updateButtons();
  }

  function closeEditor() {
    editingId = null;
    $("#modelProfileForm").hidden = true;
    $("#modelProfileApiKey").value = "";
    $("#modelProfileClearKey").checked = false;
  }

  function openEditor(profile = null) {
    editingId = profile?.id || null;
    $("#modelProfileEditorTitle").textContent = profile ? "编辑模型预设" : "新增模型预设";
    $("#modelProfileName").value = profile?.name || "";
    for (const [target, source, key] of [
      ["modelProfileModel", "aiModel", "model"], ["modelProfileBaseUrl", "aiBaseUrl", "baseUrl"],
      ["modelProfileApiFormat", "aiApiFormat", "apiFormat"], ["modelProfileTemperature", "aiTemperature", "temperature"],
      ["modelProfileMaxTokens", "aiMaxTokens", "maxTokens"],
    ]) $("#" + target).value = profile ? profile[key] : $("#" + source).value;
    $("#modelProfileApiKey").value = profile ? "" : $("#aiApiKey").value;
    $("#modelProfileClearKey").checked = false;
    $("#modelProfileKeyHint").textContent = profile ? profile.apiKeySet ? "留空保留该预设已保存的 Key" : "该预设尚未保存 Key" : "留空复制当前生效配置的 Key，不会回显明文";
    $("#modelProfileForm").hidden = false;
    $("#modelProfileName").focus();
  }

  async function mutate(path, method, body) {
    if (busy || isAutomationSaving()) return;
    busy = true;
    updateButtons();
    $("#modelProfileStatus").textContent = "正在处理模型预设…";
    try {
      const response = await fetch(path, { method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}) });
      const value = await response.json();
      if (!response.ok || !value.ok) throw new Error(value.error || "模型预设操作失败");
      return value;
    } catch (error) {
      $("#modelProfileStatus").textContent = error.message;
      showToast(error.message);
    } finally { busy = false; updateButtons(); }
  }

  $("#modelProfileSelect").addEventListener("change", () => { selectedId = $("#modelProfileSelect").value; updateButtons(); });
  $("#newModelProfileButton").addEventListener("click", () => openEditor());
  $("#editModelProfileButton").addEventListener("click", () => {
    const profile = getAutomation()?.config?.modelProfiles?.find((entry) => entry.id === $("#modelProfileSelect").value);
    if (profile) openEditor(profile);
  });
  $("#cancelModelProfileButton").addEventListener("click", closeEditor);
  $("#modelProfileForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const id = editingId;
    const payload = { name: $("#modelProfileName").value, model: $("#modelProfileModel").value, baseUrl: $("#modelProfileBaseUrl").value, apiFormat: $("#modelProfileApiFormat").value, temperature: Number($("#modelProfileTemperature").value), maxTokens: Number($("#modelProfileMaxTokens").value) };
    if ($("#modelProfileApiKey").value) payload.apiKey = $("#modelProfileApiKey").value;
    if ($("#modelProfileClearKey").checked) payload.clearApiKey = true;
    const value = await mutate(`/api/automation/model-profiles${id ? `/${encodeURIComponent(id)}` : ""}`, id ? "PUT" : "POST", payload);
    if (!value) return;
    selectedId = value.config.modelProfiles.find((profile) => profile.name === payload.name.trim())?.id || id || "";
    onState(value);
    closeEditor();
    $("#modelProfileStatus").textContent = "预设已保存，当前模型未切换。";
  });
  $("#activateModelProfileButton").addEventListener("click", async () => {
    const id = $("#modelProfileSelect").value;
    if (!id) return;
    const value = await mutate(`/api/automation/model-profiles/${encodeURIComponent(id)}/activate`, "POST");
    if (!value) return;
    applyConnection(value.config);
    onState(value);
    $("#modelProfileStatus").textContent = `已切换为 ${value.config.model}，从下一次对话起生效。`;
    showToast("模型预设已切换");
  });
  $("#deleteModelProfileButton").addEventListener("click", async () => {
    const id = $("#modelProfileSelect").value;
    if (!id || !window.confirm("确定删除这个模型预设？当前生效的模型参数将保留。")) return;
    const value = await mutate(`/api/automation/model-profiles/${encodeURIComponent(id)}`, "DELETE");
    if (!value) return;
    if (editingId === id) closeEditor();
    selectedId = null;
    onState(value);
    $("#modelProfileStatus").textContent = "预设已删除，当前模型参数保持不变。";
  });
  return { render, updateButtons, isBusy: () => busy };
}
