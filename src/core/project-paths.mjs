import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Existing installations may still configure their data directories with the previous prefix.
export function controlMeEnv(key) {
  return process.env[`CONTROLME_${key}`]?.trim() || process.env[`MC_AI_${key}`]?.trim();
}
