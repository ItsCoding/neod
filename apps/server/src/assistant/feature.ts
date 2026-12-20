import { NeoError } from "@neo/shared";
import type { Context } from "../context.js";

/**
 * The Assistant service of a request. With the feature off the router does not exist as far as the caller can tell (NOT_FOUND).
 * Shared by `router.ts` and its sub-routers (memory, settings, API key).
 */
export function assistantOf(ctx: Context) {
	const assistant = ctx.services.assistant;
	if (!ctx.deps.config.features.includes("assistant") || !assistant)
		throw new NeoError("NOT_FOUND", "Not found");
	return assistant;
}
