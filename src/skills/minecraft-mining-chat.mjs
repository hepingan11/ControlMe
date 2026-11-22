import { DEFAULT_TARGET_BLOCKS } from "./minecraft-exploration-tools.mjs";

const ores = {
  铁: "iron_ore", 煤: "coal_ore", 铜: "copper_ore", 金: "gold_ore", 钻石: "diamond_ore",
  红石: "redstone_ore", 青金石: "lapis_ore", 绿宝石: "emerald_ore", 石英: "nether_quartz_ore", 远古残骸: "ancient_debris",
};

export function miningChatRequest(text, triggerName) {
  const trigger = triggerName.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const prefix = new RegExp("^@" + trigger + "(?![\\p{L}\\p{N}_])\\s*", "iu");
  if (!prefix.test(text)) return null;
  const command = text.replace(prefix, "").trim().replace(/[。！!]$/u, "").trim();
  if (/^(?:停止|取消)(?:自动)?(?:挖矿|寻矿|采矿)(?:任务)?$/u.test(command)) return { action: "stop" };
  if (/^(?:开始|去)?(?:挖附近(?:的?矿)?|附近挖矿)$/u.test(command)) return { action: "nearby" };
  const request = command.replace(/^(?:(?:请帮我|帮我|请你|请|开始|去)\s*)+/u, "");
  if (/^(?:自动)?(?:挖矿|寻矿|采矿)(?:吧)?$/u.test(request)) return { action: "explore", plan: { returnWhenFull: true } };
  const match = request.match(/^(?:挖|找|采集?)\s*(?:(\d+)\s*(?:个|块|枚|颗)?\s*)?(铁|煤|铜|金|钻石|红石|青金石|绿宝石|石英|远古残骸)(?:矿石?|吧)?$/u);
  if (!match) return null;
  const [, amount, ore] = match;
  const type = ores[ore];
  const quantity = amount === undefined ? 8 : Number(amount);
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 256) return { reply: "寻矿数量必须在 1 到 256 之间。" };
  return {
    action: "explore",
    plan: { quantity, targetBlocks: DEFAULT_TARGET_BLOCKS.filter((id) => id === "minecraft:" + type || id === "minecraft:deepslate_" + type), returnWhenFull: true },
  };
}
