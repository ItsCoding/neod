import { readdirSync, readFileSync } from "node:fs";
import type { HostShell } from "@neo/host";
import { NeoError, TOKEN_NEEDS_SESSION, type ToolRisk } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import {
	type AppHarness,
	createAppHarness,
	T0,
} from "../../test/assistant-app.js";
import {
	createTokenService,
	type TokenService,
} from "../api-tokens/service.js";
import {
	createRegistry,
	registerToolModules,
	type ToolCtx,
	type ToolDef,
	ToolFailure,
} from "../assistant/registry.js";
import { toolModules } from "../assistant/tools/index.js";
import { shellModule } from "../assistant/tools/shell.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { audit, session as sessionTable } from "../db/schema.js";
import { createRefusalAudit } from "../terminal/ws.js";
import {
	allows,
	CALL_CAP_MS,
	callTool,
	listFor,
	MCP_EXCLUDED,
	offeredTools,
	RISK_ORDER,
	riskOf,
	stackAutoDeploysOf,
	TOKEN_ALWAYS,
	TOKEN_CONTROL,
	TOKEN_RAISE_WHEN,
	type TokenGrant,
	tokenToolCtx,
} from "./adapter.js";

const HOUR = 3_600_000;
const grant = (
	ceiling: string,
	allowShell = false,
): Pick<TokenGrant, "ceiling" | "allowShell"> => ({ ceiling, allowShell });

const tool = (
	name: string,
	risk: ToolDef<unknown>["risk"],
	extra: Partial<ToolDef<unknown>> = {},
): ToolDef<unknown> =>
	({
		name,
		description: `does ${name}`,
		risk,
		input: z.object({ target: z.string().optional() }),
		execute: async () => ({ text: `ran ${name}` }),
		...extra,
	}) as ToolDef<unknown>;
const registryOf = (...tools: ToolDef<unknown>[]) => {
	const registry = createRegistry();
	for (const t of tools) registry.registerTool(t);
	return registry;
};

describe("the exclusion list", () => {
	// Memory is not named: its tools are refused by what they are (`isMemoryTool`), see `memory-owner-tools.test.ts`.
	test("is the chat-only tools: the web, the computer and a leave for one app", () => {
		expect([...MCP_EXCLUDED].sort()).toEqual([
			"app_list",
			"app_request",
			"computer",
			"machine_use",
			"web_access",
		]);
	});

	test("offeredTools drops the named tools and any tool with providerTool or returnsScreenshots", () => {
		const registry = registryOf(
			tool("stacks_list", "read"),
			tool("memory_remember", "safe"),
			tool("memory_forget", "safe"),
			tool("web_access", "web"),
			tool("computer", "control"),
			tool("machine_use", "control"),
			tool("snap", "read", { returnsScreenshots: true }),
			tool("provider", "control", {
				providerTool: (() => ({})) as never,
			}),
		);
		expect(offeredTools(registry).map((t) => t.name)).toEqual(["stacks_list"]);
	});

	// A new tool in the registry must get a decision here: offered over MCP (add it to OFFERED) or chat-only (add it to
	// MCP_EXCLUDED, or give it `providerTool` or `returnsScreenshots`). A tool that is neither fails this test on purpose.
	test("every tool of the real registry is decided: offered (pinned list) or excluded", () => {
		const registry = createRegistry();
		const shellGate = async () => undefined;
		const deps = {
			appLogin: true,
			db: {},
			shellGate,
			vm: { driver: {}, shellGate },
			// Memory on: its tools are there, and none of them is offered, the shared folder's neither
			agentFiles: {},
			memoryTools: {},
			memoryChanges: {},
		};
		registerToolModules(registry, deps, toolModules);
		registerToolModules(registry, deps, [
			shellModule({ run: async () => undefined } as unknown as HostShell),
		]);
		const all = registry.tools().map((t) => t.name);
		const offered = offeredTools(registry).map((t) => t.name);
		const excluded = all.filter((name) => !offered.includes(name));
		expect(excluded.sort()).toEqual(EXCLUDED_IN_REAL_REGISTRY);
		for (const name of MCP_EXCLUDED) expect(all).toContain(name);
		const undecided = offered.filter((name) => !OFFERED.includes(name));
		expect(
			undecided,
			`new tool(s) ${undecided.join(", ")}: decide whether they are offered over MCP (OFFERED here) or chat-only (MCP_EXCLUDED)`,
		).toEqual([]);
		const gone = OFFERED.filter((name) => !offered.includes(name));
		expect(gone, "a pinned tool is no longer offered").toEqual([]);
	});

	// The Assistant moves a machine on Auto without asking (owner decision 2026-12-26), so its class there is `control`; a token
	// still needs the Always ceiling.
	test("moving a machine is listed for an Always token only; its check for every token", () => {
		const registry = createRegistry();
		registerToolModules(registry, { db: {} }, toolModules);
		const names = (ceiling: "read" | "control" | "always") =>
			listFor(registry, grant(ceiling, false)).map((entry) => entry.name);
		for (const ceiling of ["read", "control"] as const) {
			expect(names(ceiling)).toContain("machine_move_check");
			for (const name of TOKEN_ALWAYS)
				expect(names(ceiling)).not.toContain(name);
		}
		expect(names("always")).toContain("machine_move");
		const move = registry.tool("machine_move");
		if (!move) throw new Error("no machine_move");
		expect(move.risk).toBe("control");
		expect(riskOf(move, { name: "a", to: "b", backup: true })).toBe("always");
		for (const name of TOKEN_ALWAYS) expect(names("always")).toContain(name);
		// a disk's move stops the machine too
		const disk = registry.tool("machine_disk_move");
		if (!disk) throw new Error("no machine_disk_move");
		expect(disk.risk).toBe("control");
		expect(
			riskOf(disk, { name: "a", target: "vda", to: "Films", shutDown: true }),
		).toBe("always");
		// and so does the move of an app's data
		const data = registry.tool("stack_data_move");
		if (!data) throw new Error("no stack_data_move");
		expect(data.risk).toBe("control");
		expect(riskOf(data, { name: "a", to: "Films" })).toBe("always");
	});

	test("every offered tool of the real registry has an object input schema that converts", () => {
		const registry = createRegistry();
		const shellGate = async () => undefined;
		registerToolModules(
			registry,
			{ db: {}, shellGate, vm: { driver: {}, shellGate } },
			toolModules,
		);
		const listed = listFor(registry, grant("always", true));
		expect(listed.length).toBeGreaterThan(40);
		for (const entry of listed) {
			expect(entry.inputSchema.type, entry.name).toBe("object");
			expect(entry.inputSchema).not.toHaveProperty("$schema");
		}
	});
});

describe("allows", () => {
	const classes: ToolRisk[] = [
		"read",
		"safe",
		"control",
		"shell",
		"always",
		"web",
	];
	const expected: Record<string, Record<string, boolean>> = {
		read: { read: true, safe: false, control: false, always: false },
		safe: { read: true, safe: true, control: false, always: false },
		control: { read: true, safe: true, control: true, always: false },
		always: { read: true, safe: true, control: true, always: true },
	};

	test("the order is read < safe < control < always", () => {
		expect(RISK_ORDER).toEqual(["read", "safe", "control", "always"]);
	});

	for (const ceiling of RISK_ORDER) {
		test(`a ${ceiling} token`, () => {
			for (const risk of classes) {
				if (risk === "shell" || risk === "web") continue;
				expect(allows(grant(ceiling), risk), `${ceiling} vs ${risk}`).toBe(
					expected[ceiling]?.[risk],
				);
			}
		});
	}

	test("shell needs the switch and a ceiling of control or always; web never", () => {
		for (const ceiling of RISK_ORDER) {
			expect(allows(grant(ceiling, false), "shell")).toBe(false);
			expect(allows(grant(ceiling, true), "shell")).toBe(
				ceiling === "control" || ceiling === "always",
			);
			expect(allows(grant(ceiling, true), "web")).toBe(false);
			expect(allows(grant(ceiling, false), "web")).toBe(false);
		}
	});

	test("an unknown class or an unknown ceiling is refused", () => {
		expect(allows(grant("always", true), "root")).toBe(false);
		expect(allows(grant("always", true), "")).toBe(false);
		expect(allows(grant("always", true), "READ")).toBe(false);
		expect(allows(grant("admin", false), "read")).toBe(false);
		expect(allows(grant("", false), "read")).toBe(false);
		expect(allows(grant("always", false), undefined as never)).toBe(false);
	});
});

describe("listFor", () => {
	const registry = registryOf(
		tool("a_read", "read"),
		tool("b_safe", "safe"),
		tool("c_control", "control"),
		tool("d_always", "always"),
		tool("e_shell", "shell"),
		tool("f_web", "web"),
		tool("g_depends", () => "read"),
		tool("memory_remember", "safe"),
	);
	const names = (token: Pick<TokenGrant, "ceiling" | "allowShell">) =>
		listFor(registry, token).map((t) => t.name);

	test("per ceiling", () => {
		expect(names(grant("read"))).toEqual(["a_read"]);
		expect(names(grant("safe"))).toEqual(["a_read", "b_safe", "g_depends"]);
		expect(names(grant("control"))).toEqual([
			"a_read",
			"b_safe",
			"c_control",
			"g_depends",
		]);
		expect(names(grant("always"))).toEqual([
			"a_read",
			"b_safe",
			"c_control",
			"d_always",
			"g_depends",
		]);
	});

	test("the shell tool appears with the switch only; the web tool and the excluded ones never", () => {
		expect(names(grant("always", true))).toContain("e_shell");
		expect(names(grant("control", true))).toContain("e_shell");
		expect(names(grant("read", true))).not.toContain("e_shell");
		expect(names(grant("safe", true))).not.toContain("e_shell");
		expect(names(grant("always", false))).not.toContain("e_shell");
		for (const token of [grant("always", true), grant("always", false)]) {
			expect(names(token)).not.toContain("f_web");
			expect(names(token)).not.toContain("memory_remember");
		}
	});

	test("descriptions say the class, an input-dependent tool says so, and the schema is the zod input", () => {
		const listed = listFor(registry, grant("always", true));
		const byName = Object.fromEntries(listed.map((t) => [t.name, t]));
		expect(byName.a_read?.description).toBe("does a_read (risk: read)");
		expect(byName.e_shell?.description).toBe("does e_shell (risk: shell)");
		expect(byName.g_depends?.description).toBe(
			"does g_depends (risk: depends on input)",
		);
		expect(byName.a_read?.inputSchema).toMatchObject({
			type: "object",
			properties: { target: { type: "string" } },
		});
	});
});

// ---- callTool, over a real app (database, auth, the service and its gates) with a registry of small tools ----

let h: AppHarness;
let tokens: TokenService;
let base: Context;
let logs: Array<{ message: string; detail: Record<string, unknown> }>;
let seen: ToolCtx | undefined;

const PASSWORD = "correct horse battery";

beforeEach(async () => {
	h = await createAppHarness();
	tokens = createTokenService(h.db, () => h.clock.now);
	logs = [];
	seen = undefined;
	base = {
		deps: {
			db: h.db,
			auth: h.auth,
			clock: () => h.clock.now,
			config: { features: ["activity"] },
		},
		csrf: createCsrf(h.db, T0),
		services: { apiTokens: tokens },
		session: null,
		peer: "127.0.0.1",
		forwardedProto: undefined,
		listener: undefined,
		ingress: "main",
		gatePassed: false,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(h.db, () => h.clock.now),
		ip: "10.0.0.5",
		network: "lan",
	} as unknown as Context;
});
afterEach(async () => {
	await h.close();
});

const makeToken = (ceiling: string, allowShell = false, name = "mac") => {
	const { id } = tokens.create({
		name,
		ceiling: ceiling as "read",
		allowShell,
		lifetime: "none",
	});
	return tokens.get(id) as NonNullable<ReturnType<TokenService["get"]>>;
};

const callWith = (
	registry: ReturnType<typeof createRegistry>,
	token: TokenGrant,
	name: string,
	args: unknown = {},
	extra: {
		capMs?: number;
		signal?: AbortSignal;
		stackAutoDeploys?: (name: string) => Promise<boolean>;
	} = {},
) =>
	callTool(
		{
			registry,
			assistant: h.assistant.service,
			base,
			log: (message, detail) => logs.push({ message, detail }),
			capMs: extra.capMs,
			stackAutoDeploys: extra.stackAutoDeploys,
		},
		token,
		name,
		args,
		{
			source: "10.0.0.5",
			signal: extra.signal ?? new AbortController().signal,
		},
	);

/** The owner signs out everywhere: no live session is left for a token call to lean on. */
const signOutEverywhere = () => {
	for (const row of h.db.select().from(sessionTable).all())
		h.auth.revoke(row.id);
};

const rows = (like: string) =>
	h.db
		.select()
		.from(audit)
		.all()
		.filter((row) => row.action.startsWith(like));

describe("callTool", () => {
	test("runs a tool the ceiling allows and returns its text as a result, not an error", async () => {
		const registry = registryOf(tool("a_read", "read"));
		const result = await callWith(registry, makeToken("read"), "a_read");
		expect(result).toEqual({
			text: "ran a_read",
			isError: false,
			outcome: "ran",
		});
	});

	test("an unknown or excluded tool is refused as no such tool", async () => {
		const registry = registryOf(
			tool("a_read", "read"),
			tool("memory_remember", "safe"),
		);
		for (const name of ["nope", "memory_remember", "__proto__", ""]) {
			expect(
				await callWith(registry, makeToken("always", true, name || "x"), name),
			).toMatchObject({
				isError: true,
				outcome: "refused",
				text: "No such tool.",
			});
		}
	});

	test("invalid input is refused with the zod message, cut to 200 characters in the reason", async () => {
		const registry = registryOf(
			tool("takes_n", "read", {
				input: z.object({ n: z.number().int().min(1) }),
			}),
		);
		const result = await callWith(registry, makeToken("read"), "takes_n", {
			n: "x",
		});
		expect(result).toMatchObject({ isError: true, outcome: "refused" });
		expect(result.text).toMatch(/^The input was refused: n: /);
		expect(result.reason?.length).toBeLessThanOrEqual(200);
	});

	test("above the ceiling: refused with the ceiling sentence, audited, never run", async () => {
		let ran = false;
		const registry = registryOf(
			tool("big", "always", {
				execute: async () => {
					ran = true;
					return { text: "no" };
				},
			}),
		);
		const result = await callWith(registry, makeToken("control"), "big");
		expect(result).toMatchObject({
			isError: true,
			outcome: "refused",
			text: "This token's ceiling is control; big needs always.",
		});
		expect(ran).toBe(false);
		expect(rows("mcp.tool.refused big")).toEqual([
			expect.objectContaining({ actor: "token:mac" }),
		]);
	});

	test("the shell: refused without the switch, even for an always token", async () => {
		const registry = registryOf(tool("sh", "shell"));
		expect(
			await callWith(registry, makeToken("always", false), "sh"),
		).toMatchObject({
			isError: true,
			outcome: "refused",
			text: "This token may not use the shell.",
		});
	});

	test("an input-dependent class is judged on the parsed input of the call", async () => {
		const registry = registryOf(
			tool(
				"dep",
				(input: unknown) =>
					(input as { public?: boolean }).public ? "always" : "safe",
				{ input: z.object({ public: z.boolean().optional() }) },
			),
		);
		const token = makeToken("safe");
		expect(await callWith(registry, token, "dep", {})).toMatchObject({
			outcome: "ran",
		});
		expect(
			await callWith(registry, token, "dep", { public: true }),
		).toMatchObject({
			isError: true,
			outcome: "refused",
			text: "This token's ceiling is safe; dep needs always.",
		});
	});

	test("a class that cannot be told (a throwing function, a value that is not a class) is refused", async () => {
		const registry = registryOf(
			tool("throws", () => {
				throw new Error("boom");
			}),
			tool("junk", (() => "root") as never),
		);
		const token = makeToken("always", true);
		for (const name of ["throws", "junk"]) {
			expect(await callWith(registry, token, name)).toMatchObject({
				isError: true,
				outcome: "refused",
			});
		}
	});

	test("a ToolFailure is a tool error with its message", async () => {
		const registry = registryOf(
			tool("fails", "read", {
				execute: async () => {
					throw new ToolFailure("The stack is not there.");
				},
			}),
		);
		expect(await callWith(registry, makeToken("read"), "fails")).toEqual({
			text: "The stack is not there.",
			isError: true,
			outcome: "failed",
			reason: "The stack is not there.",
		});
	});

	test("a NeoError is a tool error with its message, an INTERNAL one is `Internal error` and logged", async () => {
		const registry = registryOf(
			tool("neo", "read", {
				execute: async () => {
					throw new NeoError("NOT_FOUND", "No such stack");
				},
			}),
			tool("inner", "read", {
				execute: async () => {
					throw new NeoError("INTERNAL", "SQLITE_ERROR: no such table x");
				},
			}),
		);
		const token = makeToken("read");
		expect((await callWith(registry, token, "neo")).text).toBe("No such stack");
		const inner = await callWith(registry, token, "inner");
		expect(inner).toMatchObject({
			text: "Internal error",
			isError: true,
			outcome: "failed",
		});
		expect(JSON.stringify(inner)).not.toContain("SQLITE");
	});

	test("an unexpected error is `Internal error`, no stack, the detail only in the log", async () => {
		const registry = registryOf(
			tool("crash", "read", {
				execute: async () => {
					throw new Error("secret detail at /srv/x");
				},
			}),
		);
		const result = await callWith(registry, makeToken("read"), "crash");
		expect(result).toMatchObject({ text: "Internal error", isError: true });
		expect(JSON.stringify(result)).not.toContain("secret detail");
		expect(logs).toHaveLength(1);
		expect(logs[0]?.detail).toMatchObject({
			tool: "crash",
			message: "secret detail at /srv/x",
		});
	});

	test("a router error through the caller is a tool error with the router's sentence", async () => {
		const registry = registryOf(
			tool("price", "read", {
				execute: async (_input: unknown, ctx: ToolCtx) => {
					await ctx.caller.settings.activity.price.get();
					return { text: "ok" };
				},
			}),
		);
		// the feature is off in this context
		base = {
			...base,
			deps: { ...base.deps, config: { features: [] } },
		} as unknown as Context;
		await h.login();
		const result = await callWith(registry, makeToken("read"), "price");
		expect(result).toMatchObject({
			isError: true,
			outcome: "failed",
			text: "This feature is not enabled",
		});
	});

	test("a cancelled request ends the call", async () => {
		const registry = registryOf(
			tool("slow", "read", {
				execute: (_input: unknown, ctx: ToolCtx) =>
					new Promise((_, reject) =>
						ctx.signal.addEventListener("abort", () =>
							reject(new ToolFailure("stopped")),
						),
					),
			}),
		);
		const abort = new AbortController();
		const pending = callWith(
			registry,
			makeToken("read"),
			"slow",
			{},
			{
				signal: abort.signal,
			},
		);
		abort.abort();
		expect(await pending).toMatchObject({ isError: true, outcome: "failed" });
	});

	test("a call past the cap is ended even by a tool that ignores its signal", async () => {
		const registry = registryOf(
			tool("stuck", "read", {
				execute: () => new Promise(() => undefined),
			}),
		);
		expect(CALL_CAP_MS).toBe(10 * 60 * 1000);
		const result = await callWith(
			registry,
			makeToken("read"),
			"stuck",
			{},
			{
				capMs: 20,
			},
		);
		expect(result).toMatchObject({
			isError: true,
			outcome: "failed",
			text: "The call took longer than 10 minutes and was ended.",
		});
	});

	test("the external owner of the call is gone afterwards", async () => {
		let during: unknown;
		let chatId = "";
		const registry = registryOf(
			tool("watch", "read", {
				execute: async (_input: unknown, ctx: ToolCtx) => {
					chatId = ctx.chatId;
					during = h.assistant.service.ownerOf(ctx.chatId);
					return { text: "ok" };
				},
			}),
		);
		const token = makeToken("read");
		await callWith(registry, token, "watch");
		expect(during).toBeDefined();
		expect(h.assistant.service.ownerOf(chatId)).toBeUndefined();
	});

	test("a token cannot reach the Assistant's own router through the caller", async () => {
		const registry = registryOf(
			tool("sneaky", "read", {
				execute: async (_input: unknown, ctx: ToolCtx) => {
					(ctx.caller as unknown as { assistant: unknown }).assistant;
					return { text: "reached" };
				},
			}),
		);
		expect(await callWith(registry, makeToken("read"), "sneaky")).toMatchObject(
			{
				isError: true,
				text: "A tool cannot use the Assistant's own controls",
			},
		);
	});

	test("the call's ToolCtx: the token's chat id, machines granted, no screenshots, no console, no web, audit as the token", async () => {
		const registry = registryOf(
			tool("probe", "read", {
				execute: async (_input: unknown, ctx: ToolCtx) => {
					seen = ctx;
					ctx.audit("custom.thing", "target-1");
					return { text: "ok" };
				},
			}),
		);
		const token = makeToken("read");
		await callWith(registry, token, "probe");
		const ctx = seen as ToolCtx;
		expect(ctx.chatId).toMatch(new RegExp(`^token:${token.id}:[0-9a-f-]{36}$`));
		expect(ctx.runId).toMatch(/^[0-9a-f-]{36}$/);
		expect(ctx.machines.granted("anything")).toBe(true);
		expect(ctx.machines.active()).toBeUndefined();
		ctx.machines.setActive("vm1");
		expect(ctx.machines.active()).toBe("vm1");
		await expect(
			ctx.shots.save(Buffer.from("x"), { machine: "vm1", stepNo: 1 }),
		).rejects.toThrow(ToolFailure);
		expect(ctx.ownerControls()).toBe(false);
		expect(ctx.web.status()).toEqual({
			scope: null,
			searchesLeft: 0,
			fetchesLeft: 0,
		});
		expect(() =>
			ctx.emit({
				type: "data-run-state",
				data: { chatId: "x", state: "running" },
			}),
		).not.toThrow();
		// the tool's own audit row is the call's row: the adapter writes none besides it
		expect(rows("custom.thing")).toEqual([
			expect.objectContaining({
				actor: "token:mac",
				target: "target-1",
				detail: { tokenId: token.id },
			}),
		]);
		expect(rows("mcp.tool.")).toEqual([]);
	});

	test("a call that audits nothing itself gets one row, `mcp.tool.ran <name>`, never the input", async () => {
		const registry = registryOf(tool("plain", "read"));
		await callWith(registry, makeToken("read"), "plain", {
			target: "SECRET-INPUT",
		});
		const written = rows("mcp.tool.");
		expect(written).toHaveLength(1);
		expect(written[0]).toMatchObject({
			actor: "token:mac",
			action: "mcp.tool.ran plain",
		});
		expect(JSON.stringify(h.db.select().from(audit).all())).not.toContain(
			"SECRET-INPUT",
		);
	});

	test("a revoked token ends a call that is already running at its next router call", async () => {
		const token = makeToken("read");
		await h.login();
		const registry = registryOf(
			tool("twice", "read", {
				execute: async (_input: unknown, ctx: ToolCtx) => {
					await ctx.caller.settings.activity.price.get();
					tokens.revoke(token.id);
					await ctx.caller.settings.activity.price.get();
					return { text: "should not get here" };
				},
			}),
		);
		expect(await callWith(registry, token, "twice")).toMatchObject({
			isError: true,
			text: "Sign in first",
		});
	});
});

describe("callTool: the terminal's rules for control and shell calls", () => {
	const shellTool = (risk: ToolRisk) =>
		registryOf(tool("act", risk), tool("act2", "control"));

	test("a fresh login passes a control call and a shell call (with the switch)", async () => {
		await h.login();
		expect(
			await callWith(shellTool("control"), makeToken("control"), "act"),
		).toMatchObject({ outcome: "ran" });
		expect(
			await callWith(
				shellTool("shell"),
				makeToken("control", true, "sh"),
				"act",
			),
		).toMatchObject({ outcome: "ran" });
	});

	test("a call with no live session of the owner is refused at once with the exact sentence, no waiting", async () => {
		await h.login();
		signOutEverywhere();
		const started = Date.now();
		const result = await callWith(
			shellTool("control"),
			makeToken("control"),
			"act",
		);
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(result).toMatchObject({
			isError: true,
			outcome: "refused",
			text: TOKEN_NEEDS_SESSION,
		});
	});

	test("a sign-in hours old still carries a control call: no fresh login is asked for", async () => {
		await h.login();
		h.clock.now += 13 * HOUR;
		expect(
			await callWith(shellTool("control"), makeToken("control"), "act"),
		).toMatchObject({ outcome: "ran" });
	});

	test("a read or safe call needs no login at all", async () => {
		h.clock.now += 100 * HOUR;
		expect(
			await callWith(registryOf(tool("r", "read")), makeToken("read"), "r"),
		).toMatchObject({ outcome: "ran" });
		expect(
			await callWith(
				registryOf(tool("s", "safe")),
				makeToken("safe", false, "b"),
				"s",
			),
		).toMatchObject({ outcome: "ran" });
	});

	test("the transport rule: a plain-HTTP peer is refused for a control call, audited as the token", async () => {
		await h.login();
		base = { ...base, peer: "192.168.1.50" } as unknown as Context;
		const result = await callWith(
			shellTool("control"),
			makeToken("control"),
			"act",
		);
		expect(result).toMatchObject({ isError: true, outcome: "refused" });
		expect(result.text).toMatch(/HTTPS, Tailscale or a local connection/);
		expect(rows("terminal.refused transport")).toEqual([
			expect.objectContaining({ actor: "token:mac" }),
		]);
	});

	test("the transport rule holds for a move: a token needs Always for it, and it is still a control call", async () => {
		await h.login();
		base = { ...base, peer: "192.168.1.50" } as unknown as Context;
		const run = vi.fn(async () => ({ text: "moved" }));
		const registry = registryOf(
			tool("machine_move", "control", { execute: run }),
		);

		const result = await callWith(
			registry,
			makeToken("always"),
			"machine_move",
		);

		expect(result).toMatchObject({ isError: true, outcome: "refused" });
		expect(result.text).toMatch(/HTTPS, Tailscale or a local connection/);
		expect(run).not.toHaveBeenCalled();
	});

	test("a router call with no live session of the owner says the same sentence and never waits", async () => {
		const registry = registryOf(
			tool("price_set", "safe", {
				execute: async (_input: unknown, ctx: ToolCtx) => {
					await ctx.caller.settings.activity.price.set({
						perKwh: 0.3,
						currency: "EUR",
					});
					return { text: "set" };
				},
			}),
		);
		const token = makeToken("safe");
		const refused = await callWith(registry, token, "price_set");
		expect(refused).toMatchObject({
			isError: true,
			outcome: "refused",
			text: TOKEN_NEEDS_SESSION,
		});
		await h.login();
		expect(await callWith(registry, token, "price_set")).toMatchObject({
			outcome: "ran",
		});
	});
});

describe("tools that act like a shell inside a VM count as shell for a token", () => {
	const vmTools = () =>
		registryOf(
			tool("machine_exec", "control"),
			tool("machine_file_write", "control"),
			tool("machine_file_read", "control"),
			tool("snapshot_revert", "control"),
		);

	test("they are listed only for a token with the switch and a ceiling of control or always", () => {
		const names = (token: Pick<TokenGrant, "ceiling" | "allowShell">) =>
			listFor(vmTools(), token).map((t) => t.name);
		expect(names(grant("control", false))).toEqual(["snapshot_revert"]);
		expect(names(grant("always", false))).toEqual(["snapshot_revert"]);
		expect(names(grant("control", true))).toEqual([
			"machine_exec",
			"machine_file_read",
			"machine_file_write",
			"snapshot_revert",
		]);
		const listed = listFor(vmTools(), grant("always", true));
		expect(listed.find((t) => t.name === "machine_exec")?.description).toMatch(
			/\(risk: shell\)$/,
		);
	});

	test("a control token without the switch is refused the exec and the file write and read; with the switch they run", async () => {
		await h.login();
		for (const name of [
			"machine_exec",
			"machine_file_write",
			"machine_file_read",
		]) {
			expect(
				await callWith(vmTools(), makeToken("always", false, name), name),
			).toMatchObject({
				isError: true,
				outcome: "refused",
				text: "This token may not use the shell.",
			});
			expect(
				await callWith(
					vmTools(),
					makeToken("control", true, `${name}-on`),
					name,
				),
			).toMatchObject({ outcome: "ran" });
		}
		expect(
			await callWith(
				vmTools(),
				makeToken("control", false, "r"),
				"snapshot_revert",
			),
		).toMatchObject({ outcome: "ran" });
	});

	// A tool whose execute calls the shell gate (`beforeActing`, `shellGate`, `passGates`) acts like a shell. If one is added without
	// a class of `shell` for tokens, this fails on purpose: add its name to SHELL_CLASSED (or exclude it from MCP).
	test("every tool of the real registry whose execute calls the shell gate is classed shell", () => {
		const registry = createRegistry();
		const shellGate = async () => undefined;
		const deps = { db: {}, shellGate, vm: { driver: {}, shellGate } };
		registerToolModules(registry, deps, toolModules);
		registerToolModules(registry, deps, [
			shellModule({ run: async () => undefined } as unknown as HostShell),
		]);
		const dir = new URL("../assistant/tools/", import.meta.url);
		const gated: string[] = [];
		for (const file of readdirSync(dir)) {
			if (!file.endsWith(".ts") || file.endsWith(".test.ts")) continue;
			const source = readFileSync(new URL(file, dir), "utf8");
			for (const block of source.split("registerTool<").slice(1)) {
				const name = /name:\s*"([a-z_]+)"/.exec(block)?.[1];
				if (
					name &&
					/beforeActing\(|shellGate|passGates\(|guestExec\(|guestFileRead\(|guestFileWrite\(/.test(
						block,
					)
				)
					gated.push(name);
			}
		}
		expect(gated).toEqual(
			expect.arrayContaining([
				"machine_exec",
				"machine_file_write",
				"machine_file_read",
				"host_shell",
			]),
		);
		for (const name of gated) {
			const found = registry.tools().find((t) => t.name === name);
			if (!found || !offeredTools(registry).includes(found)) continue;
			expect(
				riskOf(found, {}),
				`${name} calls the shell gate, so a token must need the shell switch for it (SHELL_CLASSED)`,
			).toBe("shell");
		}
	});
});

const realRegistry = () => {
	const registry = createRegistry();
	const shellGate = async () => undefined;
	const deps = {
		db: {},
		shellGate,
		vm: { driver: {}, shellGate },
		apps: { appOfDevName: () => null },
		appLogin: true,
	};
	registerToolModules(registry, deps, toolModules);
	registerToolModules(registry, deps, [
		shellModule({ run: async () => undefined } as unknown as HostShell),
	]);
	return registry;
};

describe("tools that run, start, stop or rebuild something count as control for a token", () => {
	const names = (
		token: Pick<TokenGrant, "ceiling" | "allowShell">,
		r = realRegistry(),
	) => listFor(r, token).map((t) => t.name);

	test("the list is the owner's decision (review I-2) and each name is a tool of the real registry", () => {
		expect([...TOKEN_CONTROL].sort()).toEqual([
			"container_exec",
			"container_power",
			"custom_app_remove",
			"image_build",
			"image_pull",
			"image_use_build",
			"lan_device_wake",
			"machine_create",
			"machine_disk_expand",
			"machine_hardware_set",
			"machine_power",
			"stack_deploy",
			"stack_power",
			"stack_rollback",
		]);
		const real = offeredTools(realRegistry()).map((t) => t.name);
		for (const name of [...TOKEN_CONTROL, ...Object.keys(TOKEN_RAISE_WHEN)])
			expect(real, `${name} is not a tool of the registry`).toContain(name);
	});

	test("in the real registry each is control for a token (the Assistant's own class is unchanged)", () => {
		const registry = realRegistry();
		for (const name of TOKEN_CONTROL) {
			const found = registry.tools().find((t) => t.name === name);
			expect(found, name).toBeDefined();
			const input = name === "stack_rollback" ? { restoreFiles: false } : {};
			expect(riskOf(found as ToolDef<unknown>, input), name).toBe("control");
		}
		const assistantClass = (name: string) => {
			const risk = registry.tools().find((t) => t.name === name)?.risk;
			return typeof risk === "function" ? risk({}) : risk;
		};
		expect(assistantClass("stack_deploy")).toBe("safe");
		expect(assistantClass("machine_power")).toBe("safe");
	});

	test("an override only raises: always stays always, shell stays shell, read and safe become control", () => {
		const raised = (risk: ToolRisk) => riskOf(tool("stack_power", risk), {});
		expect(raised("read")).toBe("control");
		expect(raised("safe")).toBe("control");
		expect(raised("control")).toBe("control");
		expect(raised("always")).toBe("always");
		expect(raised("shell")).toBe("shell");
		expect(raised("web")).toBe("web");
		expect(
			riskOf(
				tool(
					"stack_rollback",
					(input: unknown) =>
						(input as { restoreFiles?: boolean }).restoreFiles
							? "always"
							: "safe",
					{ input: z.object({ restoreFiles: z.boolean().optional() }) },
				),
				{ restoreFiles: true },
			),
		).toBe("always");
		// a tool that is not in the lists keeps its class
		expect(riskOf(tool("notes_create", "safe"), {})).toBe("safe");
	});

	test("stack_create is control only for a call that deploys", () => {
		const registry = realRegistry();
		const create = registry.tools().find((t) => t.name === "stack_create");
		expect(riskOf(create as ToolDef<unknown>, { name: "a" })).toBe("safe");
		expect(
			riskOf(create as ToolDef<unknown>, { name: "a", deploy: false }),
		).toBe("safe");
		expect(
			riskOf(create as ToolDef<unknown>, { name: "a", deploy: true }),
		).toBe("control");
		expect(
			riskOf(create as ToolDef<unknown>, {
				name: "a",
				deploy: true,
				publicHostname: { zone: "x" },
			}),
		).toBe("always");
	});

	test("listFor and callTool agree: a Safe token is not offered them and is refused; a Control token is offered them", async () => {
		const safe = names(grant("safe"));
		const control = names(grant("control"));
		for (const name of TOKEN_CONTROL) {
			expect(safe, name).not.toContain(name);
			expect(control, name).toContain(name);
		}
		// create and edit stay in Safe
		expect(safe).toEqual(
			expect.arrayContaining(["stack_create", "stack_update", "notes_create"]),
		);
		// the call
		const registry = registryOf(tool("stack_power", "safe"));
		expect(
			await callWith(registry, makeToken("safe"), "stack_power"),
		).toMatchObject({
			isError: true,
			outcome: "refused",
			text: "This token's ceiling is safe; stack_power needs control.",
		});
		expect(
			listFor(registryOf(tool("stack_power", "safe")), grant("safe")),
		).toEqual([]);
		expect(
			listFor(registryOf(tool("stack_power", "safe")), grant("control")),
		).toMatchObject([{ description: "does stack_power (risk: control)" }]);
	});

	test("a call of one goes through the terminal's rules: with no live session it is refused at once", async () => {
		const registry = registryOf(tool("stack_power", "safe"));
		const token = makeToken("control");
		await h.login();
		expect(await callWith(registry, token, "stack_power")).toMatchObject({
			outcome: "ran",
		});
		signOutEverywhere();
		expect(await callWith(registry, token, "stack_power")).toMatchObject({
			isError: true,
			outcome: "refused",
			text: TOKEN_NEEDS_SESSION,
		});
		// a plain safe tool still needs no login
		expect(
			await callWith(
				registryOf(tool("notes_create", "safe")),
				makeToken("safe", false, "n"),
				"notes_create",
			),
		).toMatchObject({ outcome: "ran" });
	});

	// The ceiling help (labels.ts) and docs/api-tokens.md say what each ceiling does; one example tool of each is pinned here so the
	// texts cannot drift from the table without this test saying so.
	test("one example tool per ceiling is pinned to its token class", () => {
		const registry = realRegistry();
		const classOf = (name: string, input: unknown = {}) =>
			riskOf(
				registry.tools().find((t) => t.name === name) as ToolDef<unknown>,
				input,
			);
		expect(classOf("stacks_list")).toBe("read");
		expect(classOf("stack_update")).toBe("safe");
		expect(classOf("notes_create")).toBe("safe");
		expect(classOf("snapshot_create")).toBe("safe");
		expect(classOf("stack_deploy")).toBe("control");
		expect(classOf("stack_power")).toBe("control");
		expect(classOf("machine_create")).toBe("control");
		expect(classOf("image_build")).toBe("control");
		expect(classOf("snapshot_revert")).toBe("control");
		// what a Safe tool can set up for later (review I-3, m-10): one example of each raised case
		const auto = (mode: string) => ({
			name: "web",
			settings: { autoDeploy: { mode, pollMinutes: 5 } },
		});
		expect(classOf("stack_update", auto("manual"))).toBe("safe");
		expect(classOf("stack_update", auto("poll"))).toBe("control");
		expect(
			classOf("stack_update", { name: "web", settings: { branch: "x" } }),
		).toBe("control");
		expect(classOf("stack_update", auto("webhook"))).toBe("always");
		expect(classOf("custom_app_remove", { id: "abcdefghijkl" })).toBe(
			"control",
		);
		expect(
			classOf("publishing_set", {
				action: "stack_internal_add",
				name: "web",
				label: "web",
				service: "app",
				port: 80,
				auth: "neo",
			}),
		).toBe("safe");
		expect(
			classOf("publishing_set", { action: "stack_direct", name: "web" }),
		).toBe("control");
		expect(classOf("stack_delete")).toBe("always");
		expect(classOf("image_prune")).toBe("always");
		expect(classOf("host_shell")).toBe("shell");
		expect(classOf("machine_file_read")).toBe("shell");
	});
});

// Owner rule (2026-11-25): for a token, Safe = create and edit only. What makes something deploy, start, stop, remove or expose
// needs control at least; what makes something reachable from the internet needs always. Settings of a Safe tool can do that later
// (auto deploy, branch, compose path), so the class of those tools depends on the input.
describe("a settings change that makes a deploy happen later is not safe for a token (review I-3)", () => {
	const realTool = (name: string) =>
		realRegistry()
			.tools()
			.find((t) => t.name === name) as ToolDef<unknown>;
	const update = (settings: unknown, more: object = {}) => ({
		name: "web",
		settings,
		...more,
	});
	const AUTO = (mode: string) => ({ autoDeploy: { mode, pollMinutes: 5 } });

	test("stack_update: tags, description, manual auto deploy, restart policy and limits stay safe", () => {
		const stackUpdate = realTool("stack_update");
		for (const settings of [
			{ tags: ["a"] },
			{ description: "x" },
			AUTO("manual"),
			{ restartPolicy: "always" },
			{ limits: { app: { cpus: 1, memoryMiB: 256 } } },
		])
			expect(
				riskOf(stackUpdate, update(settings)),
				JSON.stringify(settings),
			).toBe("safe");
		expect(riskOf(stackUpdate, { name: "web", compose: "services: {}" })).toBe(
			"safe",
		);
		// an empty list changes no variable; a variable's class is judged against the stored stack (see the env describe below)
		expect(riskOf(stackUpdate, { name: "web", env: [] })).toBe("safe");
	});

	test("stack_update: polling auto deploy, a branch or a compose path is control", () => {
		const stackUpdate = realTool("stack_update");
		for (const settings of [
			AUTO("poll"),
			{ branch: "other" },
			{ composePath: "deploy/compose.yaml" },
			{ tags: ["a"], branch: "other" },
			{ ...AUTO("manual"), composePath: "x.yaml" },
		])
			expect(
				riskOf(stackUpdate, update(settings)),
				JSON.stringify(settings),
			).toBe("control");
	});

	test("stack_update: webhook auto deploy creates the public hooks name, so it is always", () => {
		const stackUpdate = realTool("stack_update");
		expect(riskOf(stackUpdate, update(AUTO("webhook")))).toBe("always");
		expect(
			riskOf(stackUpdate, update({ ...AUTO("webhook"), branch: "x" })),
		).toBe("always");
	});

	test("stack_update: a mode that is not one of the three fails closed to control", () => {
		expect(riskOf(realTool("stack_update"), update(AUTO("cron")))).toBe(
			"control",
		);
		expect(riskOf(realTool("stack_update"), update({ autoDeploy: {} }))).toBe(
			"control",
		);
	});

	test("a Safe token is refused such a stack_update; a Control token needs the login; manual and tags still run", async () => {
		const registry = registryOf(
			tool("stack_update", () => "safe", {
				input: z.object({ settings: z.record(z.string(), z.unknown()) }),
			}),
		);
		await h.login();
		expect(
			await callWith(registry, makeToken("safe"), "stack_update", {
				settings: AUTO("poll"),
			}),
		).toMatchObject({
			isError: true,
			outcome: "refused",
			text: "This token's ceiling is safe; stack_update needs control.",
		});
		expect(
			await callWith(
				registry,
				makeToken("control", false, "c"),
				"stack_update",
				{
					settings: AUTO("webhook"),
				},
			),
		).toMatchObject({
			outcome: "refused",
			text: "This token's ceiling is control; stack_update needs always.",
		});
		for (const settings of [{ tags: ["a"] }, AUTO("manual")])
			expect(
				await callWith(
					registry,
					makeToken("safe", false, `s-${Object.keys(settings)[0]}`),
					"stack_update",
					{
						settings,
					},
				),
			).toMatchObject({ outcome: "ran" });
		expect(
			await callWith(
				registry,
				makeToken("control", false, "d"),
				"stack_update",
				{
					settings: AUTO("poll"),
				},
			),
		).toMatchObject({ outcome: "ran" });
		signOutEverywhere();
		expect(
			await callWith(
				registry,
				makeToken("control", false, "e"),
				"stack_update",
				{
					settings: { branch: "other" },
				},
			),
		).toMatchObject({
			outcome: "refused",
			text: TOKEN_NEEDS_SESSION,
		});
	});
});

// A variable of a stack that deploys by itself goes live at its next automatic deploy, with nobody looking (review m-13, owner
// decision 2026-11-25). Whether a stack does that is stored state, so the class of `stack_update` with `env` depends on a lookup that
// is injected into the call; it fails closed.
describe("stack_update env on a stack that deploys by itself is control for a token (review m-13)", () => {
	const realTool = (name: string) =>
		realRegistry()
			.tools()
			.find((t) => t.name === name) as ToolDef<unknown>;
	const envCall = {
		name: "app",
		env: [{ key: "APP_IMAGE", value: "x/y" }],
	};
	const row = (source: string, mode: string) => ({
		source: { kind: source },
		autoDeploy: { mode, pollMinutes: 5 },
	});
	const services = (
		opts: {
			row?: unknown;
			rowThrows?: boolean;
			items?: unknown[];
			itemsThrow?: boolean;
			noStacks?: boolean;
			noAutoUpdate?: boolean;
		} = {},
	) =>
		({
			stacks: opts.noStacks
				? undefined
				: {
						store: {
							byName: () => {
								if (opts.rowThrows) throw new Error("db");
								return opts.row === undefined ? null : opts.row;
							},
						},
					},
			autoUpdate: opts.noAutoUpdate
				? undefined
				: {
						items: async () => {
							if (opts.itemsThrow) throw new Error("inventory");
							return { items: opts.items ?? [] };
						},
					},
		}) as unknown as Pick<Context["services"], "stacks" | "autoUpdate">;
	const item = (kind: string, name: string, mode: string) => ({
		kind,
		name,
		effective: { mode },
	});

	test("the class follows what the lookup says; no lookup result at all counts as control", () => {
		const update = realTool("stack_update");
		expect(riskOf(update, envCall, { stackAutoDeploys: false })).toBe("safe");
		expect(riskOf(update, envCall, { stackAutoDeploys: true })).toBe("control");
		expect(riskOf(update, envCall)).toBe("control");
		// a secret value is the same
		expect(
			riskOf(
				update,
				{ name: "app", env: [{ key: "PW", value: "x", secret: true }] },
				{ stackAutoDeploys: true },
			),
		).toBe("control");
		// no variable changed: nothing to look up
		expect(riskOf(update, { name: "app", compose: "services: {}" })).toBe(
			"safe",
		);
		expect(riskOf(update, { name: "app", env: [], compose: "x" })).toBe("safe");
		// it only raises: a webhook mode stays always
		expect(
			riskOf(
				update,
				{
					...envCall,
					settings: { autoDeploy: { mode: "webhook", pollMinutes: 5 } },
				},
				{ stackAutoDeploys: false },
			),
		).toBe("always");
	});

	test("the stored lookup: a polling or webhook git stack and a stack with an enabled auto-update item deploy by themselves", async () => {
		for (const mode of ["poll", "webhook"])
			expect(
				await stackAutoDeploysOf(services({ row: row("git", mode) }))("app"),
				mode,
			).toBe(true);
		expect(
			await stackAutoDeploysOf(
				services({
					row: row("inline", "manual"),
					items: [item("stack", "app", "auto")],
				}),
			)("app"),
		).toBe(true);
	});

	test("the stored lookup: a manual inline stack, notify or off items and other stacks' items do not", async () => {
		expect(
			await stackAutoDeploysOf(services({ row: row("inline", "manual") }))(
				"app",
			),
		).toBe(false);
		// a mode other than manual of a stack that is not git never deploys (the poller reads git sources only)
		expect(
			await stackAutoDeploysOf(services({ row: row("inline", "poll") }))("app"),
		).toBe(false);
		expect(
			await stackAutoDeploysOf(
				services({
					row: row("directory", "manual"),
					items: [
						item("stack", "app", "notify"),
						item("stack", "app", "off"),
						item("stack", "other", "auto"),
						item("vm", "app", "auto"),
					],
				}),
			)("app"),
		).toBe(false);
		// without the auto-update feature there are no items
		expect(
			await stackAutoDeploysOf(
				services({ row: row("inline", "manual"), noAutoUpdate: true }),
			)("app"),
		).toBe(false);
	});

	test("the stored lookup fails closed: an unknown stack, a mode it does not know and any error count as deploying by itself", async () => {
		expect(await stackAutoDeploysOf(services())("app")).toBe(true);
		expect(
			await stackAutoDeploysOf(services({ row: row("git", "cron") }))("app"),
		).toBe(true);
		expect(await stackAutoDeploysOf(services({ rowThrows: true }))("app")).toBe(
			true,
		);
		expect(
			await stackAutoDeploysOf(
				services({ row: row("inline", "manual"), itemsThrow: true }),
			)("app"),
		).toBe(true);
		expect(await stackAutoDeploysOf(services({ noStacks: true }))("app")).toBe(
			true,
		);
	});

	test("a call is judged on the lookup: Safe runs on a manual stack and is refused on one that deploys by itself", async () => {
		const registry = registryOf(
			tool("stack_update", () => "safe", {
				input: z.object({
					name: z.string(),
					env: z.array(z.object({ key: z.string(), value: z.string() })),
				}),
			}),
		);
		await h.login();
		const asked: string[] = [];
		const lookup = (answer: boolean | Error) => async (name: string) => {
			asked.push(name);
			if (answer instanceof Error) throw answer;
			return answer;
		};
		expect(
			await callWith(
				registry,
				makeToken("safe", false, "a"),
				"stack_update",
				envCall,
				{
					stackAutoDeploys: lookup(false),
				},
			),
		).toMatchObject({ outcome: "ran" });
		expect(asked).toEqual(["app"]);
		expect(
			await callWith(
				registry,
				makeToken("safe", false, "b"),
				"stack_update",
				envCall,
				{
					stackAutoDeploys: lookup(true),
				},
			),
		).toMatchObject({
			isError: true,
			outcome: "refused",
			text: "This token's ceiling is safe; stack_update needs control.",
		});
		// a failing lookup is control, and a Control token still runs it (after the 12 h login)
		expect(
			await callWith(
				registry,
				makeToken("safe", false, "c"),
				"stack_update",
				envCall,
				{
					stackAutoDeploys: lookup(new Error("db")),
				},
			),
		).toMatchObject({ outcome: "refused" });
		expect(
			await callWith(
				registry,
				makeToken("control", false, "d"),
				"stack_update",
				envCall,
				{ stackAutoDeploys: lookup(new Error("db")) },
			),
		).toMatchObject({ outcome: "ran" });
		// no variable, no lookup
		asked.length = 0;
		expect(
			await callWith(
				registry,
				makeToken("safe", false, "e"),
				"stack_update",
				{ name: "app", env: [] },
				{ stackAutoDeploys: lookup(true) },
			),
		).toMatchObject({ outcome: "ran" });
		expect(asked).toEqual([]);
	});

	test("without an injected lookup the call reads the stored stack of its own context; none there is control", async () => {
		const registry = registryOf(
			tool("stack_update", () => "safe", {
				input: z.object({
					name: z.string(),
					env: z.array(z.object({ key: z.string(), value: z.string() })),
				}),
			}),
		);
		expect(
			await callWith(registry, makeToken("safe"), "stack_update", envCall),
		).toMatchObject({ outcome: "refused" });
		(base as { services: unknown }).services = {
			apiTokens: tokens,
			...services({ row: row("inline", "manual") }),
		};
		expect(
			await callWith(
				registry,
				makeToken("safe", false, "f"),
				"stack_update",
				envCall,
			),
		).toMatchObject({ outcome: "ran" });
	});
});

// The other Safe tools that can make something start or be reachable later (found by going through every tool of the registry for
// review I-3): a new internal name starts with auth none and access "any" when the call says nothing, so it is an exposure; a custom
// app with a route is served through neo's gateway.
describe("the other paths from a Safe tool to a later exposure are control for a token (review I-3)", () => {
	const realTool = (name: string) =>
		realRegistry()
			.tools()
			.find((t) => t.name === name) as ToolDef<unknown>;
	const internal = { service: "app", port: 80 };
	const route = { label: "nas", auth: "neo" };

	test("stack_create with an internal name is always (it starts as auth none, access any, like publishing_set access any); without one it stays safe", () => {
		const create = realTool("stack_create");
		expect(
			riskOf(create, { name: "a", source: { kind: "inline", compose: "x" } }),
		).toBe("safe");
		expect(riskOf(create, { name: "a", internal })).toBe("always");
		// the Assistant's own class is unchanged
		expect(
			typeof create.risk === "function" && create.risk({ name: "a", internal }),
		).toBe("safe");
		expect(
			riskOf(create, {
				name: "a",
				internal,
				publicHostname: { zone: "x", label: "y", service: "app", port: 80 },
			}),
		).toBe("always");
	});

	test("stack_update with an internal name is always, with or without a label", () => {
		const update = realTool("stack_update");
		expect(riskOf(update, { name: "a", publishing: { internal } })).toBe(
			"always",
		);
		expect(
			riskOf(update, {
				name: "a",
				publishing: { internal: { ...internal, label: "x" } },
			}),
		).toBe("always");
		// the Assistant's own class is unchanged
		expect(
			typeof update.risk === "function" &&
				update.risk({ name: "a", publishing: { internal } }),
		).toBe("safe");
		// a Control token is refused such a call (needs always); a plain publishing-free update stays safe
		expect(riskOf(update, { name: "a", settings: { tags: ["x"] } })).toBe(
			"safe",
		);
		expect(
			riskOf(update, {
				name: "a",
				publishing: { internal, publicHostname: { zone: "x" } },
			}),
		).toBe("always");
	});

	test("custom_app_add with a route is control; a plain link stays safe", () => {
		const add = realTool("custom_app_add");
		expect(riskOf(add, { title: "NAS", url: "http://nas.lan" })).toBe("safe");
		expect(riskOf(add, { title: "NAS", url: "http://nas.lan", route })).toBe(
			"control",
		);
	});

	test("custom_app_edit is control when it sets or removes a route or changes the address; title and icon stay safe", () => {
		const edit = realTool("custom_app_edit");
		const id = "abcdefghijkl";
		expect(riskOf(edit, { id, title: "x" })).toBe("safe");
		expect(riskOf(edit, { id, icon: { kind: "emoji", value: "x" } })).toBe(
			"safe",
		);
		expect(riskOf(edit, { id, route })).toBe("control");
		expect(riskOf(edit, { id, route: null })).toBe("control");
		expect(riskOf(edit, { id, url: "http://other.lan" })).toBe("control");
	});

	test("custom_app_remove is control", () => {
		expect(riskOf(realTool("custom_app_remove"), { id: "abcdefghijkl" })).toBe(
			"control",
		);
		expect(TOKEN_CONTROL).toContain("custom_app_remove");
	});

	test("they are still listed for a Safe token: each call is judged again on its input", () => {
		const names = (ceiling: string) =>
			listFor(realRegistry(), grant(ceiling)).map((t) => t.name);
		for (const name of ["stack_create", "custom_app_add", "custom_app_edit"])
			expect(names("safe"), name).toContain(name);
	});
});

// Owner decision 2026-11-25 (review m-10): removing a private name, a web address or a custom app, a direct LAN port, and a private
// name or web address without neo sign-in are control for a token. A new name or address with no `auth` in the call starts as none.
describe("publishing_set: removals and private exposure without neod sign-in are control for a token (review m-10)", () => {
	const publishing = () =>
		realRegistry()
			.tools()
			.find((t) => t.name === "publishing_set") as ToolDef<unknown>;
	const classOf = (input: object) => riskOf(publishing(), input);

	test("removing an internal name or a web address, and every direct LAN port change, is control", () => {
		expect(
			classOf({ action: "stack_internal_remove", name: "web", id: "abc" }),
		).toBe("control");
		expect(
			classOf({ action: "machine_web_address_remove", name: "vm", slot: "a" }),
		).toBe("control");
		for (const enabled of [true, false])
			expect(
				classOf({
					action: "stack_direct",
					name: "web",
					enabled,
					service: "app",
					containerPort: 80,
					hostPort: 8080,
				}),
				`enabled ${enabled}`,
			).toBe("control");
	});

	test("changing an internal name is control (it may widen who reaches it)", () => {
		expect(
			classOf({ action: "stack_internal_update", name: "web", id: "abc" }),
		).toBe("control");
		expect(
			classOf({
				action: "stack_internal_update",
				name: "web",
				id: "abc",
				auth: "neo",
			}),
		).toBe("control");
	});

	test("a new internal name or web address is safe only with auth neod; none, or no auth (which starts as none), is control", () => {
		const add = {
			action: "stack_internal_add",
			name: "web",
			label: "web",
			service: "app",
			port: 80,
		};
		expect(classOf({ ...add, auth: "neo" })).toBe("safe");
		expect(classOf({ ...add, auth: "neo", access: "tailnet" })).toBe("safe");
		expect(classOf({ ...add, auth: "none" })).toBe("control");
		expect(classOf({ ...add, auth: "none", access: "tailnet" })).toBe(
			"control",
		);
		expect(classOf(add)).toBe("control");
		const address = {
			action: "machine_web_address_set",
			name: "vm",
			label: "vm",
			port: 80,
		};
		expect(classOf({ ...address, auth: "neo" })).toBe("safe");
		expect(classOf({ ...address, auth: "none" })).toBe("control");
		expect(classOf(address)).toBe("control");
	});

	test("anything public stays always: Cloudflare actions, an access that is not lan or tailnet, a field the action does not know", () => {
		expect(
			classOf({
				action: "stack_hostname_add",
				name: "web",
				label: "x",
				zone: "z.example",
				service: "app",
				port: 80,
				policy: { mode: "public" },
			}),
		).toBe("always");
		expect(
			classOf({
				action: "stack_internal_add",
				name: "web",
				label: "web",
				service: "app",
				port: 80,
				auth: "none",
				access: "any",
			}),
		).toBe("always");
		expect(
			classOf({
				action: "stack_internal_add",
				name: "web",
				label: "web",
				service: "app",
				port: 80,
				auth: "none",
				zone: "z.example",
			}),
		).toBe("always");
		expect(
			classOf({ action: "stack_lan_access", name: "web", enabled: true }),
		).toBe("always");
		expect(classOf({ action: "nope" })).toBe("always");
	});

	test("switching LAN access off stays safe", () => {
		expect(
			classOf({ action: "stack_lan_access", name: "web", enabled: false }),
		).toBe("safe");
	});

	test("a Safe token is refused a removal and the call needs the login", async () => {
		const registry = registryOf(
			tool("publishing_set", () => "safe", {
				input: z.looseObject({ action: z.string() }),
			}),
		);
		await h.login();
		expect(
			await callWith(registry, makeToken("safe"), "publishing_set", {
				action: "stack_internal_remove",
			}),
		).toMatchObject({
			outcome: "refused",
			text: "This token's ceiling is safe; publishing_set needs control.",
		});
		expect(
			await callWith(
				registry,
				makeToken("safe", false, "s2"),
				"publishing_set",
				{
					action: "stack_lan_access",
				},
			),
		).toMatchObject({ outcome: "ran" });
		expect(
			await callWith(
				registry,
				makeToken("control", false, "c"),
				"publishing_set",
				{ action: "stack_direct" },
			),
		).toMatchObject({ outcome: "ran" });
		signOutEverywhere();
		expect(
			await callWith(
				registry,
				makeToken("control", false, "c2"),
				"publishing_set",
				{ action: "stack_internal_add" },
			),
		).toMatchObject({
			outcome: "refused",
			text: TOKEN_NEEDS_SESSION,
		});
	});
});

describe("the shell gate refuses, from inside a tool, a token call that is not classed shell (review m-4)", () => {
	// A tool that calls the gate in its own execute, as the host shell and the guest tools do. Classed `control` it must not get
	// through, whatever the token has; classed `shell` for a token with the switch, it does.
	const gating = (risk: ToolRisk) =>
		registryOf(
			tool("gater", risk, {
				execute: async (_input: unknown, ctx: ToolCtx) => {
					await h.assistant.service.shellGate(ctx);
					return { text: "past the gate" };
				},
			}),
		);

	test("a control-classed tool that calls the gate is refused, even for a token with the shell switch", async () => {
		await h.login();
		for (const token of [
			makeToken("control", false, "no-switch"),
			makeToken("always", true, "switch"),
		]) {
			expect(await callWith(gating("control"), token, "gater")).toMatchObject({
				isError: true,
				outcome: "refused",
				text: "This token may not use the shell.",
			});
		}
	});

	test("a shell-classed tool that calls the gate passes for a token with the switch, and a token without it never gets there", async () => {
		await h.login();
		expect(
			await callWith(
				gating("shell"),
				makeToken("control", true, "on"),
				"gater",
			),
		).toMatchObject({ outcome: "ran", text: "past the gate" });
		expect(
			await callWith(
				gating("shell"),
				makeToken("control", false, "off"),
				"gater",
			),
		).toMatchObject({
			outcome: "refused",
			text: "This token may not use the shell.",
		});
	});

	test("a tool cannot pass for the adapter's preflight: a forged preflight flag is still refused (review m-11)", async () => {
		await h.login();
		const forging = (extra: object) =>
			registryOf(
				tool("forger", "control", {
					execute: async (_input: unknown, ctx: ToolCtx) => {
						await h.assistant.service.shellGate({
							...ctx,
							...extra,
						} as never);
						return { text: "past the gate" };
					},
				}),
			);
		for (const extra of [
			{ preflight: true },
			{ preflight: true, shellAllowed: true },
		])
			for (const token of [
				makeToken("control", false, `no-${Object.keys(extra).length}`),
				makeToken("always", true, `on-${Object.keys(extra).length}`),
			])
				expect(await callWith(forging(extra), token, "forger")).toMatchObject({
					isError: true,
					outcome: "refused",
					text: "This token may not use the shell.",
				});
	});

	test("the adapter's own control preflight still passes for a token without the switch", async () => {
		await h.login();
		expect(
			await callWith(
				registryOf(tool("plain_control", "control")),
				makeToken("control"),
				"plain_control",
			),
		).toMatchObject({ outcome: "ran" });
	});
});

describe("tokenToolCtx", () => {
	test("is built from the connection and the token alone", () => {
		const ctx = tokenToolCtx(
			base,
			{ id: "t1", name: "mac" },
			"call-1",
			new AbortController().signal,
		);
		expect(ctx.chatId).toBe("token:t1:call-1");
		expect(PASSWORD.length).toBeGreaterThan(0);
	});
});

// ---- the real registry, pinned (see the test above) ----

const EXCLUDED_IN_REAL_REGISTRY: string[] = [
	"agent_files_delete",
	"agent_files_list",
	"agent_files_read",
	"agent_files_write",
	"app_list",
	"app_request",
	"computer",
	"machine_use",
	"machine_wait",
	"memory_correct",
	"memory_delete",
	"memory_forget",
	"memory_project",
	"memory_read",
	"memory_remember",
	"memory_search",
	"memory_timeline",
	"web_access",
];
const OFFERED: string[] = [
	"activity_query",
	"app_signin_on",
	"attention_list",
	"backups_status",
	"container_logs",
	"container_power",
	"containers_list",
	"custom_app_add",
	"custom_app_edit",
	"custom_app_remove",
	"desktop_layout_set",
	"desktop_prefs_set",
	"disk_usage",
	"files_delete",
	"files_edit",
	"files_extract",
	"files_grep",
	"files_list",
	"files_mkdir",
	"files_move",
	"files_read",
	"files_status",
	"files_write",
	"host_shell",
	"host_status",
	"image_build",
	"image_project_create",
	"image_projects_list",
	"image_prune",
	"image_pull",
	"image_use_build",
	"images_list",
	"iso_fetch",
	"iso_list",
	"job_get",
	"jobs_list",
	"lan_device_wake",
	"lan_devices_list",
	"machine_create",
	"machine_delete",
	"machine_disk_expand",
	"machine_disk_move",
	"machine_exec",
	"machine_file_read",
	"machine_file_write",
	"machine_get",
	"machine_hardware_set",
	"machine_logs",
	"machine_move",
	"machine_move_check",
	"machine_power",
	"machines_list",
	"networks_list",
	"notes_create",
	"notes_delete",
	"notes_edit",
	"notes_read",
	"notes_search",
	"publishing_get",
	"publishing_set",
	"settings_get",
	"snapshot_create",
	"snapshot_delete",
	"snapshot_revert",
	"stack_create",
	"stack_data_move",
	"stack_delete",
	"stack_deploy",
	"stack_get",
	"stack_logs",
	"stack_power",
	"stack_rollback",
	"stack_update",
	"stacks_list",
	"volume_create",
	"volume_delete",
	"volume_prune",
	"volumes_list",
];
