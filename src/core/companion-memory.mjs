import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { sanitizeTrace } from "./conversation-traces.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;
const MAX_SUMMARY = 4000;
const RECENT_TURNS = 6;
const COMPACT_TURNS = 12;
const COMPACT_CHARS = 20_000;
const STORED_TURNS = 48;

export function normalizePlayerUuid(value) {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
}

export function companionSession(state) {
  const player = normalizePlayerUuid(state?.playerUuid);
  if (state?.connected !== true || !player || typeof state.serverAddress !== "string") return null;
  const server = state.serverAddress.trim().toLowerCase().replace(/:25565$/u, "");
  if (!server || server.length > 300 || /[\s/\\@]/u.test(server)) return null;
  return JSON.stringify([player, server]);
}

export function memoryPeer(chat) {
  if (chat.outgoing || chat.recipient !== undefined || !/^[a-z0-9_]{1,16}$/iu.test(chat.speaker ?? "")) return null;
  return chat.speaker.toLowerCase();
}

function text(value, max) {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function normalizeTurn(turn) {
  const user = text(turn?.user, 1000);
  const assistant = text(turn?.assistant, 256);
  const tools = Array.isArray(turn?.tools) ? turn.tools.slice(-6).map((item) => ({
    name: text(item?.name, 96),
    result: text(item?.result, 600),
  })) : [];
  return { user, assistant, tools };
}

export function memoryTurn(user, assistant, skills, secrets) {
  return normalizeTurn({
    user: sanitizeTrace(user, secrets),
    assistant: sanitizeTrace(assistant, secrets),
    tools: skills.slice(-6).map(({ skill, result }) => ({
      name: skill,
      result: JSON.stringify(sanitizeTrace(result, secrets)),
    })),
  });
}

export function compactionInput(history) {
  const count = history.turns.length;
  if (count <= 1 || (count < COMPACT_TURNS && JSON.stringify(history.turns).length <= COMPACT_CHARS)) return null;
  const retained = Math.min(RECENT_TURNS, Math.ceil(count / 2));
  const older = [];
  let chars = 0;
  for (const turn of history.turns.slice(0, count - retained)) {
    chars += JSON.stringify(turn).length;
    if (chars > COMPACT_CHARS && older.length) break;
    older.push(turn);
  }
  return { previousSummary: history.summary, older };
}

export function compactedHistory(history, input, summary) {
  const clean = text(summary, MAX_SUMMARY);
  if (!clean) throw new Error("记忆摘要为空");
  return { summary: clean, turns: history.turns.slice(input.older.length) };
}

export function memoryContext(history) {
  const recent = [];
  let chars = 0;
  for (const turn of history.turns.slice(-RECENT_TURNS).reverse()) {
    chars += JSON.stringify(turn).length;
    if (chars > COMPACT_CHARS / 2 && recent.length) break;
    recent.unshift(turn);
  }
  return { summary: history.summary, recent };
}

export class CompanionMemory {
  constructor(directory) {
    this.directory = directory;
  }

  file(session, peer) {
    const key = createHash("sha256").update(JSON.stringify([session, peer])).digest("hex");
    return path.join(this.directory, key + ".json");
  }

  async load(session, peer) {
    try {
      const data = JSON.parse(await readFile(this.file(session, peer), "utf8"));
      if (data?.version !== 1 || !Array.isArray(data.turns)) throw new Error("伙伴记忆文件格式无效");
      return { summary: text(data.summary, MAX_SUMMARY), turns: data.turns.slice(-STORED_TURNS).map(normalizeTurn) };
    } catch (error) {
      if (error.code === "ENOENT") return { summary: "", turns: [] };
      throw error;
    }
  }

  async save(session, peer, history) {
    const file = this.file(session, peer);
    const temporary = file + "." + randomUUID() + ".tmp";
    const data = { version: 1, summary: history.summary, turns: history.turns.slice(-STORED_TURNS) };
    await mkdir(this.directory, { recursive: true });
    try {
      await writeFile(temporary, JSON.stringify(data), { encoding: "utf8", mode: 0o600 });
      await rename(temporary, file);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
}
