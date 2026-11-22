// Shared by backend tool registration and direct Mod API wrappers.
const blockId = { type: "string", pattern: "^minecraft:[a-z0-9_./-]+$", maxLength: 128 };
const position = {
  x: { type: "integer", minimum: -30000000, maximum: 30000000 },
  y: { type: "integer", minimum: -64, maximum: 320 },
  z: { type: "integer", minimum: -30000000, maximum: 30000000 },
};
const dimension = { type: "string", pattern: "^[a-z0-9_.-]+:[a-z0-9_./-]+$", maxLength: 128 };
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });

const scanRange = {
  radius: { type: "integer", minimum: 1, maximum: 64 },
  verticalRadius: { type: "integer", minimum: 1, maximum: 32 },
};
export const SCAN_RANGE_SCHEMA = schema(scanRange, ["radius", "verticalRadius"]);
export const DEFAULT_SCAN_RANGE = Object.freeze({ radius: scanRange.radius.maximum, verticalRadius: scanRange.verticalRadius.maximum });

export const SCAN_BLOCKS_SCHEMA = schema({
  ...position,
  ...scanRange,
  blocks: { type: "array", minItems: 1, maxItems: 16, items: blockId },
  maxResults: { type: "integer", minimum: 1, maximum: 256 },
});
export const BREAK_BLOCK_SCHEMA = schema({ ...position, dimension, expectedBlockId: blockId, naturalLeaf: { type: "boolean" } }, ["x", "y", "z", "dimension", "expectedBlockId"]);
export const PLACE_BLOCK_SCHEMA = schema({
  ...position, dimension, itemId: blockId,
  face: { type: "string", enum: ["up", "down", "north", "south", "east", "west"] },
}, ["x", "y", "z", "dimension", "itemId"]);
export const MOVE_TO_SCHEMA = schema({ ...position, dimension, distance: { type: "number", minimum: 0.5, maximum: 3 } }, ["x", "y", "z", "dimension"]);
