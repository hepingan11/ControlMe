export const DEFAULT_COMMAND_WHITELIST = Object.freeze(["/tpa"]);
export const MAX_COMMAND_WHITELIST = 64;
export const MAX_COMMAND_LENGTH = 256;
const COMMAND_NAME = /^\/[a-z0-9_][a-z0-9_.:-]{0,63}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

export function normalizeCommandWhitelist(value) {
  if (!Array.isArray(value) || value.length > MAX_COMMAND_WHITELIST) throw new Error(`指令白名单必须是最多 ${MAX_COMMAND_WHITELIST} 项的数组`);
  const commands = value.map((entry) => {
    if (typeof entry !== "string") throw new Error("指令白名单条目必须是文本");
    const name = entry.trim().toLowerCase();
    if (!COMMAND_NAME.test(name)) throw new Error("白名单只填写完整的 /指令名，不含参数或通配符，例如 /tpa、/minecraft:tp");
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

export function validateAllowedCommand(value, whitelist) {
  const command = normalizeCommandText(value);
  const allowed = normalizeCommandWhitelist(whitelist);
  if (!allowed.includes(command.commandName)) throw new Error(`指令 ${command.commandName} 不在后台白名单中，请在设置中授权`);
  return command;
}

export function minecraftCommandInstructions(whitelist) {
  const allowed = normalizeCommandWhitelist(whitelist);
  return `Minecraft slash commands are available only through minecraft_command (command-stream op: send_command), with arguments {"command":"/tpa PlayerName"}. The backend's CURRENT allowed command heads are ${JSON.stringify(allowed)}. Match the complete first command token, not a string prefix; /tpa does not authorize /tpall or /minecraft:tpa. Arguments after that token may be freely supplied for the user's requested action, up to the single-line 256-character game limit. Never use a slash command in the final chat reply or another tool to bypass the whitelist. An empty whitelist disables all AI slash commands, including minecraft_teleport. A successful submission confirms only that the client sent the command, not that the game server accepted or completed its effect. Do not automatically retry a submitted command or one with an uncertain timeout. The dedicated minecraft_teleport tool still derives its target from the current sender; use minecraft_command when the user explicitly requests other permitted command arguments.`;
}
