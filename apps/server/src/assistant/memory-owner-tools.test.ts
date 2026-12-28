import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { until } from "../../test/assistant-app.js";
import { callTool, toolCtx } from "../../test/assistant-tool-kit.js";
import { type MemoryApp, startMemoryApp } from "../../test/memory-app.js";
import { listFor, offeredTools } from "../mcp/adapter.js";
import {
	createRegistry,
	registerToolModules,
	type ToolDef,
	type ToolModule,
} from "./registry.js";
import type { RunOwner } from "./service.js";
import { toolModules } from "./tools/index.js";

// Memory is for the owner: no API token gets a tool of it, at no level, and neither does a run that is not the owner's own
// sign-in. Which tool is one of Memory is told by what it is, not by a list of names. Made-up data only.

const tool = (name: string, more: Partial<ToolDef<unknown>> = {}) => ({
	name,
	description: name,
	shows: "none" as const,
	risk: "read" as const,
	input: z.object({}),
	execute: async () => ({ text: "" }),
	...more,
});

const EVERY_TOKEN = { ceiling: "always", allowShell: true } as const;

/** What a module that was handed everything of Memory registers. */
const realDeps = (memory: boolean) => ({
	db: {},
	shellGate: async () => undefined,
	vm: { driver: {}, shellGate: async () => undefined },
	...(memory
		? {
				agentFiles: {},
				memoryTools: {},
				memoryNotes: {},
				memoryChanges: {},
			}
		: {}),
});

function registered(deps: Record<string, unknown>, modules: ToolModule[]) {
	const registry = createRegistry();
	registerToolModules(registry, deps, modules);
	return registry;
}

describe("tools of Memory and API tokens", () => {
	test("a new tool of a module that takes something of Memory is not offered, whatever its name", () => {
		const slipped: ToolModule = (registry, deps) => {
			if (!deps.memoryTools) return;
			registry.registerTool(tool("garden_notes"));
		};
		const registry = registered({ memoryTools: {} }, [slipped]);
		expect(registry.tool("garden_notes")).toBeDefined();
		expect(offeredTools(registry)).toEqual([]);
		expect(listFor(registry, EVERY_TOKEN)).toEqual([]);
	});

	test.each(["agentFiles", "memoryNotes", "memoryChanges", "memoryOfTomorrow"])(
		"the same for a module that takes %s",
		(key) => {
			const slipped: ToolModule = (registry, deps) => {
				void deps[key];
				registry.registerTool(tool("something"));
			};
			expect(offeredTools(registered({ [key]: {} }, [slipped]))).toEqual([]);
		},
	);

	test("nor one that acts in the Memory app, or is named like one of its tools", () => {
		const registry = createRegistry();
		registry.registerTool(
			tool("shed_list", { policy: { app: "memory", kind: "view" } }),
		);
		registry.registerTool(
			tool("shed_both", {
				policy: { app: ["assistant", "memory"], kind: "view" },
			}),
		);
		registry.registerTool(tool("memory_extra"));
		registry.registerTool(tool("agent_files_extra"));
		registry.registerTool(tool("stacks_extra"));
		expect(offeredTools(registry).map((t) => t.name)).toEqual(["stacks_extra"]);
	});

	test("in the real registry nothing that is there only because of Memory is offered", () => {
		const without = new Set(
			registered(realDeps(false), toolModules)
				.tools()
				.map((t) => t.name),
		);
		const full = registered(realDeps(true), toolModules);
		const added = full
			.tools()
			.map((t) => t.name)
			.filter((name) => !without.has(name));
		expect(added).toContain("agent_files_read");
		expect(added).toContain("memory_search");
		const offered = offeredTools(full).map((t) => t.name);
		expect(offered.filter((name) => added.includes(name))).toEqual([]);
		expect(offered.filter((name) => /memory|agent_files/.test(name))).toEqual(
			[],
		);
	});
});

describe("what Memory adds to Attention", () => {
	const items = [
		{
			id: "memory-limit:1:seven_day",
			level: "warn",
			title: "80 % of the weekly Claude limit is used",
			detail: "",
		},
		{ id: "pool", level: "warn", title: "A pool is short of room", detail: "" },
	];
	const listed = async (more: { ownersRun?: boolean }) => {
		const registry = registered({ ...realDeps(false) }, toolModules);
		const found = await callTool(
			registry,
			"attention_list",
			{},
			toolCtx({ attention: { list: async () => items } }, more),
		);
		return found.result.text;
	};

	test("is told in the owner's own run", async () => {
		const text = await listed({ ownersRun: true });
		expect(text).toContain("Claude limit");
		expect(text).toContain("short of room");
	});

	test.each([{}, { ownersRun: false }])("and in no other: %j", async (more) => {
		const text = await listed(more);
		expect(text).not.toContain("Claude");
		expect(text).toContain("short of room");
	});
});

describe("a run that is not the owner's own sign-in", () => {
	let dir: string;
	let app: MemoryApp;
	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "neo-memory-owner-"));
		app = await startMemoryApp(join(dir, "memory"), {
			features: ["home", "gateway", "memory", "assistant"],
			appDeps: { dataKey: randomBytes(32) },
		});
	});
	afterEach(async () => {
		await app.h.close();
		rmSync(dir, { recursive: true, force: true });
	});

	const say = { content: [{ type: "text" as const, text: "done" }] };
	const offeredToModel = (at: number) =>
		(
			app.h.fake.requests()[at] as { body: { tools: { name: string }[] } }
		).body.tools.map((t) => t.name);

	/** The tools a model is offered in the owner's run, then in one whose context is changed. */
	async function run(
		change: (context: ReturnType<RunOwner["context"]>) => void,
	) {
		const service = app.h.assistant.service;
		const start = service.startRun.bind(service);
		let owner: RunOwner | undefined;
		vi.spyOn(service, "startRun").mockImplementation((input) => {
			owner = input.owner;
			return start(input);
		});
		const chat = await app.session.createChat();
		app.h.fake.script([say, say] as never);
		await app.session.send(chat, { text: "hello" });
		const real = owner as RunOwner;
		const other: RunOwner = {
			...real,
			context: () => {
				const context = { ...real.context() };
				change(context);
				return context;
			},
		};
		const next = await app.session.createChat();
		const started = await start({ chatId: next, text: "hello", owner: other });
		expect(started.ok).toBe(true);
		await until(() => app.h.fake.requests().length === 2);
		return [offeredToModel(0), offeredToModel(1)] as const;
	}

	const ofMemory = (names: string[]) =>
		names.filter((name) => /^(memory|agent_files)_/.test(name));

	test.each([
		[
			"an API token's",
			(context: ReturnType<RunOwner["context"]>) => {
				context.apiToken = { id: "t1", name: "ci" };
			},
		],
		[
			"a token session's",
			(context: ReturnType<RunOwner["context"]>) => {
				if (context.session)
					context.session = { ...context.session, tokenId: "t1" };
			},
		],
		[
			"a guest's",
			(context: ReturnType<RunOwner["context"]>) => {
				if (context.session)
					context.session = { ...context.session, ownerId: "guest-1" };
			},
		],
	])("%s run is offered no tool of Memory", async (_who, change) => {
		const [own, others] = await run(change);
		expect(ofMemory(own)).toContain("memory_search");
		expect(ofMemory(own)).toContain("memory_timeline");
		expect(ofMemory(others)).toEqual([]);
		expect(others.length).toBeGreaterThan(5);
	});
});
