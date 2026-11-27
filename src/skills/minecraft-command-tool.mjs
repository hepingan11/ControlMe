import { sendCommand } from "../minecraft/minecraft-mod-api.mjs";
import { MAX_COMMAND_LENGTH, validateAllowedCommand } from "../minecraft/minecraft-command-policy.mjs";

export async function executeAllowedCommand(window, command, config, { sender = sendCommand, signal } = {}) {
  const plan = validateAllowedCommand(command, config);
  if (!window?.id) throw new Error("执行指令前必须选择 Minecraft 窗口");
  if (signal?.aborted) throw new Error("指令提交前已取消");
  const result = await sender(window, plan.command);
  if (result?.submitted !== true || result?.commandBridgeVersion !== 1) throw new Error("Mod 未确认指令提交；请更新 Mod 并重启 Minecraft，不要自动重试");
  return { ok: true, submitted: true, ...plan, result, note: "指令已由客户端提交；服务器是否接受及实际效果以游戏内反馈为准" };
}

export function registerCommandTool(registry, { getConfig, sender = sendCommand } = {}) {
  if (typeof getConfig !== "function") throw new Error("指令工具必须使用后端指令配置读取器");
  return registry.register({
    name: "minecraft_command",
    description: "向当前 Minecraft 窗口提交一条单行游戏指令。后端按完整指令名校验当前启用的名单，参数可自由填写。成功表示客户端已提交，游戏效果以服务器反馈为准。",
    parameters: { type: "object", properties: { command: { type: "string", minLength: 1, maxLength: MAX_COMMAND_LENGTH, description: "完整单行指令，例如 /tpa PlayerName" } }, required: ["command"], additionalProperties: false },
    readOnly: false,
    timeoutMs: 10_000,
    handler: (args, context) => executeAllowedCommand(context.window, args.command, getConfig(), { sender, signal: context.signal }),
  });
}
