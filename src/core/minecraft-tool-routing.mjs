const INVENTORY = "minecraft_inventory";
const OBSERVE = "minecraft_observe";
const SCAN = "minecraft_scan_blocks";
const RECIPES = "minecraft_recipes";
const TASKS = "minecraft_tasks";
const MINING = "minecraft_mining";
const EXPAND = "minecraft_request_tools";
const MINING_REQUEST = /(?:挖|开采)[^。！？]{0,18}(?:矿|铁|金|煤|钻石|铜|红石|青金石|绿宝石|石英|远古残骸)|(?:找|采集?|收集)[^。！？]{0,18}(?:矿石?|钻石|远古残骸)|寻矿|采矿|挖矿|\b(?:mine|mining|dig|gather|collect)\b.{0,30}\b(?:ores?|iron|coal|diamonds?|copper|gold|redstone|lapis|emeralds?|quartz|ancient debris)\b/iu;
const MINING_STATUS = /(?:挖矿|寻矿|采矿)[^。！？]{0,14}(?:状态|进度|结果|完成|结束|吗|怎么样|多少)|(?:进度|状态|结果)[^。！？]{0,14}(?:挖矿|寻矿|采矿)|挖(?:到|了)[^。！？]{0,12}(?:多少|几[个块颗]|了吗)|挖[^。！？]{0,10}矿(?:了吗|了没|挖完了吗)|矿[^。！？]{0,6}挖(?:完|好)了吗|\b(?:mining (?:status|progress|results?)|how (?:much|many).{0,30}\bmined|done mining)\b/iu;
const MINING_QUESTION = /(?:会不会|能不能|能否|是否|可以吗|有没有|如何|怎么|为什么)[^。！？]{0,16}(?:挖矿|寻矿|采矿|挖[^。！？]{0,8}矿)|(?:不要|别再?|禁止|停止|取消|终止)[^。！？]{0,16}(?:挖矿|寻矿|采矿|挖[^。！？]{0,8}矿)|(?:挖|采)[^。！？]{0,12}矿[^。！？]{0,12}(?:用什么|要什么|需要什么)|\b(?:do you|stop|don.t|cancel) (?:mine|mining)\b/iu;
const MINING_PRIMITIVES = new Set([SCAN, "minecraft_move_to", "minecraft_break_block", "minecraft_pillar"]);
const READ_GROUPS = {
  inventory: [INVENTORY],
  surroundings: [OBSERVE, "minecraft_environment", "minecraft_players"],
  blocks: [SCAN],
  recipes: [RECIPES],
  blueprints: ["minecraft_blueprints", "minecraft_litematica_placements"],
};
const ROUTES = [
  [/背包|库存|身上|带了|还剩|\b(?:inventory|backpack)\b/iu, [INVENTORY]],
  [/周围|附近|环境|安全|坐标|你在哪|你看到|观察|\b(?:observe|nearby|surroundings|where are you)\b/iu, [OBSERVE, "minecraft_environment"]],
  [/附近的?玩家|谁在附近|在线玩家|\b(?:players|who is nearby)\b/iu, ["minecraft_players"]],
  [/当前状态|检查状态|你在(?:做|干)什么|\b(?:current status|what are you doing)\b/iu, [OBSERVE, INVENTORY, TASKS]],
  [/任务|进度|刚才.*(?:完成|失败)|\b(?:task|progress|resume|cancel)\b/iu, [TASKS]],
  [/扫描|看看.*方块|\bscan\b/iu, [SCAN, OBSERVE]],
  [/砍|(?:采集?|收集|搜集)[^。！？]*(?:木|菌柄)|\b(?:chop|woodcutting|collect .{0,24}logs)\b/iu, [OBSERVE, INVENTORY, SCAN, "minecraft_chop_tree"]],
  [/合成|制作|做[^。！？]*(?:斧|镐|铲|剑|木棍|木板|工作台|火把|工具)|\b(?:craft|make .{0,32}(?:axe|pickaxe|stick|table|torch))\b/iu, [OBSERVE, INVENTORY, RECIPES, "minecraft_craft"]],
  [/配方|怎么做|怎么合成|\brecipe\b/iu, [RECIPES]],
  [/蓝图|\bblueprints?\b/iu, ["minecraft_blueprints"]],
  [/投影|原理图|\b(?:litematica|schematics?)\b/iu, ["minecraft_litematica_placements"]],
  [/建造|建[^。！？]{0,12}(?:房|屋|墙|桥)|盖[个一座栋房]|\bbuild\b/iu, [OBSERVE, INVENTORY, "minecraft_blueprints", "minecraft_build_blueprint", "minecraft_build_status"]],
  [/打印(?:建造)?(?:它|这个|当前|选中|投影|原理图)|(?:开始|帮我|继续)打印|\bprint (?:the |my |this )?(?:projection|schematic)\b/iu, ["minecraft_litematica_placements", "minecraft_build_blueprint"]],
  [/停止建造|取消建造|\bstop building\b/iu, ["minecraft_build_stop"]],
  [/怪物|僵尸|骷髅|蜘蛛|苦力怕|敌对生物|\b(?:mobs?|monsters?|zombies?|skeletons?|creepers?)\b/iu, ["minecraft_combat_targets"]],
  [/打怪|杀怪|清怪|(?:打|射|攻击|击杀|干掉|消灭|清理)[^。！？]{0,16}(?:怪物|敌对生物|僵尸|骷髅|蜘蛛|苦力怕|掠夺者|末影人|史莱姆|烈焰人|幻翼|疣猪兽|恶魂|守卫者|(?:附近的|周围的|这群|那群)怪)|\b(?:attack|kill|fight|shoot|clear)\b.{0,60}\b(?:mobs?|monsters?|zombies?|skeletons?|creepers?|spiders?|enderm[ae]n|slimes?|pillagers?|blazes?)\b/iu, ["minecraft_combat_targets", "minecraft_attack_entity"]],
  [/跟随|跟着|跟上|\bfollow\b/iu, ["minecraft_follow"]],
  [/传送|\b(?:teleport|tp)\b/iu, ["minecraft_teleport"]],
  [/(?:^|\s)\/[a-z0-9_:-]+(?=\s|$)/iu, ["minecraft_command"]],
  [/走到|移动到|前往|\b(?:walk|move|go) to\b/iu, [OBSERVE, "minecraft_move_to"]],
  [/打掉|破坏|挖掉|挖\s*(?:石头|泥土)|\bbreak\b/iu, [OBSERVE, SCAN, "minecraft_move_to", "minecraft_break_block"]],
  [/垫高|垫脚|\bpillar\b/iu, [OBSERVE, INVENTORY, SCAN, "minecraft_pillar"]],
  [/(?<!已)放置(?!的?(?:投影|原理图)|列表|位置|在哪)|摆放|放一[块个]|\bplace\b(?!\s+(?:(?:the|a|my|this)\s+)?schematic\b)/iu, [OBSERVE, INVENTORY, "minecraft_move_to", "minecraft_place_block"]],
];
const GAME_CONTEXT = /Minecraft.*(?:游戏|帮忙|处理|一下)|游戏里|这个世界|这里|脚下|现在.*(?:情况|如何)|(?:继续|处理).*(?:刚才|那个|之前)|\b(?:in.game|around here|this world)\b/iu;
const COMPOUND_REQUEST = /然后|再去|之后|同时|顺便|接着|\b(?:then|afterwards|also)\b/iu;
const ADVICE_REQUEST = /^(?:(?:请问|你知道|能告诉我)\s*)?(?:怎么|如何|为什么|什么是|介绍一下|教我|解释|how (?:do|to)|what is|why\b)/iu;
const BUILD_STATUS = /(?:建造|蓝图).*(?:状态|进度|完成了吗)|(?:进度|查看).*(?:建造|蓝图)|\bbuild (?:status|progress)\b/iu;
const BARE_GAME_INTENT = /^(?:帮我|请你|麻烦你)?\s*(?:继续|处理|弄一下|搞定)(?:它|这个|那个|一下|吧)?[。！!]?$/u;
const STOP_COMBAT = /(?:停止|停下|取消|终止)(?:当前)?(?:的)?(?:战斗|打怪|攻击)|别(?:再)?(?:打怪|攻击)|\bstop (?:fighting|attacking)\b/iu;
const COMBAT_QUESTION = /(?:是否|能不能|会不会|怎么|如何|有没有|可以(?!(?:帮|替|去)))[^。！？]{0,16}(?:打怪|战斗|攻击|击杀|射击|射箭|用弓|用弩)|(?:打怪|攻击|击杀)(?:的)?能力/iu;
const TASK_MUTATIONS = [
  [/(?:取消|终止)\s*(?:这个|当前|刚才的)?\s*(?:采集|砍树|挖矿|寻矿|建造)?\s*(?:任务|目标)|\bcancel (?:the )?task\b/iu, "cancel"],
  [/(?:恢复|续跑|继续)\s*(?:这个|当前|刚才的|中断的)?\s*(?:采集|砍树|挖矿|寻矿|建造)?\s*(?:任务|目标)|\bresume (?:the )?task\b/iu, "resume"],
];

export function createToolRouting(question, registry) {
  const routes = ROUTES.filter(([pattern]) => pattern.test(question));
  const advice = ADVICE_REQUEST.test(question);
  const miningStatus = MINING_STATUS.test(question);
  const miningRequest = miningStatus || MINING_REQUEST.test(question);
  const miningActions = new Set();
  if (miningRequest && !advice && !MINING_QUESTION.test(question)) {
    if (!miningStatus) miningActions.add("start");
    miningActions.add("status");
  }
  const taskActions = new Set(["list", "status"]);
  const selected = new Set(routes.flatMap(([, names]) => names).filter((name) => registry.has(name)));
  if (STOP_COMBAT.test(question) || COMBAT_QUESTION.test(question)) selected.delete("minecraft_attack_entity");
  if (!advice) {
    if (STOP_COMBAT.test(question) && registry.has(TASKS)) {
      selected.add(TASKS);
      taskActions.add("cancel");
    }
    if (STOP_COMBAT.test(question) && registry.has("minecraft_stop_combat")) selected.add("minecraft_stop_combat");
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
  if (miningRequest) {
    for (const tool of MINING_PRIMITIVES) selected.delete(tool);
    if (!COMPOUND_REQUEST.test(question)) {
      selected.delete(OBSERVE);
      selected.delete(TASKS);
    }
    if (miningActions.size && registry.has(MINING)) selected.add(MINING);
  }
  const ambiguous = !miningRequest && !advice && routes.length === 0 && (GAME_CONTEXT.test(question) || BARE_GAME_INTENT.test(question));
  if (ambiguous && registry.get(OBSERVE)?.readOnly) selected.add(OBSERVE);
  const expansion = new Map();
  if (ambiguous || (!advice && selected.size && COMPOUND_REQUEST.test(question))) {
    for (const [group, names] of Object.entries(READ_GROUPS)) {
      const extra = names.filter((name) => !selected.has(name) && registry.get(name)?.readOnly
        && !(miningRequest && MINING_PRIMITIVES.has(name)));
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
      const miningTool = definitions.find(({ function: tool }) => tool.name === MINING);
      if (miningTool?.function.parameters.properties?.action?.enum) miningTool.function.parameters.properties.action.enum = [...miningActions];
      const canExpand = !expanded && expansion.size > 0;
      if (canExpand) definitions.push({ type: "function", function: {
        name: EXPAND,
        description: "Request one additional read-only tool group for the current Minecraft question. The chosen tools become available next round.",
        parameters: { type: "object", properties: { group: { type: "string", enum: [...expansion.keys()] } }, required: ["group"], additionalProperties: false },
      } });
      return {
        miningRequest,
        allowed,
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
          if (call.name === MINING && !miningActions.has(args.action)) {
            return { ok: false, executionError: "本轮未授权该挖矿操作" };
          }
          return undefined;
        },
      };
    },
  };
}
