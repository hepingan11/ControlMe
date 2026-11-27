import { attackEntity, getState, scanCombatTargets, stopAtomicOperation } from "../minecraft/minecraft-mod-api.mjs";
import { ATTACK_ENTITY_SCHEMA, COMBAT_TARGETS_SCHEMA } from "../minecraft/minecraft-combat-schema.mjs";
import { registerOperationTool } from "./minecraft-operation-tool.mjs";

export const COMBAT_INSTRUCTIONS = "For an explicit request to fight hostile mobs, scan combat_targets first. When asked to fight or clear nearby mobs or a group, send one attack_entity call with the scan's dimension and a targets array containing the entityId and entityUuid of every returned mob matching the request (up to 24). For a specifically requested single mob, send its top-level entityId, entityUuid and dimension. Use mode bow, crossbow or melee when specified, otherwise use auto. Report confirmed defeats from defeatedCount or targets with state defeated, and reserve full success for combat.state completed. Use stop_combat for an explicit request to stop fighting.";

export function registerCombatTools(registry, { taskState } = {}) {
  registry.register({
    name: "minecraft_stop_combat",
    description: "停止当前窗口的战斗，包括自动反击。",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async (_args, { window }) => {
      const { combat } = await getState(window);
      if (!combat?.active) return { ok: true, stopped: false };
      const result = await stopAtomicOperation(window, "combat", combat.id);
      if (result.combat?.id !== combat.id || result.combat.active) throw new Error("尚未确认战斗结束");
      return { ...result, stopped: result.combat.state === "cancelled" };
    },
  });
  registry.register({
    name: "minecraft_combat_targets",
    description: "查看当前维度 16 格内可攻击的敌对生物。返回每个目标的 entityId、entityUuid 和 dimension。",
    parameters: COMBAT_TARGETS_SCHEMA,
    readOnly: true,
    handler: (args, { window }) => scanCombatTargets(window, args),
  });
  return registerOperationTool(registry, {
    name: "minecraft_attack_entity",
    description: "攻击由 minecraft_combat_targets 返回的一只或多只敌对生物。指定单个目标的 ID 和 UUID，或用 targets 数组提交一组目标。返回逐个目标的战斗结果。",
    parameters: ATTACK_ENTITY_SCHEMA,
    run: attackEntity,
    kind: "combat",
    resultKey: "combat",
  }, { taskState });
}
