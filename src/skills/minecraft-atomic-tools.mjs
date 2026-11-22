import { scanBlocks, moveTo, breakBlock, placeBlock } from "../minecraft/minecraft-mod-api.mjs";
import { SCAN_BLOCKS_SCHEMA, MOVE_TO_SCHEMA, BREAK_BLOCK_SCHEMA, PLACE_BLOCK_SCHEMA } from "../minecraft/minecraft-atomic-schema.mjs";
import { registerOperationTool } from "./minecraft-operation-tool.mjs";

/** Production registration is reused by integration tests. No model-generated code runs here. */
export function registerAtomicTools(registry, { taskState = null, scan = scanBlocks, mine = breakBlock } = {}) {
  registry.register({
    name: "minecraft_scan_blocks", readOnly: true,
    description: "Scans loaded blocks within a bounded horizontal radius up to 64 and vertical radius up to 32; hidden blocks may be reported but are not automatically reachable.",
    parameters: SCAN_BLOCKS_SCHEMA,
    handler: (args, context) => scan(context.window, args),
  });
  for (const [name, parameters, run, description] of [
    ["minecraft_move_to", MOVE_TO_SCHEMA, moveTo, "安全步行到指定坐标附近并等待结束。最多 32 格、60 秒；不挖掘、不放置，无路返回失败。dimension 来自观察或扫描。"],
    ["minecraft_break_block", BREAK_BLOCK_SCHEMA, mine, "按正常速度破坏目标。高处够不到时可临时垫高，完成后回收垫块。必须提供扫描得到的 dimension 和 expectedBlockId；禁止挖脚下的原有方块。"],
    ["minecraft_place_block", PLACE_BLOCK_SCHEMA, placeBlock, "用背包中的 itemId 放置目标方块。高处够不到时可临时垫高，完成后回收垫块。face 是相邻支撑面的朝向，默认 up。"],
  ]) {
    registerOperationTool(registry, { name, description, parameters, run,
      kind: name === "minecraft_move_to" ? "move" : "block_action", resultKey: name === "minecraft_move_to" ? "move" : "action" }, { taskState });
  }
  registerOperationTool(registry, {
    name: "minecraft_pillar",
    description: "垫高高：在当前站位安全跳放临时方块，处理一个高处放置或破坏目标，再逐层回收垫块。根据 action 提供对应的坐标及材料或预期方块。",
    parameters: {
      ...PLACE_BLOCK_SCHEMA,
      properties: {
        ...PLACE_BLOCK_SCHEMA.properties,
        action: { type: "string", enum: ["break", "place"] },
        expectedBlockId: BREAK_BLOCK_SCHEMA.properties.expectedBlockId,
      },
      required: ["action", "x", "y", "z", "dimension"],
    },
    run: (window, { action, ...args }, options) => (action === "break" ? mine : placeBlock)(window, args, options),
    kind: "block_action",
    resultKey: "action",
  }, { taskState });
  return registry;
}
