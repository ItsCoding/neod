import { NeoError } from "@neo/shared";
import { TRPCError } from "@trpc/server";
import { type ToolCtx, ToolFailure } from "../registry.js";

// What the notes and settings tools share: they call the existing routers through the owner's session (`ctx.caller`), so every
// guard of those routers applies, and a refusal of a router becomes a sentence the model may read.

/** The longest refusal text that is passed on to the model. */
const MAX_MESSAGE = 300;

/** Ends the call when the run was stopped; a tool calls this between its steps. */
export function checkpoint(ctx: Pick<ToolCtx, "signal">): void {
	if (ctx.signal.aborted) throw new ToolFailure("The run was stopped.");
}

/**
 * The refusal of a router or service as a `ToolFailure` (its text is written for the owner: "Please sign in again to continue",
 * "No such page"), or the error itself when it is not an expected one (the registry then gives the model "The tool failed." and
 * logs the detail). An input that a router's schema refuses becomes one fixed sentence: tRPC's text for it is a JSON dump.
 */
export function asFailure(error: unknown): unknown {
	if (error instanceof ToolFailure) return error;
	const known =
		error instanceof NeoError
			? error
			: error instanceof TRPCError && error.cause instanceof NeoError
				? error.cause
				: undefined;
	if (known && known.code !== "INTERNAL")
		return new ToolFailure(known.message.slice(0, MAX_MESSAGE));
	if (error instanceof TRPCError && error.code === "BAD_REQUEST")
		return new ToolFailure("That input is not valid.");
	if (error instanceof TRPCError && error.code === "UNAUTHORIZED")
		return new ToolFailure("The owner is not signed in.");
	return error;
}

/** Runs a call on the owner's session and turns an expected refusal into a `ToolFailure`. */
export async function asOwner<T>(
	ctx: Pick<ToolCtx, "signal">,
	call: () => Promise<T> | T,
): Promise<T> {
	checkpoint(ctx);
	try {
		return await call();
	} catch (error) {
		throw asFailure(error);
	}
}

/** True for a plain object (not null, not an array). */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
