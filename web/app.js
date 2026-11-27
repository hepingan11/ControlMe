import { createRouter } from "./router.js";

const state = {
  messages: [], windows: [], selectedWindowId: null, status: null,
  automationInitialized: false, automation: null, knowledgeEntries: [],
  experiences: [], selectedExperienceIds: new Set(), mining: null, follow: null,
};
const $ = (selector) => document.querySelector(selector);
let windowBindingPending = false;

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2800);
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "'": "&#39;", '"': "&quot;" }[char]));
}

function savedWindowId() {
  try {
    const current = localStorage.getItem("controlme-window-id");
    if (current !== null) return current;
    const previous = localStorage.getItem("minecraft-ai-window-id");
    if (previous) saveWindowId(previous);
    return previous;
  } catch { return null; }
}

function saveWindowId(id) {
  try {
    if (id) localStorage.setItem("controlme-window-id", id);
    else localStorage.removeItem("controlme-window-id");
    localStorage.removeItem("minecraft-ai-window-id");
  } catch { /* The current session still works when storage is unavailable. */ }
}

function renderWindowSelector(windows) {
  state.windows = Array.isArray(windows) ? windows : [];
  const select = $("#windowSelect");
  const previous = state.selectedWindowId || savedWindowId();
  const ids = state.windows.map((window) => String(window.id));
  state.selectedWindowId = ids.length === 1 ? ids[0] : ids.includes(previous) ? previous : null;
  select.replaceChildren(new Option("请选择窗口", ""), ...state.windows.map((window) => new Option(`${window.title || "Minecraft"} · #${window.id}`, String(window.id))));
  select.value = state.selectedWindowId ?? "";
  $("#windowSelector").hidden = state.windows.length < 2;
}

function renderConnection() {
  const status = state.status;
  const ready = Boolean(status?.ok && !status.windowError && (status.directApiAvailable ?? status.bridgeAvailable) && state.windows.length);
  $("#connectionChip").classList.toggle("offline", !ready);
  const applyButton = $("#applyAutomationWindow");
  const automation = state.automation;
  const chatError = automation?.config?.enabled ? automation.status?.chatError : null;
  const automationWindow = automation?.status?.chatWindowId ?? automation?.config?.windowId;
  const canRebind = state.selectedWindowId && state.selectedWindowId !== automationWindow
    && (state.windows.length > 1 || (chatError && !automation.status.chatWindowId));
  applyButton.hidden = !windowBindingPending && !canRebind;
  applyButton.disabled = windowBindingPending;
  applyButton.textContent = windowBindingPending ? "正在同步自动回复窗口…" : "将当前窗口用于自动回复";
  $("#windowSelect").disabled = windowBindingPending;
  $("#sidebarConnection").textContent = ready ? "Mod API 已连接" : "Mod API 未连接";
  $("#connectionText").textContent = !status ? "控制台服务不可用" : status.windowError ? "Mod API 不可用" : !ready ? "等待 Minecraft Mod" : state.windows.length > 1 && !state.selectedWindowId ? `检测到 ${state.windows.length} 个窗口，请选择` : `Minecraft 已连接${state.windows.length > 1 ? ` · #${state.selectedWindowId}` : ""}${chatError ? " · 自动回复未监听" : ""}`;
}

let statusRequest;
function refreshStatus() {
  if (statusRequest) return statusRequest;
  statusRequest = (async () => {
    try {
      const response = await fetch("/api/status", { cache: "no-store" });
      const status = await response.json();
      if (!response.ok || !status.ok) throw new Error(status.error || "状态读取失败");
      state.status = status;
      state.automation = status.automation;
      renderWindowSelector(status.windows);
    } catch {
      state.status = null;
      state.automation = null;
      renderWindowSelector([]);
    } finally {
      renderConnection();
      statusRequest = undefined;
    }
  })();
  return statusRequest;
}

const router = createRouter({ state, showToast, escapeHtml, refreshStatus, navigate: (...args) => router.navigate(...args) });
async function bindAutomationWindow(windowId) {
  if (!windowId || windowBindingPending) return;
  windowBindingPending = true;
  renderConnection();
  try {
    const response = await fetch("/api/automation/config", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ windowId }),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) throw new Error(result.error || "保存失败");
    await statusRequest;
    if (state.status) state.status.automation = result;
    state.automation = result;
    showToast("操作窗口已同步到自动回复");
  } catch (error) {
    showToast("自动回复窗口同步失败：" + error.message);
  } finally {
    windowBindingPending = false;
    renderConnection();
    void router.refresh();
  }
}

$("#applyAutomationWindow").addEventListener("click", () => void bindAutomationWindow(state.selectedWindowId));
$("#windowSelect").addEventListener("change", (event) => {
  state.selectedWindowId = event.target.value || null;
  saveWindowId(state.selectedWindowId);
  renderConnection();
  if (state.selectedWindowId && state.selectedWindowId !== state.status?.automation?.config?.windowId) {
    void bindAutomationWindow(state.selectedWindowId);
  } else {
    void router.refresh();
  }
});
$("#refreshButton").addEventListener("click", () => {
  void router.refresh();
  showToast("正在同步当前页面数据");
});
$("#openChatButton").addEventListener("click", () => void router.navigate("/chat", { focusChat: true }));
void router.start();
// Recursive scheduling prevents overlapping polls when the Mod API responds slowly.
async function poll() {
  try { if (!document.hidden) await router.refresh({ polling: true }); }
  finally { window.setTimeout(poll, 3000); }
}
window.setTimeout(poll, 3000);
