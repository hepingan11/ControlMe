export const DEFAULT_COMMAND_WHITELIST = Object.freeze(["/tpa"]);
const MAX_COMMAND_LIST = 64;
export const MAX_COMMAND_LENGTH = 256;
const COMMAND_NAME = /^\/[a-z0-9_][a-z0-9_.:-]{0,63}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

export function normalizeCommandPolicyMode(mode = "whitelist") {
  if (mode !== "whitelist" && mode !== "blacklist") throw new Error("AI 指令限制模式必须是白名单或黑名单");
  return mode;
}

export function normalizeCommandList(value, label) {
  if (!Array.isArray(value) || value.length > MAX_COMMAND_LIST) throw new Error(`指令${label}必须是最多 ${MAX_COMMAND_LIST} 项的数组`);
  const commands = value.map((entry) => {
    if (typeof entry !== "string") throw new Error(`指令${label}条目必须是文本`);
    const name = entry.trim().toLowerCase();
    if (!COMMAND_NAME.test(name)) throw new Error(`${label}只填写完整的 /指令名，例如 /tpa、/minecraft:tp，禁止填写参数或通配符`);
    return name;
  });
  return [...new Set(commands)];
}

export function normalizeCommandText(value) {
  if (typeof value !== "string" || !value.trim()) throw new Error("Minecraft 指令不能为空");
  // Check the original string before trimming: trailing newlines must not pass.
  if (value.length > MAX_COMMAND_LENGTH) throw new Error(`Minecraft 指令不能超过 ${MAX_COMMAND_LENGTH} 个字符`);
  if (CONTROL_CHARACTERS.test(value)) throw new Error("Minecraft 指令必须为单行，不能包含换行、制表符或控制字符");
  const command = value.trim();
  const boundary = command.indexOf(" ");
  const head = boundary < 0 ? command : command.slice(0, boundary);
  const commandName = head.toLowerCase();
  if (!COMMAND_NAME.test(commandName)) throw new Error("Minecraft 指令必须以 /指令名 开头，参数使用空格分隔");
  // Only normalize the head. Parameters remain literal game-command text.
  return { command: commandName + command.slice(head.length), commandName };
}

function activeCommandList({ commandPolicyMode, commandWhitelist = DEFAULT_COMMAND_WHITELIST, commandBlacklist = [] } = {}) {
  const mode = normalizeCommandPolicyMode(commandPolicyMode);
  const entries = mode === "blacklist"
    ? normalizeCommandList(commandBlacklist, "黑名单")
    : normalizeCommandList(commandWhitelist, "白名单");
  return { mode, entries };
}

export function validateAllowedCommand(value, config) {
  const command = normalizeCommandText(value);
  const { mode, entries } = activeCommandList(config);
  const listed = entries.includes(command.commandName);
  if (mode === "blacklist") {
    const namespace = command.commandName.lastIndexOf(":");
    const bareName = namespace < 0 ? command.commandName : `/${command.commandName.slice(namespace + 1)}`;
    if (listed || entries.includes(bareName)) throw new Error(`指令 ${command.commandName} 被后台黑名单禁止`);
  } else if (!listed) {
    throw new Error(`指令 ${command.commandName} 不在后台白名单中，请在设置中授权`);
  }
  return command;
}

export function minecraftCommandInstructions(config) {
  const { mode, entries } = activeCommandList(config);
  const policy = mode === "blacklist"
    ? `The backend's CURRENT blocked command heads are ${JSON.stringify(entries)}. A bare name also blocks its namespaced forms. Other command heads are permitted by this policy, including when the blacklist is empty.`
    : `The backend's CURRENT allowed command heads are ${JSON.stringify(entries)}. Namespaced heads require their own entry. An empty whitelist disables all AI slash commands.`;
  return `Submit Minecraft slash commands through minecraft_command (command-stream op: send_command), with arguments {"command":"/tpa PlayerName"}. ${policy} The policy applies to the complete first token and also governs minecraft_teleport. Arguments may be freely supplied for the player's requested action, up to the single-line 256-character game limit. Never use final chat text, another tool or an alternate command to bypass the policy. Confirm only that the client submitted the command and wait for game feedback about its effect. Do not automatically retry a submitted command or one with an uncertain timeout. The dedicated minecraft_teleport tool derives its target from the current sender. Use minecraft_command for other explicitly requested and permitted command arguments.`;
}
