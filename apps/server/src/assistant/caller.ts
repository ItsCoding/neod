import { NeoError } from "@neo/shared";
import type { ToolCtx } from "./registry.js";

// The router caller of a tool (spec 3, 4 and 7.2). It is the owner's session through the existing routers, with one thing added:
// the Assistant's own router is out of reach, by every spelling (a tool that reached `approve` could answer its own call).
// It sits in front of every tool, so no tool module handles the rule itself.

export interface ToolCallerDeps {
	/** A new router caller of the owner's session. Built for each attempt, so a login that was renewed in the meantime counts. */
	make(): object;
}

const REFUSED_ASSISTANT = "A tool cannot use the Assistant's own controls";
const REFUSED_PATH = "That is not a router path a tool can use";

/** A router path is a name made of letters, digits and underscores that starts with a letter: no dots, no `_def`. */
const SEGMENT = /^[A-Za-z][A-Za-z0-9_]*$/;
/** Names every object or function has: never a procedure, and a way to wander off the router. */
const INHERITED = new Set(["call", "apply", "bind"]);

export function toolCaller(deps: ToolCallerDeps): ToolCtx["caller"] {
	const invoke = (path: string[], args: unknown[]): unknown => {
		let target: unknown = deps.make();
		for (const segment of path)
			target = (target as Record<string, unknown>)[segment];
		return (target as (...a: unknown[]) => unknown)(...args);
	};

	const node = (path: string[]): unknown =>
		new Proxy(() => undefined, {
			get(_target, property) {
				// Symbols and `then`: nothing, so awaiting or logging the caller does not look like a call.
				if (typeof property === "symbol" || property === "then")
					return undefined;
				if (path.length === 0 && property === "assistant")
					throw new NeoError("FORBIDDEN", REFUSED_ASSISTANT);
				// tRPC joins the segments of a path with dots, so `caller["assistant.approve"]` would reach the router too.
				if (property.startsWith("assistant."))
					throw new NeoError("FORBIDDEN", REFUSED_ASSISTANT);
				if (
					!SEGMENT.test(property) ||
					property in Object.prototype ||
					INHERITED.has(property)
				)
					throw new NeoError("FORBIDDEN", REFUSED_PATH);
				return node([...path, property]);
			},
			apply(_target, _this, args) {
				if (path.length === 0) throw new NeoError("FORBIDDEN", REFUSED_PATH);
				// Async, so a throw of the call reaches the tool as a rejection, as every router call does.
				return (async () => invoke(path, args))();
			},
			has: () => false,
			ownKeys: () => [],
			getPrototypeOf: () => null,
		});
	return node([]) as ToolCtx["caller"];
}
