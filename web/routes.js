// Shared by the browser router and the backend's page allowlist.
export const routes = [
  { path: "/overview", title: "总览", description: "查看工作区状态和最近聊天。", eyebrow: "WORKSPACE OVERVIEW", page: "overview" },
  { path: "/chat", title: "聊天中心", description: "查看聊天记录，向 Minecraft 发送消息。", eyebrow: "GAME CHAT", page: "chat" },
  { path: "/traces", title: "对话追踪", description: "实时查看每次 AI 对话的触发、上下文、模型调用、工具执行与回复结果。", eyebrow: "CONVERSATION TRACES", page: "traces" },
  { path: "/automation", title: "自动化", description: "查看自动回复状态，管理挖矿与跟随任务。", eyebrow: "AUTOMATION & TASKS", page: "automation" },
  { path: "/world", title: "世界状态", description: "查看当前操作窗口的环境与背包信息。", eyebrow: "WORLD STATUS", page: "world" },
  { path: "/settings", title: "设置", description: "配置自动回复、模型接口和游戏语音。", eyebrow: "AI CONFIGURATION", page: "settings" },
  { path: "/parameters", title: "参数设置", description: "调整 Minecraft 方块扫描范围。", eyebrow: "PARAMETERS", page: "parameters" },
  { path: "/knowledge", title: "知识库", description: "管理机器人回答时可以参考的事实与规则。", eyebrow: "KNOWLEDGE BASE", page: "knowledge" },
  { path: "/experiences", title: "经验学习", description: "提交、审核和管理可供机器人参考的经验。", eyebrow: "EXPERIENCE LOOP", page: "experiences" },
];

export function findRoute(pathname) {
  const normalized = pathname.replace(/\/+$/u, "") || "/";
  if (normalized === "/" || normalized === "/index.html") return routes[0];
  return routes.find((route) => route.path === normalized);
}
