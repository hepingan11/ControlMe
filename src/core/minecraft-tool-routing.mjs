const INVENTORY = "minecraft_inventory";
const OBSERVE = "minecraft_observe";
const SCAN = "minecraft_scan_blocks";
const RECIPES = "minecraft_recipes";
const TASKS = "minecraft_tasks";
const EXPAND = "minecraft_request_tools";
const READ_GROUPS = {
  inventory: [INVENTORY],
  surroundings: [OBSERVE, "minecraft_environment", "minecraft_players"],
  blocks: [SCAN],
  recipes: [RECIPES],
  blueprints: ["minecraft_blueprints"],
};
const ROUTES = [
  [/背包|库存|身上|带了|还剩|\b(?:inventory|backpack)\b/iu, [INVENTORY]],
  [/周围|附近|环境|安全|坐标|你在哪|你看到|观察|\b(?:observe|nearby|surroundings|where are you)\b/iu, [OBSERVE, "minecraft_environment"]],
  [/附近的?玩家|谁在附近|在线玩家|\b(?:players|who is nearby)\b/iu, ["minecraft_players"]],
  [/当前状态|检查状态|你在(?:做|干)什么|\b(?:current status|what are you doing)\b/iu, [OBSERVE, INVENTORY, TASKS]],
  [/任务|进度|刚才.*(?:完成|失败)|\b(?:task|progress|resume|cancel)\b/iu, [TASKS]],
  [/扫描|看看.*方块|\bscan\b/iu, [SCAN, OBSERVE]],
  [/挖\s*(?:\d|一|两|个|块|矿|铁|金|煤|钻石|铜|红石|青金石|绿宝石|石英|石头|泥土)|找[^。！？]*矿|寻矿|采矿|\b(?:mine|dig|gather|collect) (?:.{1,30} )?(?:ore|iron|coal|diamonds?)\b/iu, [OBSERVE, INVENTORY, SCAN, "minecraft_mining", "minecraft_explore_for_ore", "minecraft_move_to", "minecraft_break_block"]],
  [/砍|(?:采集?|收集|搜集)[^。！？]*(?:木|菌柄)|\b(?:chop|woodcutting|collect .{0,24}logs)\b/iu, [OBSERVE, INVENTORY, SCAN, "minecraft_chop_tree"]],
  [/合成|制作|做[^。！？]*(?:斧|镐|铲|剑|木棍|木板|工作台|火把|工具)|\b(?:craft|make .{0,32}(?:axe|pickaxe|stick|table|torch))\b/iu, [OBSERVE, INVENTORY, RECIPES, "minecraft_craft"]],
  [/配方|怎么做|怎么合成|\brecipe\b/iu, [RECIPES]],
  [/蓝图|\bblueprints?\b/iu, ["minecraft_blueprints"]],
  [/建造|建[^。！？]{0,12}(?:房|屋|墙|桥)|盖[个一座栋房]|\bbuild\b/iu, [OBSERVE, INVENTORY, "minecraft_blueprints", "minecraft_build_blueprint", "minecraft_build_status"]],
  [/停止建造|取消建造|\bstop building\b/iu, ["minecraft_build_stop"]],
  [/跟随|跟着|跟上|\bfollow\b/iu, ["minecraft_follow"]],
  [/传送|\b(?:teleport|tp)\b/iu, ["minecraft_teleport"]],
  [/(?:^|\s)\/[a-z0-9_:-]+(?=\s|$)/iu, ["minecraft_command"]],
  [/走到|移动到|前往|\b(?:walk|move|go) to\b/iu, [OBSERVE, "minecraft_move_to"]],
  [/打掉|破坏|挖掉|\bbreak\b/iu, [OBSERVE, SCAN, "minecraft_move_to", "minecraft_break_block"]],
  [/垫高|垫脚|\bpillar\b/iu, [OBSERVE, INVENTORY, SCAN, "minecraft_pillar"]],
  [/放置|摆放|放一[块个]|\bplace\b/iu, [OBSERVE, INVENTORY, "minecraft_move_to", "minecraft_place_block"]],
];
const GAME_CONTEXT = /Minecraft.*(?:游戏|帮忙|处理|一下)|游戏里|这个世界|这里|脚下|现在.*(?:情况|如何)|(?:继续|处理).*(?:刚才|那个|之前)|\b(?:in.game|around here|this world)\b/iu;
const COMPOUND_REQUEST = /然后|再去|之后|同时|顺便|接着|\b(?:then|afterwards|also)\b/iu;
const ADVICE_REQUEST = /^(?:(?:请问|你知道|能告诉我)\s*)?(?:怎么|如何|为什么|什么是|介绍一下|教我|解释|how (?:do|to)|what is|why\b)/iu;
const BUILD_STATUS = /(?:建造|蓝图).*(?:状态|进度|完成了吗)|(?:进度|查看).*(?:建造|蓝图)|\bbuild (?:status|progress)\b/iu;
const BARE_GAME_INTENT = /^(?:帮我|请你|麻烦你)?\s*(?:继续|处理|弄一下|搞定)(?:它|这个|那个|一下|吧)?[。！!]?$/u;
const TASK_MUTATIONS = [
  [/(?:取消|终止)\s*(?:这个|当前|刚才的)?\s*(?:采集|砍树|挖矿|寻矿|建造)?\s*(?:任务|目标)|\bcancel (?:the )?task\b/iu, "cancel"],
  [/(?:恢复|续跑|继续)\s*(?:这个|当前|刚才的|中断的)?\s*(?:采集|砍树|挖矿|寻矿|建造)?\s*(?:任务|目标)|\bresume (?:the )?task\b/iu, "resume"],
];

export function createToolRouting(question, registry) {
  const routes = ROUTES.filter(([pattern]) => pattern.test(question));
  const advice = ADVICE_REQUEST.test(question);
  const taskActions = new Set(["list", "status"]);
  const selected = new Set(routes.flatMap(([, names]) => names).filter((name) => registry.has(name)));
  if (!advice) {
    for (const [pattern, action] of TASK_MUTATIONS) {
      if (pattern.test(question) && registry.has(TASKS)) {
        selected.add(TASKS);
        taskActions.add(action);
      }
    }
  } else {
    for (const name of selected) if (name !== TASKS && !registry.get(name).readOnly) selected.delete(name);
  }
  if (BUILD_STATUS.test(question)) {
    selected.delete("minecraft_build_blueprint");
    if (registry.has("minecraft_build_status")) selected.add("minecraft_build_status");
  }
  const ambiguous = !advice && routes.length === 0 && (GAME_CONTEXT.test(question) || BARE_GAME_INTENT.test(question));
  if (ambiguous && registry.get(OBSERVE)?.readOnly) selected.add(OBSERVE);
  const expansion = new Map();
  if (ambiguous || (!advice && selected.size && COMPOUND_REQUEST.test(question))) {
    for (const [group, names] of Object.entries(READ_GROUPS)) {
      const extra = names.filter((name) => !selected.has(name) && registry.get(name)?.readOnly);
      if (extra.length) expansion.set(group, extra);
    }
  }
  let expanded = false;
  return {
    round() {
      const allowed = new Set(selected);
      const definitions = registry.definitions(allowed);
      const taskTool = definitions.find(({ function: tool }) => tool.name === TASKS);
      if (taskTool?.function.parameters.properties?.action?.enum) taskTool.function.parameters.properties.action.enum = [...taskActions];
      const canExpand = !expanded && expansion.size > 0;
      if (canExpand) definitions.push({ type: "function", function: {
        name: EXPAND,
        description: "Request one additional read-only tool group for the current Minecraft question. The chosen tools become available next round.",
        parameters: { type: "object", properties: { group: { type: "string", enum: [...expansion.keys()] } }, required: ["group"], additionalProperties: false },
      } });
      return {
        definitions,
        check(call, args) {
          if (call.name === EXPAND && canExpand && !expanded) {
            const names = expansion.get(args.group);
            if (!names || Object.keys(args).length !== 1) return { ok: false, executionError: "请求的只读工具组不可用" };
            expanded = true;
            for (const name of names) selected.add(name);
            return { ok: true, group: args.group, nextRoundTools: names };
          }
          if (!allowed.has(call.name)) return { ok: false, executionError: "工具未获本轮授权，请使用已提供的工具或向玩家确认目标" };
          if (call.name === TASKS && !taskActions.has(args.action ?? "list")) {
            return { ok: false, executionError: "本轮未授权该任务操作" };
          }
          return undefined;
        },
      };
    },
  };
}
