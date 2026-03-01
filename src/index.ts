/**
 * paprika-recipe-cli - Unofficial CLI for Paprika Recipe Manager
 *
 * @packageDocumentation
 */

export { PaprikaClient } from "./api.js";
export { loadConfig, saveConfig, requireConfig, getConfigPath } from "./config.js";
export type { PaprikaConfig, GroceryItemInput, MealInput } from "./types.js";
export * from "./types.js";
