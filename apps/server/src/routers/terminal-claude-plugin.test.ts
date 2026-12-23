import { createHash } from "node:crypto";
import { createHost, type RunScriptOptions } from "@neo/host";
import {
	type DeviceInfo,
	type FeatureId,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import {
	BRIDGE_CONFIG_SCRIPT,
	BridgeSetup,
} from "../claude-view/bridge/setup.js";
import { verifyBridgeToken } from "../claude-view/bridge/tokens.js";
import type { EventHub } from "../claude-view/events.js";
import {
	INSTALL_SCRIPT,
	REMOVE_SCRIPT,
	STATUS_SCRIPT,
} from "../claude-view/install.js";
import { BUNDLE } from "../claude-view/plugin/bundle.gen.js";
import { PROBE_SCRIPT } from "../claude-view/probe.js";
import {
	ENTER_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
	RECORD_SCRIPT,
} from "../claude-view/tmux-scripts.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { TerminalRegistry } from "../terminal/registry.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const A = "11111111-1111-4111-8111-111111111111";
const IDLE = ["fake", "-".repeat(30), "> ", "-".repeat(30)].join("\n");

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** What STATUS_SCRIPT prints for a machine where the plugin is installed as neo ships it. */
const installedStatus = (extra: string[] = []) =>
	[
		"cli yes",
		"stamp 1000",
		`entry "neo@neo-os": [{"scope":"user","installPath":"/home/neo/.claude/plugins/cache/neo-os/neo/${BUNDLE.version}","version":"${BUNDLE.version}"}]`,
		"enabled true",
		...BUNDLE.files
			.filter((f) => f.path.startsWith("neo/"))
			.map((f) => `file ${sha(f.content)} ${f.path.slice(4)}`),
		...extra,
		"end",
		"",
	].join("\n");

function fakeMachine(
	options: { installed?: boolean; install?: string; bridge?: string } = {},
) {
	const state = { installed: options.installed ?? true, pasted: false };
	const calls: RunScriptOptions[] = [];
	const runScript = vi.fn(async (o: RunScriptOptions) => {
		calls.push(o);
		const out = (stdout: string) => ({ code: 0, stdout, stderr: "" });
		switch (o.script) {
			case STATUS_SCRIPT:
				return out(state.installed ? installedStatus() : "cli yes\nend\n");
			case INSTALL_SCRIPT:
				if (!options.install) state.installed = true;
				return out(options.install ?? "neo-cv:ok\n");
			case REMOVE_SCRIPT:
				state.installed = false;
				return out("neo-cv:ok\n");
			case BRIDGE_CONFIG_SCRIPT:
				return out(options.bridge ?? "neo-cv:ok\n");
			case PROBE_SCRIPT:
				return out(
					[
						"pane 100 %3 777",
						`reg ${JSON.stringify({ pid: process.pid, sessionId: A, cwd: "/work/demo", startedAt: 1, status: "idle" })}`,
						"ps 100 1",
						`ps ${process.pid} 100`,
						"end",
						"",
					].join("\n"),
				);
			case LOOK_SCRIPT:
				// the pasted text shows in the prompt once the paste ran, as in the real pane
				return out(
					[
						"mode 0 100",
						"alive 1",
						`reg ${JSON.stringify({ pid: process.pid, sessionId: A, cwd: "/work/demo", startedAt: 1, status: "idle" })}`,
						"screen",
						state.pasted ? IDLE.replace("> ", "> /reload-plugins") : IDLE,
					].join("\n"),
				);
			case PASTE_SCRIPT:
				state.pasted = true;
				return out("");
			case ENTER_SCRIPT:
				return out("");
			case RECORD_SCRIPT:
				return out("neo-cv:recorded\n");
			default:
				throw new Error("unexpected script");
		}
	});
	return { state, calls, runScript };
}

function fakeHub(transport: "socket" | "spool" | "off" = "off") {
	return {
		transport: vi.fn(() => transport),
		seen: vi.fn(() => new Set<string>()),
		invalidate: vi.fn(),
	} as unknown as EventHub;
}

const fakeMemory = () => ({
	connect: vi.fn(async () => "configured" as const),
	forget: vi.fn(),
});

async function setup(
	features: FeatureId[] = ["home", "terminal"],
	options: {
		installed?: boolean;
		install?: string;
		bridge?: string;
		hub?: EventHub;
		withBridge?: boolean;
		/** The chat's tmux worker, as far as Load needs it: the pane lock. */
		claudeTmux?: { withPane: ReturnType<typeof vi.fn> };
		/** Memory is on, with private names; its machines are a fake. */
		memory?: ReturnType<typeof fakeMemory>;
	} = {},
) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const host = createHost({ NEO_HOST: "mock" });
	const machine = fakeMachine(options);
	host.terminal.runScript = machine.runScript;
	const registry = new TerminalRegistry({
		db,
		driver: host.terminal,
		user: "neo",
		clock: () => clock.now,
		timers: { setInterval: () => 0, clearInterval: () => {} },
	});
	const csrf = createCsrf(db, T0);
	const ctx = {
		deps: {
			db,
			auth,
			host,
			clock: () => clock.now,
			config: { origins: [], features, version: "1", cookieSecure: "false" },
		},
		csrf,
		metrics: {},
		terminal: registry,
		services: {
			claudeEvents: options.hub,
			...(options.memory
				? {
						memory: { machines: options.memory },
						gateway: { names: () => ({ base: "example.com", sub: "lab" }) },
					}
				: {}),
			...(options.claudeTmux ? { claudeTmux: options.claudeTmux } : {}),
			...(options.withBridge
				? {
						claudeBridge: {
							setup: new BridgeSetup({
								db,
								now: () => clock.now,
								run: host.terminal.runScript as never,
							}),
						},
					}
				: {}),
		},
		session,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => clock.now),
		userAgent: undefined,
		csrfHeader: csrf.token(session.id),
		secureCookie: false,
		requireHttp: () => {},
		setCookie: () => {},
	} as unknown as Context;
	cleanup.push(async () => {
		for (const s of await host.terminal.list()) {
			if (s.id) await host.terminal.kill(s.id);
		}
		db.$client.close();
	});
	return {
		ctx,
		db,
		host,
		machine,
		caller: appRouter.createCaller(ctx),
		rows: () => db.select().from(audit).all(),
	};
}

describe("terminal.claude.plugin", () => {
	test("status says installed with the bundle version and the event transport", async () => {
		const t = await setup(["home", "terminal"], { hub: fakeHub("socket") });
		expect(
			await t.caller.terminal.claude.plugin.status({ target: "host" }),
		).toEqual({
			target: "host",
			state: "installed",
			installedVersion: BUNDLE.version,
			bundleVersion: BUNDLE.version,
			running: 0,
			notLoaded: 0,
			jq: true,
			perl: true,
			events: "socket",
		});
		expect(t.machine.calls.map((c) => c.script)).toEqual([STATUS_SCRIPT]);
		expect(t.machine.calls[0]?.target).toBeUndefined();
		expect(
			t.rows().filter((r) => r.action.startsWith("claude.plugin")),
		).toEqual([]);
	});

	test("status says when the machine has no jq or no perl", async () => {
		const t = await setup(["home", "terminal"], { installed: true });
		t.machine.runScript.mockImplementationOnce(async () => ({
			code: 0,
			stdout: installedStatus(["jq no", "perl no"]),
			stderr: "",
		}));
		expect(
			await t.caller.terminal.claude.plugin.status({ target: "host" }),
		).toMatchObject({ state: "installed", jq: false, perl: false });
	});

	test("with Memory on, an install gives the machine neod's address and an access; a removal takes it away", async () => {
		const memory = fakeMemory();
		const t = await setup(["home", "terminal"], { installed: false, memory });
		await t.caller.terminal.claude.plugin.install({ target: "host" });
		expect(memory.connect).toHaveBeenCalledWith(
			expect.objectContaining({
				target: "host",
				driverTarget: undefined,
				run: expect.any(Function),
			}),
			"https://neo.lab.example.com",
		);
		expect(
			t.rows().find((r) => r.action === "claude.plugin.install")?.detail,
		).toMatchObject({ outcome: "installed", memory: "configured" });
		await t.caller.terminal.claude.plugin.remove({ target: "host" });
		expect(memory.forget).toHaveBeenCalledWith("host");
	});

	test("a failed install gives no access", async () => {
		const memory = fakeMemory();
		const t = await setup(["home", "terminal"], {
			installed: false,
			install: "neo-cv:fail=install\n",
			memory,
		});
		await expect(
			t.caller.terminal.claude.plugin.install({ target: "host" }),
		).rejects.toThrow();
		expect(memory.connect).not.toHaveBeenCalled();
	});

	test("install and remove make the hub look at the machine's plugin again", async () => {
		const hub = fakeHub("socket");
		const t = await setup(["home", "terminal"], { installed: false, hub });
		await t.caller.terminal.claude.plugin.install({ target: "host" });
		expect(hub.invalidate).toHaveBeenCalledWith("host");
		await t.caller.terminal.claude.plugin.remove({ target: "host" });
		expect(hub.invalidate).toHaveBeenCalledTimes(2);
	});

	test("install writes the bridge config after the plugin, and the audit row carries the outcome and no token", async () => {
		const t = await setup(["home", "terminal"], {
			installed: false,
			withBridge: true,
		});
		await t.caller.terminal.claude.plugin.install({ target: "host" });
		const scripts = t.machine.calls.map((c) => c.script);
		expect(scripts.indexOf(BRIDGE_CONFIG_SCRIPT)).toBeGreaterThan(
			scripts.indexOf(INSTALL_SCRIPT),
		);
		const config = t.machine.calls.find(
			(c) => c.script === BRIDGE_CONFIG_SCRIPT,
		);
		const token = JSON.parse(config?.stdin ?? "{}").token as string;
		expect(verifyBridgeToken(t.db, "host", token)).toBe(true);
		const rows = t.rows().filter((r) => r.action === "claude.plugin.install");
		expect(rows[0]?.detail).toMatchObject({
			outcome: "installed",
			bridge: "configured",
		});
		expect(JSON.stringify(t.rows())).not.toContain(token);
	});

	test("a bridge config that fails does not fail the install, and the row says so", async () => {
		const t = await setup(["home", "terminal"], {
			installed: false,
			withBridge: true,
			bridge: "neo-cv:fail=config\n",
		});
		await expect(
			t.caller.terminal.claude.plugin.install({ target: "host" }),
		).resolves.toMatchObject({ state: "installed" });
		expect(
			t.rows().find((r) => r.action === "claude.plugin.install")?.detail,
		).toMatchObject({ bridge: "failed" });
	});

	test("remove forgets the machine's bridge token", async () => {
		const t = await setup(["home", "terminal"], {
			installed: false,
			withBridge: true,
		});
		await t.caller.terminal.claude.plugin.install({ target: "host" });
		const config = t.machine.calls.find(
			(c) => c.script === BRIDGE_CONFIG_SCRIPT,
		);
		const token = JSON.parse(config?.stdin ?? "{}").token as string;
		await t.caller.terminal.claude.plugin.remove({ target: "host" });
		expect(verifyBridgeToken(t.db, "host", token)).toBe(false);
	});

	test("without a hub the events are off, and an unreachable machine reads as unreachable", async () => {
		const t = await setup();
		expect(
			(await t.caller.terminal.claude.plugin.status({ target: "host" })).events,
		).toBe("off");
		t.machine.runScript.mockRejectedValueOnce(new Error("ssh: no route"));
		expect(
			await t.caller.terminal.claude.plugin.status({ target: "host" }),
		).toMatchObject({
			state: "unreachable",
			running: 0,
			notLoaded: 0,
			bundleVersion: BUNDLE.version,
		});
	});

	test("install, remove and reload ask for no second factor", async () => {
		const t = await setup(["home", "terminal"], { installed: false });
		// no auth.confirm anywhere: the same session that may read the plugin's status may change it
		await expect(
			t.caller.terminal.claude.plugin.install({ target: "host" }),
		).resolves.toMatchObject({ state: "installed" });
		await expect(
			t.caller.terminal.claude.plugin.reload({ target: "host" }),
		).resolves.toEqual({ results: [] });
		await expect(
			t.caller.terminal.claude.plugin.remove({ target: "host" }),
		).resolves.toMatchObject({ state: "not-installed" });
	});

	test("an API token or an Assistant run is refused on all four", async () => {
		const t = await setup();
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			for (const call of [
				() => refused.terminal.claude.plugin.status({ target: "host" }),
				() => refused.terminal.claude.plugin.install({ target: "host" }),
				() => refused.terminal.claude.plugin.remove({ target: "host" }),
				() => refused.terminal.claude.plugin.reload({ target: "host" }),
			])
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(t.machine.runScript).not.toHaveBeenCalled();
	});

	test("the terminal transport rule applies", async () => {
		const t = await setup();
		t.ctx.forwardedProto = "http";
		for (const call of [
			() => t.caller.terminal.claude.plugin.status({ target: "host" }),
			() => t.caller.terminal.claude.plugin.install({ target: "host" }),
			() => t.caller.terminal.claude.plugin.remove({ target: "host" }),
			() => t.caller.terminal.claude.plugin.reload({ target: "host" }),
		])
			await expect(call()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: TRANSPORT_REFUSED_MESSAGE,
			});
		expect(t.machine.runScript).not.toHaveBeenCalled();
	});

	test("a container target is refused and audited, an unknown one is not found", async () => {
		const t = await setup(["home", "terminal", "docker"]);
		const targets = await t.caller.terminal.targets.list();
		const container = targets.find((target) => target.kind === "container");
		expect(container).toBeDefined();
		for (const call of [
			() =>
				t.caller.terminal.claude.plugin.status({ target: container?.id ?? "" }),
			() =>
				t.caller.terminal.claude.plugin.install({
					target: container?.id ?? "",
				}),
		])
			await expect(call()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message:
					"The Claude Code plugin is for the host and machines with tmux, not container shells.",
			});
		expect(
			t.rows().filter((r) => r.action === "claude.plugin.refused container"),
		).toMatchObject([{ target: container?.id }, { target: container?.id }]);
		await expect(
			t.caller.terminal.claude.plugin.status({ target: "nope" }),
		).rejects.toMatchObject({ code: "NOT_FOUND", message: "No such machine" });
		expect(t.machine.runScript).not.toHaveBeenCalled();
	});

	test("a machine that is not running is unavailable, and a running one is addressed by name", async () => {
		const t = await setup(["home", "terminal", "terminal.vms"]);
		const host = { id: "host", label: "This host", kind: "host" as const };
		let state: "stopped" | "available" = "stopped";
		t.host.terminal.targets = async () => [
			host,
			{ id: "dev-box", label: "dev-box", kind: "vm", state },
		];
		await expect(
			t.caller.terminal.claude.plugin.status({ target: "dev-box" }),
		).rejects.toMatchObject({ message: "dev-box is not running" });
		state = "available";
		await t.caller.terminal.claude.plugin.status({ target: "dev-box" });
		expect(t.machine.calls.at(-1)?.target).toBe("dev-box");
		await t.caller.terminal.claude.plugin.install({ target: "dev-box" });
		expect(t.rows().at(-1)).toMatchObject({
			action: "claude.plugin.install",
			target: "dev-box",
			detail: { machine: "dev-box", outcome: "installed" },
		});
	});

	test("the feature terminal must be on", async () => {
		const t = await setup(["home"]);
		await expect(
			t.caller.terminal.claude.plugin.status({ target: "host" }),
		).rejects.toMatchObject({ message: "The terminal is not enabled" });
	});

	test("install answers the status after it and audits the version and outcome only", async () => {
		const t = await setup(["home", "terminal"], { installed: false });
		const status = await t.caller.terminal.claude.plugin.install({
			target: "host",
		});
		expect(status).toMatchObject({ target: "host", state: "installed" });
		expect(
			t.rows().filter((r) => r.action === "claude.plugin.install"),
		).toMatchObject([
			{
				action: "claude.plugin.install",
				target: "host",
				detail: {
					machine: "host",
					version: BUNDLE.version,
					outcome: "installed",
				},
			},
		]);
		const everything = JSON.stringify(t.rows());
		expect(everything).not.toContain("claude-marketplace");
		expect(everything).not.toContain(".claude");
		expect(everything).not.toContain("settings.json");
	});

	test("a failed install says the fixed sentence and audits the step", async () => {
		const t = await setup(["home", "terminal"], {
			installed: false,
			install: "SECRET-OUTPUT\nneo-cv:fail=marketplace\n",
		});
		await expect(
			t.caller.terminal.claude.plugin.install({ target: "host" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/marketplace add failed on This host/),
		});
		expect(
			t.rows().filter((r) => r.action === "claude.plugin.install"),
		).toMatchObject([
			{
				detail: {
					machine: "host",
					version: BUNDLE.version,
					outcome: "failed",
					step: "marketplace",
				},
			},
		]);
		expect(JSON.stringify(t.rows())).not.toContain("SECRET");
	});

	test("remove audits the machine and the outcome", async () => {
		const t = await setup();
		const status = await t.caller.terminal.claude.plugin.remove({
			target: "host",
		});
		expect(status.state).toBe("not-installed");
		expect(
			t.rows().filter((r) => r.action === "claude.plugin.remove"),
		).toMatchObject([
			{ target: "host", detail: { machine: "host", outcome: "removed" } },
		]);
	});

	test("reload refuses until the plugin is installed, then loads the running sessions and audits ids and outcomes", async () => {
		const t = await setup(["home", "terminal"], { installed: false });
		await expect(
			t.caller.terminal.claude.plugin.reload({ target: "host" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Install the plugin on This host first",
		});
		const session = await t.caller.terminal.sessions.create({ target: "host" });
		await t.caller.terminal.claude.plugin.install({ target: "host" });
		const result = await t.caller.terminal.claude.plugin.reload({
			target: "host",
		});
		expect(result).toEqual({
			results: [{ id: session.id, outcome: "sent" }],
		});
		expect(
			t.rows().filter((r) => r.action === "claude.plugin.reload"),
		).toMatchObject([
			{
				target: "host",
				detail: {
					machine: "host",
					sessions: [{ id: session.id, outcome: "sent" }],
				},
			},
		]);
		const recordCall = t.machine.calls.find((c) => c.script === RECORD_SCRIPT);
		expect(recordCall?.args).toEqual([A]);
		const pasteCall = t.machine.calls.find((c) => c.script === PASTE_SCRIPT);
		expect(pasteCall?.stdin).toBe("/reload-plugins");
		expect(pasteCall?.args?.[0]).toBe(session.id);
	});

	test("Load types into each pane inside the chat worker's pane lock", async () => {
		const withPane = vi.fn(
			async (_target: string, _id: string, fn: () => Promise<unknown>) => fn(),
		);
		const t = await setup(["home", "terminal"], {
			claudeTmux: { withPane },
		});
		const session = await t.caller.terminal.sessions.create({ target: "host" });
		await t.caller.terminal.claude.plugin.install({ target: "host" });
		const result = await t.caller.terminal.claude.plugin.reload({
			target: "host",
		});
		expect(result).toEqual({ results: [{ id: session.id, outcome: "sent" }] });
		expect(withPane).toHaveBeenCalledTimes(1);
		expect(withPane.mock.calls[0]?.slice(0, 2)).toEqual(["host", session.id]);
	});
});
