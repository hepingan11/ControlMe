const stages = [
  ["trigger", "触发入口", '<path d="M13 2.5 5 13h6l-1 8.5L19 11h-6z"/>'],
  ["context", "准备上下文", '<path d="m12 3 9 5-9 5-9-5zm-9 9 9 5 9-5m-18 4 9 5 9-5"/>'],
  ["model", "模型调用", '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3"/><path d="m12 9 .7 2.3 2.3.7-2.3.7L12 15l-.7-2.3L9 12l2.3-.7z"/>'],
  ["actions", "工具与命令", '<path d="m6 8 4 4-4 4m7 0h5"/><rect x="2" y="4" width="20" height="16" rx="3"/>'],
  ["result", "回复与收尾", '<path d="M7 18H3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3h-7l-4 3z"/><path d="m8 10 3 3 5-5"/>'],
];

function stageIndex(type) {
  const family = type?.split(".", 1)[0];
  if (family === "trigger" || family === "window") return 0;
  if (family === "context") return 1;
  if (family === "model") return 2;
  if (["agent", "skill", "command", "tool", "feedback"].includes(family)) return 3;
  if (["reply", "voice", "experience", "execution"].includes(family) || type === "trace.finished") return 4;
  return -1;
}

const severity = (event) => event.level === "error" || event.type?.endsWith(".failed") ? 2 : event.level === "warning" ? 1 : 0;
const resultStates = { success: "已完成", warning: "部分失败", error: "失败", skipped: "已跳过", interrupted: "已中断" };

export function createTraceFlow(root, { duration, revealEvent }) {
  const steps = root.querySelector("#traceFlowSteps");
  const status = root.querySelector("#traceFlowStatus");
  const loop = root.querySelector("#traceFlowLoop");
  const feedback = root.querySelector("#traceFlowFeedback");
  steps.innerHTML = stages.map(([key, label, icon]) => `
    <li class="trace-flow-step" data-stage="${key}">
      <button class="trace-flow-node" type="button" disabled>
        <span class="trace-flow-icon"><svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span class="trace-flow-indicator" aria-hidden="true"></span></span>
        <span class="trace-flow-label">${label}</span>
        <span class="trace-flow-meta"><span class="trace-flow-node-state"></span><span class="trace-flow-time"></span></span>
      </button>
    </li>`).join("");
  const nodes = [...steps.children].map((item) => ({
    item,
    button: item.querySelector("button"),
    time: item.querySelector(".trace-flow-time"),
    state: item.querySelector(".trace-flow-node-state"),
  }));
  root.querySelector(".trace-flow").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-sequence]");
    if (button) revealEvent(Number(button.dataset.sequence));
  });

  let renderedTrace;
  return (trace) => {
    if (renderedTrace === trace) return;
    renderedTrace = trace;
    const groups = stages.map(() => ({ first: null, latest: null, issue: null, incoming: false }));
    let current = -1;
    let recentFeedback;
    let feedbackCount = 0;
    for (const event of trace.events) {
      const index = stageIndex(event.type);
      if (index === -1) continue;
      const group = groups[index];
      group.first ??= event;
      group.latest = event;
      if (severity(event) > 0 && (!group.issue || severity(event) >= severity(group.issue))) group.issue = event;
      if (current >= 0 && index === current + 1) group.incoming = true;
      current = index;
      if (event.type === "tool.feedback" || event.type === "command.feedback") {
        recentFeedback = event;
        feedbackCount++;
      }
    }

    const running = trace.status === "running";
    status.dataset.state = trace.status;
    const summary = running && current >= 0 ? `当前 · ${stages[current][1]}` : resultStates[trace.status] || "进行中";
    if (status.textContent !== summary) status.textContent = summary;

    nodes.forEach(({ item, button, time, state }, index) => {
      const { first, latest, issue, incoming } = groups[index];
      const active = running && index === current;
      const terminal = latest?.type === "trace.finished";
      let tone = first ? "observed" : "idle";
      let description = first ? "已记录" : "未记录";
      if (terminal) {
        tone = trace.status;
        description = resultStates[trace.status];
      } else if (issue) {
        const failed = severity(issue) === 2;
        tone = failed ? "error" : "warning";
        description = failed ? "有错误" : "有警告";
      } else if (active) {
        description = "当前阶段";
      }
      const target = active ? latest : issue ?? latest;
      item.dataset.state = tone;
      item.classList.toggle("is-active", active);
      item.classList.toggle("is-connected", incoming);
      button.disabled = !target;
      if (active) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
      if (target) {
        button.dataset.sequence = String(target.sequence);
        button.title = target.title;
      } else {
        delete button.dataset.sequence;
        button.removeAttribute("title");
      }
      time.textContent = first ? `+${duration(first.elapsedMs)}` : "";
      state.textContent = description;
    });

    loop.hidden = !recentFeedback;
    loop.classList.toggle("is-active", running && Boolean(recentFeedback) && (current === 2 || recentFeedback === groups[current]?.latest));
    if (recentFeedback) {
      feedback.dataset.sequence = String(recentFeedback.sequence);
      feedback.querySelector("span").textContent = `结果回传模型 · ${feedbackCount} 次`;
    } else {
      delete feedback.dataset.sequence;
    }
  };
}
