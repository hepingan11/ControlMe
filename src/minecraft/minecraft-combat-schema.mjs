const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

export const COMBAT_TARGETS_SCHEMA = object({
  radius: { type: "integer", minimum: 1, maximum: 16 },
});

const targetIdentity = {
  entityId: { type: "integer", minimum: 1, maximum: 2147483647 },
  entityUuid: { type: "string", pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$" },
};

export const ATTACK_ENTITY_SCHEMA = {
  ...object({
    ...targetIdentity,
    targets: { type: "array", minItems: 1, maxItems: 24, items: object(targetIdentity, ["entityId", "entityUuid"]) },
    dimension: { type: "string", pattern: "^[a-z0-9_.-]+:[a-z0-9_./-]+$", maxLength: 128 },
    mode: { type: "string", enum: ["auto", "melee", "bow", "crossbow"] },
  }, ["dimension"]),
  oneOf: [{ required: ["entityId", "entityUuid"] }, { required: ["targets"] }],
};
