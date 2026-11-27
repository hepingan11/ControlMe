import { createTraceFlow } from "./trace-flow.js";

const labels = { running: "进行中", success: "已完成", warning: "部分失败", error: "失败", skipped: "已跳过", interrupted: "已中断" };
const duration = (ms) => ms < 1000 ? `${Math.max(0, ms)} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} 分 ${Math.floor(ms % 60_000 / 1000)} 秒`;
const time = (value) => new Date(value).toLocaleTimeString("zh-CN", { hour12: false });

export function createPage(root, { state, escapeHtml, showToast }) {
  const $ = (selector) => root.querySelector(selector);
  let traces = [];
  let selectedId = new URLSearchParams(location.search).get("trace");
  let detail;
  let renderedId;
  let renderedSequence = 0;
  let lastRound = null;
  let expandAll = false;
  let active = false;
  let generation = 0;
  let refreshing;
  let queued = false;
  let stream;
  let schedule;
  let controller;
  const detailLoaders = new WeakMap();
  const renderFlow = createTraceFlow(root, { duration, revealEvent });
  if (selectedId) $("#traceFollow").checked = false;

  function connection(text) { $("#traceConnection").textContent = text; }

  function showEmpty(title, message) {
    $("#traceContent").hidden = true;
    $("#traceEmpty").hidden = false;
    $("#traceEmpty h3").textContent = title;
    $("#traceEmpty p").textContent = message;
  }

  function scheduleRefresh() {
    if (!active || schedule) return;
    schedule = setTimeout(() => { schedule = null; void refresh(); }, 120);
  }

  function openStream() {
    if (stream || typeof EventSource === "undefined") return;
    stream = new EventSource("/api/conversations/stream");
    stream.addEventListener("open", () => connection("实时追踪已连接"));
    stream.addEventListener("trace", scheduleRefresh);
    stream.addEventListener("error", () => connection("实时连接正在重连，当前使用定时刷新"));
  }

  function renderList() {
    const query = $("#traceSearch").value.trim().toLocaleLowerCase();
    const status = $("#traceStatus").value;
    const filtered = traces.filter((trace) => (!status || trace.status === status) && (!query || `${trace.userMessage} ${trace.sender} ${trace.model} ${trace.windowId || ""}`.toLocaleLowerCase().includes(query)));
    $("#traceCount").textContent = `${filtered.length} / ${traces.length}`;
    const list = $("#traceList");
    const scrollTop = list.scrollTop;
    list.innerHTML = filtered.map((trace) => `<button type="button" class="trace-list-item ${trace.id === selectedId ? "selected" : ""}" data-trace-id="${escapeHtml(trace.id)}" aria-pressed="${trace.id === selectedId}"><span class="trace-list-meta"><span class="trace-badge ${escapeHtml(trace.status)}">${labels[trace.status] || escapeHtml(trace.status)}</span><time>${escapeHtml(time(trace.startedAt))}</time></span><strong>${escapeHtml(trace.userMessage || "未命名触发")}</strong><small>${escapeHtml(trace.model || "—")} · ${trace.rounds || 0} 轮 · ${trace.eventCount || 0} 个事件</small><span class="trace-list-stage">${escapeHtml(trace.reason || trace.stage || "等待执行")}</span></button>`).join("") || '<div class="loading-state">没有匹配的触发记录</div>';
    list.scrollTop = scrollTop;
  }

  function eventSummary(event) {
    const data = event.data || {};
    if (data.truncated) return "本事件的诊断副本达到容量上限，展开查看截断说明";
    if (event.type === "model.request") return `${data.protocol} · ${data.payload?.model || ""} · 第 ${data.attempt} 次请求 · 超时 ${data.timeoutMs / 1000}s`;
    if (event.type === "model.response") return `HTTP ${data.httpStatus} · ${duration(data.durationMs || 0)} · ${data.toolCalls?.length || 0} 个工具调用${data.text ? ` · ${data.text}` : ""}`;
    if (data.error || data.executionError || data.result?.executionError) return data.error || data.executionError || data.result.executionError;
    if (data.name || data.op || data.skill) return `${data.name || data.op || data.skill}${data.durationMs != null ? ` · ${duration(data.durationMs)}` : ""}${data.cancelled ? " · 已取消" : ""}`;
    if (data.reply) return data.reply;
    if (data.command?.op) return `${data.command.op}${data.result?.branch ? ` · ${data.result.branch}` : ""}`;
    if (event.type === "context.prepared") return `历史上限 ${data.historyLimits?.messages} 条 / ${data.historyLimits?.chars} 字符 · ${data.knowledgeContext ? "已匹配知识" : "未匹配知识"} · ${data.experienceContext ? "已匹配经验" : "未匹配经验"}`;
    return data.reason || data.note || data.windowId || "展开查看后端记录的结构化细节";
  }

  function revealEvent(sequence) {
    if (!Number.isSafeInteger(sequence)) return;
    const node = $(`#traceTimeline [data-sequence="${sequence}"]`);
    if (!node) return;
    node.open = true;
    detailLoaders.get(node)?.();
    $(".trace-event.is-located")?.classList.remove("is-located");
    node.classList.add("is-located");
    node.querySelector("summary").focus({ preventScroll: true });
    const reducedMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    node.scrollIntoView?.({ behavior: reducedMotion ? "instant" : "smooth", block: "start" });
  }

  function renderDetail() {
    if (!detail) return;
    $("#traceEmpty").hidden = true;
    $("#traceContent").hidden = false;
    $("#traceIdentity").textContent = `${time(detail.startedAt)} · ${detail.protocol} · ${detail.mode} · #${detail.id.slice(0, 8)}`;
    $("#traceMessage").textContent = detail.userMessage || "对话触发";
    $("#traceBadge").textContent = labels[detail.status] || detail.status;
    $("#traceBadge").className = `trace-badge ${detail.status}`;
    $("#traceMetrics").innerHTML = [
      ["耗时", duration((detail.finishedAt ?? Date.now()) - detail.startedAt)],
      ["模型轮次", detail.rounds || 0], ["执行工具 / 技能", detail.toolCalls || 0],
      ["Token 用量", detail.usage?.total ? `${detail.usage.total}（入 ${detail.usage.input} / 出 ${detail.usage.output}）` : "接口未返回或尚未完成"],
    ].map(([name, value]) => `<div><span>${escapeHtml(name)}</span><strong>${escapeHtml(value)}</strong></div>`).join("");
    $("#traceOutcome").textContent = detail.error ? `错误 / 警告：${detail.error}` : detail.reply ? `最终回复：${detail.reply}` : detail.reason || `当前阶段：${detail.stage || "等待执行"}`;
    $("#traceStage").textContent = `${detail.events.length} 个事件 · ${detail.model || "未配置模型"}${detail.modelProfileName ? ` · 预设 ${detail.modelProfileName}` : ""}${detail.windowId ? ` · 窗口 #${detail.windowId}` : ""}`;
    const truncated = detail.events.filter((event) => event.data?.truncated).length;
    $("#traceLimitWarning").hidden = !detail.droppedEvents && !truncated;
    $("#traceLimitWarning").textContent = `${truncated ? `${truncated} 个事件详情被显式截断。` : ""}${detail.droppedEvents ? `达到单次追踪容量上限，${detail.droppedEvents} 个后续事件未保存。` : ""}实际请求和执行数据未受影响。`;
    const timeline = $("#traceTimeline");
    if (renderedId !== detail.id) { timeline.replaceChildren(); renderedId = detail.id; renderedSequence = 0; lastRound = null; }
    for (const event of detail.events) {
      if (event.sequence <= renderedSequence) continue;
      if (event.round && event.round !== lastRound) {
        lastRound = event.round;
        const heading = document.createElement("h4");
        heading.className = "trace-round";
        heading.textContent = `模型第 ${event.round} 轮`;
        timeline.appendChild(heading);
      }
      const node = document.createElement("details");
      node.className = `trace-event ${event.level}`;
      node.dataset.sequence = String(event.sequence);
      node.open = expandAll;
      node.innerHTML = `<summary><span class="trace-event-marker"></span><span class="trace-event-heading"><b>${escapeHtml(event.title)}</b><span>${escapeHtml(eventSummary(event))}</span></span><time title="${escapeHtml(new Date(event.at).toLocaleString("zh-CN"))}">+${escapeHtml(duration(event.elapsedMs))}</time></summary><div class="trace-event-body"><div class="trace-event-type">${escapeHtml(event.type)} · ${escapeHtml(time(event.at))}</div></div>`;
      const loadData = () => {
        if (!node.open || node.querySelector("pre")) return;
        const pre = document.createElement("pre");
        pre.textContent = JSON.stringify(event.data, null, 2);
        node.querySelector(".trace-event-body").appendChild(pre);
      };
      node.addEventListener("toggle", loadData);
      detailLoaders.set(node, loadData);
      if (expandAll) loadData();
      timeline.appendChild(node);
      renderedSequence = event.sequence;
    }
    renderFlow(detail);
  }

  async function refresh() {
    const automation = state.automation;
    const chatStatus = $("#traceChatStatus");
    const config = automation?.config;
    const chatError = automation?.status?.chatError;
    chatStatus.hidden = !config;
    chatStatus.textContent = !config ? "" : !config.enabled ? "自动回复未启用"
      : chatError ? `自动回复未监听聊天。${chatError}。当前触发词 @${config.triggerName}` : `游戏内触发词 @${config.triggerName}`;
    active = true;
    openStream();
    if (refreshing) { queued = true; return refreshing; }
    const version = generation;
    controller = new AbortController();
    refreshing = (async () => {
      try {
        const response = await fetch("/api/conversations?limit=50", { cache: "no-store", signal: controller.signal });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "追踪列表读取失败");
        if (!active || version !== generation) return;
        traces = Array.isArray(data.traces) ? data.traces : [];
        $("#traceTotalTokens").textContent = Number.isSafeInteger(data.totalTokens) && data.totalTokens >= 0
          ? data.totalTokens.toLocaleString("zh-CN") : "—";
        if (data.persistenceError) connection(data.persistenceError);
        else if (!stream) connection("定时刷新已连接");
        $("#traceRetention").textContent = `只保留最新 ${data.retention?.maxTraces || 50} 次触发，旧记录及本地文件自动清理；单次最多 ${data.retention?.maxEvents || 1000} 个事件、${Math.round((data.retention?.maxTraceBytes || 4194304) / 1048576)} MB。`;
        if ($("#traceFollow").checked || !selectedId) selectedId = traces[0]?.id;
        renderList();
        if (!selectedId) { showEmpty("等待一次新的对话", "在游戏中使用配置的触发名称与 AI 对话，执行过程会在这里自动出现。"); return; }
        const id = selectedId;
        const summary = traces.find((trace) => trace.id === id);
        if (detail?.id === id && detail.revision === summary?.revision) { renderDetail(); return; }
        if (detail?.id !== id) showEmpty("正在读取执行过程", "正在加载本次触发对应的详细记录…");
        const result = await fetch(`/api/conversations/${encodeURIComponent(id)}`, { cache: "no-store", signal: controller.signal });
        const value = await result.json();
        if (!active || version !== generation || id !== selectedId) return;
        if (result.status === 404) {
          selectedId = traces[0]?.id;
          detail = undefined;
          renderedId = undefined;
          renderedSequence = 0;
          $("#traceTimeline").replaceChildren();
          const url = new URL(location.href);
          if (selectedId) url.searchParams.set("trace", selectedId);
          else url.searchParams.delete("trace");
          history.replaceState(null, "", url.pathname + url.search + url.hash);
          renderList();
          showEmpty("较早的追踪已清理", selectedId ? "仅保留最新的对话记录，正在读取最新一条…" : "当前没有可查看的追踪记录。");
          showToast("该追踪已超出最新记录的保留范围，已自动清理");
          queued = Boolean(selectedId);
          return;
        }
        if (!result.ok || !value.ok) throw new Error(value.error || "追踪详情读取失败");
        detail = value.trace;
        renderDetail();
      } catch (error) {
        if (error.name !== "AbortError" && active && version === generation) {
          connection(`读取失败：${error.message}，稍后自动重试`);
          if (detail?.id !== selectedId) showEmpty("暂时无法读取追踪", error.message);
        }
      } finally {
        refreshing = null;
        if (queued && active) { queued = false; scheduleRefresh(); }
      }
    })();
    return refreshing;
  }

  $("#traceList").addEventListener("click", (event) => {
    const button = event.target.closest("[data-trace-id]");
    if (!button) return;
    selectedId = button.dataset.traceId;
    $("#traceFollow").checked = false;
    const url = new URL(location.href);
    url.searchParams.set("trace", selectedId);
    history.replaceState(null, "", url.pathname + url.search + url.hash);
    renderList();
    void refresh();
  });
  $("#traceSearch").addEventListener("input", renderList);
  $("#traceStatus").addEventListener("change", renderList);
  $("#traceFollow").addEventListener("change", () => void refresh());
  $("#traceExpand").addEventListener("click", () => { expandAll = true; root.querySelectorAll(".trace-event").forEach((node) => { node.open = true; detailLoaders.get(node)?.(); }); });
  $("#traceCollapse").addEventListener("click", () => { expandAll = false; root.querySelectorAll(".trace-event").forEach((node) => { node.open = false; }); });
  $("#traceExport").addEventListener("click", () => {
    if (!detail) return;
    try {
      const url = URL.createObjectURL(new Blob([JSON.stringify(detail, null, 2)], { type: "application/json;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = `conversation-${detail.id}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch { showToast("当前浏览器不支持导出，请通过追踪详情接口查看 JSON"); }
  });
  return { refresh, deactivate() {
    active = false;
    generation++;
    controller?.abort();
    stream?.close();
    stream = null;
    if (schedule) clearTimeout(schedule);
    schedule = null;
    queued = false;
  } };
}
