import { sendCommand } from "../minecraft/minecraft-mod-api.mjs";
import { MAX_COMMAND_LENGTH, validateAllowedCommand } from "../minecraft/minecraft-command-policy.mjs";

export async function executeAllowedCommand(window, command, whitelist, { sender = sendCommand, signal } = {}) {
  const plan = validateAllowedCommand(command, whitelist);
  if (!window?.id) throw new Error("执行指令前必须选择 Minecraft 窗口");
  if (signal?.aborted) throw new Error("指令提交前已取消");
  const result = await sender(window, plan.command);
  if (result?.submitted !== true || result?.commandBridgeVersion !== 1) throw new Error("Mod 未确认指令提交；请更新 Mod 并重启 Minecraft，不要自动重试");
  return { ok: true, submitted: true, ...plan, result, note: "指令已由客户端提交；服务器是否接受及实际效果以游戏内反馈为准" };
}

export function registerCommandTool(registry, { getWhitelist, sender = sendCommand } = {}) {
  if (typeof getWhitelist !== "function") throw new Error("指令工具必须使用后端白名单读取器");
  return registry.register({
    name: "minecraft_command",
    description: "向当前 Minecraft 窗口提交一条游戏指令。后端按完整指令名校验当前白名单，只限制空格前的 /指令名，参数可自由填写；不接受多行。成功只表示客户端已提交，不能声称游戏效果已经完成。",
    parameters: { type: "object", properties: { command: { type: "string", minLength: 1, maxLength: MAX_COMMAND_LENGTH, description: "完整单行指令，例如 /tpa PlayerName" } }, required: ["command"], additionalProperties: false },
    readOnly: false,
    timeoutMs: 10_000,
    handler: (args, context) => executeAllowedCommand(context.window, args.command, getWhitelist(), { sender, signal: context.signal }),
  });
}
