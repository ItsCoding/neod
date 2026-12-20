import { describe, expect, test, vi } from "vitest";
import { signIn } from "../../../test/signin.js";
import type { Network } from "../../access/network.js";
import { PRESET, writePolicy } from "../../access/policy.js";
import { createAccessService } from "../../access/service.js";
import { createAuth } from "../../auth/sessions.js";
import { issueSetupToken } from "../../auth/setup-token.js";
import type { Context } from "../../context.js";
import { createCsrf } from "../../csrf.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { tokenToolCtx } from "../../mcp/adapter.js";
import { createRegistry, type ToolCtx, ToolFailure } from "../registry.js";
import { memoryTools } from "./memory.js";
import { notesTools } from "./notes.js";
import { registerVmTools } from "./vm.js";

// A tool that does not call a router (a driver, a service, the notes live editor) declares its policy (`ToolDef.policy`), and the
// registry judges it before `execute`: the routers cannot do it for the tool.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const TAILSCALE_IP = "100.101.102.103";
const MESSAGE = (app: string) =>
	`${app} is view only from Tailscale. Changes need your LAN.`;

async function setup(network: Network) {
	const db = openDb(":memory:");
	runMigrations(db);
	// The terminals are view only from Tailscale in these tests (the preset opens them to the signed-in owner there).
	const policy = structuredClone(PRESET);
	policy.levels.shells.tailscale = "view";
	policy.levels.hostTerminal.tailscale = "view";
	writePolicy(db, policy, "owner", T0);
	const clock = { now: T0 };
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "t", false);
	if (!("session" in login)) throw new Error("session expected");
	const access = createAccessService({ db, clock: () => clock.now });
	const base = {
		deps: {
			db,
			auth,
			clock: () => clock.now,
			config: {
				origins: [],
				features: [],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf: createCsrf(db, T0),
		services: {
			access,
			apiTokens: { isActive: () => true, get: () => undefined },
		},
		session: login.session,
		ip: network === "tailscale" ? TAILSCALE_IP : "127.0.0.1",
		network,
	} as unknown as Context;
	const ctx = tokenToolCtx(
		base,
		{ id: "t1", name: "claude" },
		"call1",
		new AbortController().signal,
	);
	return { db, ctx };
}

const guest = {
	get: vi.fn(async () => ({ name: "vm", state: "running" })),
	addresses: vi.fn(),
	screenshot: vi.fn(),
	screenSize: vi.fn(),
	input: vi.fn(),
	guestExec: vi.fn(),
	guestFileRead: vi.fn(async () => new TextEncoder().encode("secret")),
	guestFileWrite: vi.fn(),
};

function vmRegistry() {
	const registry = createRegistry();
	registerVmTools(registry, {
		driver: guest as never,
		shellGate: async () => undefined,
	});
	return registry;
}

const run = (
	registry: ReturnType<typeof createRegistry>,
	name: string,
	raw: unknown,
	ctx: ToolCtx,
) => {
	const def = registry.tool(name);
	if (!def) throw new Error(`no tool ${name}`);
	return def.execute(def.input.parse(raw), ctx);
};

describe("VM tools that do not call a router", () => {
	test("an API token on Tailscale is refused by every one that touches the guest or its screen", async () => {
		const t = await setup("tailscale");
		const registry = vmRegistry();
		const calls: Array<[string, unknown]> = [
			["machine_file_read", { machine: "vm", path: "/home/u/.ssh/id_ed25519" }],
			["machine_file_write", { machine: "vm", path: "/tmp/x", content: "x" }],
			["machine_exec", { machine: "vm", command: "id" }],
			["machine_wait", { machine: "vm", until: "screen_stable" }],
			["computer", { action: "screenshot" }],
			["computer", { action: "zoom", region: [0, 0, 10, 10] }],
			["computer", { action: "type", text: "x" }],
		];
		for (const [name, input] of calls) {
			await expect(run(registry, name, input, t.ctx), name).rejects.toThrow(
				MESSAGE("Terminals and consoles"),
			);
		}
		expect(guest.guestFileRead).not.toHaveBeenCalled();
		expect(guest.guestExec).not.toHaveBeenCalled();
		expect(guest.guestFileWrite).not.toHaveBeenCalled();
		expect(guest.screenshot).not.toHaveBeenCalled();
	});

	test("waiting for a machine's state is only a view of Virtual machines", async () => {
		const t = await setup("tailscale");
		const registry = vmRegistry();
		// Virtual machines is view on Tailscale: this passes the policy (and then says what the state is).
		await expect(
			run(registry, "machine_wait", { machine: "vm", until: "running" }, t.ctx),
		).resolves.toBeDefined();
	});

	test("a refusal reaches the Assistant as the policy sentence (a ToolFailure), not as 'The tool failed.'", async () => {
		const t = await setup("tailscale");
		const error = await run(
			vmRegistry(),
			"machine_file_read",
			{ machine: "vm", path: "/etc/hostname" },
			t.ctx,
		).then(
			() => undefined,
			(e: unknown) => e,
		);
		expect(error).toBeInstanceOf(ToolFailure);
		expect((error as Error).message).toBe(MESSAGE("Terminals and consoles"));
	});

	test("on the LAN the same call is not refused by the policy", async () => {
		const t = await setup("lan");
		const registry = vmRegistry();
		const out = await run(
			registry,
			"machine_file_read",
			{ machine: "vm", path: "/etc/hostname" },
			t.ctx,
		);
		expect(out.text).toBe("secret");
	});

	test("a policy that hides the shells from a network refuses even the lookup of the active machine", async () => {
		const t = await setup("tailscale");
		const hidden = structuredClone(PRESET);
		hidden.levels.shells.tailscale = "hidden";
		writePolicy(t.db, hidden, "owner", T0);
		await expect(
			run(vmRegistry(), "machine_use", { machine: "vm" }, t.ctx),
		).rejects.toThrow(
			"Terminals and consoles is not available from Tailscale.",
		);
	});
});

describe("notes and memory tools", () => {
	const live = { edit: vi.fn() };
	const notesRegistry = () => {
		const registry = createRegistry();
		notesTools(registry, { notes: { store: {}, events: {}, live } });
		return registry;
	};

	test("a tool's live edit of a page needs `change` on Notes: view only on Tailscale refuses it before anything is written", async () => {
		const t = await setup("tailscale");
		const view = structuredClone(PRESET);
		view.levels.notes.tailscale = "view";
		writePolicy(t.db, view, "owner", T0);
		const registry = notesRegistry();
		for (const [name, input] of [
			[
				"notes_edit",
				{
					id: "abcdefghij12",
					text: "x",
					mode: "replace",
				},
			],
			["notes_create", { title: "t", text: "x" }],
		] as const) {
			await expect(run(registry, name, input, t.ctx), name).rejects.toThrow(
				MESSAGE("Notes"),
			);
		}
		expect(live.edit).not.toHaveBeenCalled();
	});

	test("the Assistant's own memory follows the Assistant app: view only refuses a change", async () => {
		const t = await setup("tailscale");
		const view = structuredClone(PRESET);
		view.levels.assistant.tailscale = "view";
		writePolicy(t.db, view, "owner", T0);
		const registry = createRegistry();
		memoryTools(registry, { db: t.db, clock: () => T0 });
		await expect(
			run(registry, "memory_remember", { text: "x" }, t.ctx),
		).rejects.toThrow(MESSAGE("Assistant"));
	});
});

describe("tripwire: the tools that declare a policy", () => {
	test("exactly these tools act without a router; a new tool that does must be added here and declare its policy", async () => {
		const { toolModules } = await import("./index.js");
		const { registerToolModules } = await import("../registry.js");
		const db = openDb(":memory:");
		runMigrations(db);
		const registry = createRegistry();
		registerToolModules(
			registry,
			{
				db,
				vm: { driver: guest, shellGate: async () => undefined },
				notes: { store: {}, events: {}, live: { edit: vi.fn() } },
				apps: { appOfDevName: () => null },
			},
			toolModules,
		);
		const declared = registry
			.tools()
			.filter((tool) => tool.policy !== undefined)
			.map((tool) => tool.name)
			.sort();
		expect(declared).toEqual([
			"computer",
			"container_exec",
			"machine_exec",
			"machine_file_read",
			"machine_file_write",
			"machine_use",
			"machine_wait",
			"memory_forget",
			"memory_remember",
			"notes_create",
			"notes_edit",
		]);
	});
});

describe("the registry", () => {
	test("a tool with a policy asks ctx.access before it runs, a function policy sees the input", async () => {
		const seen: unknown[] = [];
		const registry = createRegistry();
		const z = (await import("zod")).z;
		registry.registerTool({
			name: "probe",
			description: "x",
			risk: "read",
			input: z.object({ big: z.boolean() }),
			policy: (input) => ({
				app: input.big ? "docker" : "files",
				kind: input.big ? "change" : "view",
			}),
			execute: async () => {
				seen.push("ran");
				return { text: "ok" };
			},
		});
		const ctx = {
			access: (app: unknown, kind: unknown) => {
				seen.push([app, kind]);
				if (kind === "change") throw new Error("refused");
			},
		} as unknown as ToolCtx;
		await run(registry, "probe", { big: false }, ctx);
		await expect(run(registry, "probe", { big: true }, ctx)).rejects.toThrow(
			"refused",
		);
		expect(seen).toEqual([["files", "view"], "ran", ["docker", "change"]]);
	});

	test("a tool without a policy is left as it was", async () => {
		const registry = createRegistry();
		const z = (await import("zod")).z;
		const execute = vi.fn(async () => ({ text: "ok" }));
		registry.registerTool({
			name: "plain",
			description: "x",
			risk: "read",
			input: z.object({}),
			execute,
		});
		await run(registry, "plain", {}, {} as ToolCtx);
		expect(execute).toHaveBeenCalled();
	});
});
