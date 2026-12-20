import { NeoError, type ToolRisk } from "@neo/shared";
import { vi } from "vitest";
import {
	createRegistry,
	type Registry,
	registerToolModules,
	type ToolCtx,
	type ToolModule,
	type ToolResult,
} from "../src/assistant/registry.js";
import type { Context } from "../src/context.js";
import { appRouter } from "../src/routers/index.js";

// Tests of one tool module: the module registers on a real registry, and a call goes the way the turn takes it (the registry's
// input schema, then the class of the call, then `execute` with a `ToolCtx`), without the model in between.

export interface AuditRow {
	action: string;
	target?: string;
}

/** The owner's session context for the real routers, over the services a test hands in. */
export function ownerContext(parts: {
	db: unknown;
	features: string[];
	services: Record<string, unknown>;
	now?: number;
}): Context {
	const now = parts.now ?? 1_800_000_000_000;
	return {
		session: {
			id: "s1",
			ownerId: "owner",
			expiresAt: now + 30 * 24 * 3_600_000,
		},
		ip: "10.0.0.9",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: "https",
		listener: "internal",
		origin: "https://neo.lab.example.test",
		policy: { transportMode: () => "gateway" },
		services: parts.services,
		deps: {
			db: parts.db,
			clock: () => now,
			config: { features: parts.features },
			auth: {
				isActive: () => true,
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
	} as unknown as Context;
}

export const callerFor = (ctx: Context): ToolCtx["caller"] =>
	appRouter.createCaller(ctx);

/** A `ToolCtx` with every part a notes or settings tool may touch. */
export function toolCtx(
	caller: unknown,
	over: Partial<ToolCtx> = {},
): ToolCtx & { audits: AuditRow[]; abort(): void } {
	const controller = new AbortController();
	const audits: AuditRow[] = [];
	return {
		chatId: "chat1",
		runId: "run1",
		signal: controller.signal,
		caller: caller as ToolCtx["caller"],
		audit: (action, target) => audits.push({ action, target }),
		access: () => undefined,
		machines: {
			granted: () => false,
			created: () => undefined,
			active: () => undefined,
			setActive: () => undefined,
		},
		shots: { save: vi.fn(async () => ({ id: "shot" })) },
		ownerControls: () => false,
		emit: () => undefined,
		web: { status: () => ({ scope: null, searchesLeft: 20, fetchesLeft: 20 }) },
		...over,
		audits,
		abort: () => controller.abort(),
	};
}

export interface Called {
	/** The class the call would get (the function form is run on the parsed input). */
	risk: ToolRisk;
	result: ToolResult;
}

/** A registry holding one tool module. */
export function registryOf(
	module: ToolModule,
	deps: Record<string, unknown> = {},
): Registry {
	const registry = createRegistry();
	registerToolModules(registry, deps, [module]);
	return registry;
}

/** The class of a call, as the turn finds it: the tool's schema parses the raw input, then `risk` (or its function) is read. */
export function riskOf(
	registry: Registry,
	name: string,
	raw: unknown,
): ToolRisk {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	const input = def.input.parse(raw);
	return typeof def.risk === "function" ? def.risk(input) : def.risk;
}

/** Runs a tool the way the turn does and returns the class and the result. Refused input throws the schema's error. */
export async function callTool(
	registry: Registry,
	name: string,
	raw: unknown,
	ctx: ToolCtx,
): Promise<Called> {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	const input = def.input.parse(raw);
	const risk = typeof def.risk === "function" ? def.risk(input) : def.risk;
	return { risk, result: await def.execute(input, ctx) };
}
