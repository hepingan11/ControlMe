export function createPage(root, { state, escapeHtml, navigate, refreshStatus }) {
  const $ = (selector) => root.querySelector(selector);
  $("#heroChatButton").addEventListener("click", () => navigate("/chat", { focusChat: true }));
  root.querySelector('[data-action="chat"]').addEventListener("click", () => navigate("/chat", { focusChat: true }));
  root.querySelector('[data-action="refresh"]').addEventListener("click", async () => { await refreshStatus(); await refresh(); });
  let loading = false;
  async function refresh() {
    const status = state.status;
    const config = state.automation?.config;
    $("#windowCount").textContent = String(state.windows.length).padStart(2, "0");
    $("#runtimeStatus").textContent = !status ? "服务离线" : state.windows.length ? "运行中" : "待连接";
    $("#logStatus").textContent = status?.logAvailable ? "日志可读取" : "等待游戏日志";
    $("#overviewAutomation").textContent = !config ? "—" : config.enabled ? "已启用" : "未启用";
    $("#overviewModel").textContent = config?.model || "等待配置同步";
    $("#workspaceSummary").textContent = !status ? "控制台服务暂不可用，请检查服务后刷新。" : `${status.knowledgeBase?.total ?? 0} 条知识 · ${status.experiences?.total ?? 0} 条经验。任务控制请进入自动化，模型与语音配置请进入设置。`;
    if (loading) return;
    loading = true;
    try {
      const response = await fetch("/api/chat?limit=20", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "聊天读取失败");
      $("#messageCount").textContent = String(data.messages.length).padStart(2, "0");
      $("#recentChat").innerHTML = data.messages.slice(-4).map((message) => `<div class="overview-message"><time>${escapeHtml(message.time ?? "刚刚")}</time><p>${escapeHtml(message.text ?? "")}</p></div>`).join("") || '<div class="loading-state">暂无聊天记录</div>';
    } catch (error) {
      $("#messageCount").textContent = "—";
      $("#recentChat").innerHTML = `<div class="loading-state">${escapeHtml(error.message)}</div>`;
    } finally { loading = false; }
  }
  return { refresh };
}
