export function createPage(root, context) {
  const { state, showToast } = context;
  const $ = (selector) => root.querySelector(selector);
  function renderMiningStatus(data) {
    state.mining = data?.result?.mining ?? null;
    const status = data?.result?.status ?? "idle";
    const stateLabel = ({ idle: "空闲", running: "运行中", equipping: "切换镐子中", moving: "靠近目标", breaking: "挖掘中", waiting_target: "等待目标", completed: "已完成", timeout: "已超时", stopped: "已停止", safety_stop: "安全停止", inventory_full: "背包已满", limit_reached: "达到上限", error: "错误" })[status] ?? status;
    const stateNode = $("#miningState");
    const monitor = $("#miningMonitor");
    if (stateNode) stateNode.textContent = stateLabel;
    if (monitor) monitor.textContent = data?.result?.mining ? JSON.stringify(data.result.mining, null, 2) : `状态：${stateLabel}`;
  }

  async function loadMiningStatus() {
    const windowId = state.selectedWindowId;
    if (!windowId || !$("#miningPanel")) return;
    try {
      const response = await fetch(`/api/skills/minecraft_mining?windowId=${encodeURIComponent(windowId)}`, { cache: "no-store" });
      const data = await response.json();
      if (windowId !== state.selectedWindowId) return;
      if (response.ok && data.ok) renderMiningStatus(data);
    } catch { /* backend status remains authoritative */ }
  }

  async function startMining(event) {
    event.preventDefault();
    if (!state.selectedWindowId) return showToast("请先选择 Minecraft 窗口");
    const payload = {
      windowId: state.selectedWindowId,
      strategy: $("#miningStrategy").value,
      targetBlocks: $("#miningTargets").value.split(",").map((item) => item.trim()).filter(Boolean),
      quantity: Number($("#miningQuantity").value),
      maxMinutes: Number($("#miningMinutes").value),
      maxBlocks: Number($("#miningMaxBlocks").value),
      returnWhenFull: $("#miningReturnWhenFull").checked,
    };
    $("#miningStartButton").disabled = true;
    try {
      const response = await fetch("/api/skills/minecraft_mining", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "挖矿任务启动失败");
      renderMiningStatus(data);
      showToast("挖矿任务已启动");
    } catch (error) { showToast(error.message); }
    finally { $("#miningStartButton").disabled = false; }
  }

  async function stopMining() {
    if (!state.selectedWindowId) return showToast("请先选择 Minecraft 窗口");
    try {
      const response = await fetch("/api/skills/minecraft_mining/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ windowId: state.selectedWindowId }) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "挖矿任务停止失败");
      renderMiningStatus(data);
      showToast("挖矿任务已停止");
    } catch (error) { showToast(error.message); }
  }

  function renderFollowStatus(data) {
    state.follow = data?.result?.follow ?? null;
    const status = data?.result?.status ?? "idle";
    const labels = { idle: "空闲", following: "跟随中", holding: "保持距离", pathfinding: "寻找路线", paused: "已暂停", stopped: "已停止", target_lost: "目标丢失", stuck: "已卡住", safety_stop: "安全停止", timeout: "已超时", error: "错误" };
    const stateNode = $("#followState");
    const monitor = $("#followMonitor");
    const button = $("#followSafetyButton");
    if (stateNode) stateNode.textContent = labels[status] ?? status;
    if (monitor) monitor.textContent = data?.result?.follow ? JSON.stringify(data.result.follow, null, 2) : `状态：${labels[status] ?? status}`;
    if (button) {
      const unsafe = Boolean(data?.result?.follow?.ignoreSafety ?? data?.result?.ignoreSafety);
      button.textContent = unsafe ? "恢复安全模式" : "启用";
      button.dataset.ignoreSafety = unsafe ? "false" : "true";
      button.classList.toggle("danger-mode", unsafe);
    }
  }

  async function loadFollowStatus() {
    const windowId = state.selectedWindowId;
    if (!windowId || !$("#followPanel")) return;
    try {
      const response = await fetch(`/api/skills/minecraft_follow?windowId=${encodeURIComponent(windowId)}`, { cache: "no-store" });
      const data = await response.json();
      if (windowId !== state.selectedWindowId) return;
      if (response.ok && data.ok) renderFollowStatus(data);
    } catch { /* backend remains authoritative */ }
  }

  async function toggleFollowSafety() {
    if (!state.selectedWindowId) return showToast("请先选择 Minecraft 窗口");
    const ignoreSafety = $("#followSafetyButton").dataset.ignoreSafety === "true";
    try {
      const response = await fetch("/api/skills/minecraft_follow/safety", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ windowId: state.selectedWindowId, ignoreSafety }) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "安全行走模式切换失败");
      renderFollowStatus(data);
      showToast(ignoreSafety ? "已启用无视周围安全行走" : "已恢复安全行走模式");
    } catch (error) { showToast(error.message); }
  }

  async function stopFollow() {
    if (!state.selectedWindowId) return showToast("请先选择 Minecraft 窗口");
    try {
      const response = await fetch("/api/skills/minecraft_follow/stop", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ windowId: state.selectedWindowId }) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "跟随任务停止失败");
      renderFollowStatus(data); showToast("跟随任务已停止");
    } catch (error) { showToast(error.message); }
  }

  $("#miningForm").addEventListener("submit", startMining);
  $("#miningStopButton").addEventListener("click", stopMining);
  $("#followSafetyButton").addEventListener("click", toggleFollowSafety);
  $("#followRefreshButton").addEventListener("click", loadFollowStatus);
  $("#followStopButton").addEventListener("click", stopFollow);
  return { refresh: async () => {
    const config = state.automation?.config ?? {};
    const status = state.automation?.status ?? {};
    $("#automationSummary").textContent = `${config.enabled ? "自动回复已启用" : "自动回复未启用"} · 触发名称 @${config.triggerName || "未配置"} · 已回复 ${status.replied ?? 0} 条${status.lastError ? ` · 错误：${status.lastError}` : ""}`;
    if (!state.selectedWindowId) {
      renderMiningStatus({ result: { status: "idle" } });
      renderFollowStatus({ result: { status: "idle" } });
      $("#miningMonitor").textContent = $("#followMonitor").textContent = "请先连接并选择 Minecraft 窗口";
      return;
    }
    await Promise.all([loadMiningStatus(), loadFollowStatus()]);
  } };
}
