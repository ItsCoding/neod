import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	createHost,
	type RunScriptOptions,
	type TerminalDriver,
} from "@neo/host";
import {
	CONFIRM_MESSAGE,
	type DeviceInfo,
	type FeatureId,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { signIn } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { PollRequest } from "../claude-view/bridge/protocol.js";
import { createClaudeBridge } from "../claude-view/bridge/services.js";
import { CREW_SCRIPT } from "../claude-view/crew.js";
import { ROSTER_SCRIPT } from "../claude-view/roster.js";
import { ClaudeViewService } from "../claude-view/service.js";
import {
	CAPTURE_SCRIPT,
	ENTER_SCRIPT,
	KEY_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
} from "../claude-view/tmux-scripts.js";
import { TmuxSender } from "../claude-view/tmux-sender.js";
import type { SnapshotMessage, ViewMessage } from "../claude-view/wire.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, terminalSession } from "../db/schema.js";
import { TerminalRegistry } from "../terminal/registry.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const A = "11111111-1111-4111-8111-111111111111";
const dir = join(
	dirname(fileURLToPath(import.meta.url)),
	"../claude-view/fixtures",
);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const probeOut = (withClaude: boolean) =>
	[
		"pane 100 %3 777",
		...(withClaude
			? [
					`reg ${JSON.stringify({ pid: 102, sessionId: A, cwd: "/work/demo", startedAt: 1, status: "busy", version: "2.1.349" })}`,
				]
			: []),
		"ps 100 1",
		"ps 102 100",
		"end",
		"",
	].join("\n");

/** What the roster script answers for these neo terminal sessions (pane process 100 each, Claude 102 below the first). */
const rosterOut = (withClaude: boolean, ids: string[]) =>
	[
		...ids.map((id, i) => `tpane neo-${id} ${100 + i} %${i + 1} 4242`),
		...(withClaude
			? [
					`reg ${JSON.stringify({ pid: 102, sessionId: A, cwd: "/work/demo", startedAt: 1, status: "busy", version: "2.1.349" })}`,
				]
			: []),
		"ps 100 1",
		"ps 101 1",
		"ps 102 100",
		"end",
		"",
	].join("\n");

function fakeTerminal(withClaude = true) {
	/** The neo terminal session ids the roster lists (a test fills it with the sessions it made). */
	const rosterIds: string[] = [];
	const file = readFileSync(join(dir, "session-basic.jsonl"));
	// the tmux route's own programs (only the typing worker and the screen calls run them): a pane that shows what was pasted
	const pane = { pasted: "", panel: false };
	const reads: string[] = [];
	const rule = "─".repeat(60);
	const look = () =>
		[
			"mode 0 4242",
			"alive 1",
			`reg ${JSON.stringify({ pid: 102, sessionId: A, cwd: "/work/demo", startedAt: 1, status: pane.panel ? "waiting" : "idle", ...(pane.panel ? { waitingFor: "dialog open" } : {}), updatedAt: T0 / 1000 - 5 })}`,
			"screen",
			["● Done.", "", rule, `❯ ${pane.pasted}`, rule, "  ? for shortcuts"].join(
				"\n",
			),
		].join("\n");
	const runScript = vi.fn(async (o: RunScriptOptions) => {
		if (o.script === ROSTER_SCRIPT)
			return {
				code: 0,
				stdout: rosterOut(withClaude, rosterIds),
				stderr: "",
			};
		if (o.script === LOOK_SCRIPT)
			return { code: 0, stdout: look(), stderr: "" };
		if (o.script === PASTE_SCRIPT) {
			pane.pasted = o.stdin ?? "";
			return { code: 0, stdout: "", stderr: "" };
		}
		// the crew scan: one subagent the session started
		if (o.script === CREW_SCRIPT)
			return {
				code: 0,
				stdout: "agent a11111111111111111 1 100\nend\n",
				stderr: "",
			};
		if (o.script === ENTER_SCRIPT || o.script === KEY_SCRIPT)
			return { code: 0, stdout: "", stderr: "" };
		if (o.script === CAPTURE_SCRIPT)
			return { code: 0, stdout: "sum 2 10\nscreen\nStatus", stderr: "" };
		return { code: 0, stdout: probeOut(withClaude), stderr: "" };
	});
	const driver: Pick<TerminalDriver, "runScript" | "readClaudeTranscript"> = {
		runScript,
		async readClaudeTranscript(o) {
			reads.push(o.path);
			const start = o.fromEnd ? Math.max(0, file.length - o.maxBytes) : o.from;
			return {
				ino: "1",
				size: file.length,
				start,
				bytes: Buffer.from(file.subarray(start, start + o.maxBytes)),
			};
		},
	};
	return { driver, runScript, pane, reads, rosterIds };
}

async function setup(
	features: FeatureId[] = ["home", "terminal"],
	options: {
		withClaude?: boolean;
		service?: boolean;
		bridge?: boolean;
		/** The tmux route is wired (as the app does it). */
		tmux?: boolean;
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
	const registry = new TerminalRegistry({
		db,
		driver: host.terminal,
		user: "neo",
		clock: () => clock.now,
		timers: { setInterval: () => 0, clearInterval: () => {} },
	});
	const fake = fakeTerminal(options.withClaude ?? true);
	const claudeView =
		options.service === false
			? undefined
			: new ClaudeViewService({
					driver: () => fake.driver,
					limits: { scanMs: 20 },
				});
	const bridge = options.bridge
		? createClaudeBridge({
				db,
				now: () => clock.now,
				run: async () => ({ code: 0, stdout: "neo-cv:ok\n", stderr: "" }),
			})
		: undefined;
	const tmux =
		options.tmux && claudeView && bridge
			? new TmuxSender({
					inbox: bridge.inbox,
					service: claudeView,
					driver: () => fake.driver,
					now: () => clock.now,
					sleep: async () => {},
				})
			: undefined;
	if (tmux && claudeView && bridge) {
		claudeView.enableTmuxRoute();
		bridge.sender.setTmux(tmux);
	}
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
		services: { claudeView, claudeBridge: bridge, claudeTmux: tmux },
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
		tmux?.stop();
		claudeView?.stop();
		for (const s of await host.terminal.list()) {
			if (s.id) await host.terminal.kill(s.id);
		}
		db.$client.close();
	});
	const caller = appRouter.createCaller(ctx);
	const abort = new AbortController();
	cleanup.push(() => abort.abort());
	const caller2 = appRouter.createCaller(ctx, { signal: abort.signal });
	return {
		db,
		ctx,
		caller,
		host,
		registry,
		fake,
		claudeView,
		clock,
		bridge,
		/** The mod of Claude session `session` polls neo (as it does every 1.5 s). */
		poll(over: Partial<PollRequest> = {}) {
			return bridge?.inbox.poll("host", {
				v: 1,
				session: A,
				state: "idle",
				paused: false,
				acks: [],
				...over,
			});
		},
		/** auth.confirm: the password, once, for the next critical call. */
		confirm: () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5"),
		/** Opens a watch and reads its first message. */
		async firstMessage(id: string): Promise<ViewMessage> {
			const stop = new AbortController();
			const iterable = await appRouter
				.createCaller(ctx, { signal: stop.signal })
				.terminal.claude.watch({ id });
			const iterator = iterable[Symbol.asyncIterator]();
			try {
				const first = await iterator.next();
				return first.value as ViewMessage;
			} finally {
				stop.abort();
				await iterator.return?.(undefined);
			}
		},
		caller2,
		/** A chat view that stays open until the test ends (the tmux route types only into the pane of an open view). */
		async openView(id: string) {
			const stop = new AbortController();
			cleanup.push(() => stop.abort());
			const iterable = await appRouter
				.createCaller(ctx, { signal: stop.signal })
				.terminal.claude.watch({ id });
			const iterator = iterable[Symbol.asyncIterator]();
			await iterator.next();
			return () => {
				stop.abort();
				return iterator.return?.(undefined);
			};
		},
		rows: () => db.select().from(audit).all(),
	};
}

const hostSession = async (t: Awaited<ReturnType<typeof setup>>) =>
	(await t.caller.terminal.sessions.create({ target: "host" })).id;

describe("terminal.claude", () => {
	test("watch yields a snapshot of the session's transcript", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const first = (await t.firstMessage(id)) as SnapshotMessage;
		expect(first).toMatchObject({ type: "snapshot", sessionId: A });
		expect(first.items.length).toBeGreaterThan(3);
		expect(t.fake.runScript.mock.calls[0]?.[0].args).toEqual([id]);
		expect(t.fake.runScript.mock.calls[0]?.[0].target).toBeUndefined();
	});

	/** Opens a lane once the first crew scan has listed the agent; the watch stays open meanwhile. */
	async function openLane(
		t: Awaited<ReturnType<typeof setup>>,
		input: { id: string; sessionId: string; agentId: string },
	) {
		const stop = new AbortController();
		cleanup.push(() => stop.abort());
		const iterable = await appRouter
			.createCaller(t.ctx, { signal: stop.signal })
			.terminal.claude.lane(input);
		const iterator = iterable[Symbol.asyncIterator]();
		return {
			next: () => iterator.next(),
			stop: () => {
				stop.abort();
				return iterator.return?.(undefined);
			},
		};
	}

	test("lane yields the lane snapshot of a listed agent of the open view", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await t.openView(id);
		let first: IteratorResult<unknown> | undefined;
		await vi.waitFor(
			async () => {
				const lane = await openLane(t, {
					id,
					sessionId: A,
					agentId: "a11111111111111111",
				});
				first = await lane.next();
				await lane.stop();
			},
			{ timeout: 3_000, interval: 50 },
		);
		expect(first?.value).toMatchObject({
			type: "lane-snapshot",
			sessionId: A,
			agentId: "a11111111111111111",
		});
		// the agent's transcript is read from the path the server built, not from the client
		expect(t.fake.reads).toContain(
			`.claude/projects/-work-demo/${A}/subagents/agent-a11111111111111111.jsonl`,
		);
	});

	test("lane is refused for an unlisted agent, without an open view, for an API token and over a refused transport", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const input = { id, sessionId: A, agentId: "a11111111111111111" };
		const run = async (caller = t.caller) => {
			const it = await caller.terminal.claude.lane(input);
			return it[Symbol.asyncIterator]().next();
		};
		await expect(run()).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Open the chat view first",
		});
		await t.openView(id);
		await expect(
			(async () => {
				const it = await t.caller.terminal.claude.lane({
					...input,
					agentId: "a99999999999999999",
				});
				return it[Symbol.asyncIterator]().next();
			})(),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		])
			await expect(
				run(appRouter.createCaller({ ...t.ctx, ...marker } as Context)),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		t.ctx.forwardedProto = "http";
		await expect(run()).rejects.toMatchObject({
			message: TRANSPORT_REFUSED_MESSAGE,
		});
	});

	test("lane refuses an agent id outside the allowlist at the input", async () => {
		const t = await setup();
		const id = await hostSession(t);
		for (const agentId of ["../x", "a b", "", "a".repeat(129), "a;rm"])
			await expect(
				t.caller.terminal.claude.lane({ id, sessionId: A, agentId }),
			).rejects.toMatchObject({
				code: expect.stringMatching(/BAD_REQUEST|INVALID/),
			});
		await expect(
			t.caller.terminal.claude.lane({
				id,
				sessionId: "not-a-uuid",
				agentId: "a1",
			}),
		).rejects.toBeDefined();
	});

	test("lane is refused for a container shell and writes no audit row", async () => {
		const t = await setup(["home", "terminal", "docker"]);
		const targets = await t.caller.terminal.targets.list();
		const container = targets.find((target) => target.kind === "container");
		const session = await t.caller.terminal.sessions.create({
			target: container?.id ?? "",
		});
		await expect(
			(async () => {
				const it = await t.caller.terminal.claude.lane({
					id: session.id,
					sessionId: A,
					agentId: "a11111111111111111",
				});
				return it[Symbol.asyncIterator]().next();
			})(),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		const host = await hostSession(t);
		await t.openView(host);
		const before = t.rows().length;
		await vi.waitFor(
			async () => {
				const lane = await openLane(t, {
					id: host,
					sessionId: A,
					agentId: "a11111111111111111",
				});
				await lane.next();
				await lane.stop();
			},
			{ timeout: 3_000, interval: 50 },
		);
		expect(t.rows().length).toBe(before);
		expect(
			t.rows().filter((r) => r.action.includes("a11111111111111111")),
		).toEqual([]);
	});

	test("an API token or an Assistant run is refused (panel session only)", async () => {
		const t = await setup();
		const id = await hostSession(t);
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			await expect(refused.terminal.claude.probe({ id })).rejects.toMatchObject(
				{
					code: "FORBIDDEN",
				},
			);
			await expect(
				(async () => {
					const it = await refused.terminal.claude.watch({ id });
					return it[Symbol.asyncIterator]().next();
				})(),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				refused.terminal.claude.history({ id, sessionId: A, cursor: "f:10" }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(t.fake.runScript).not.toHaveBeenCalled();
	});

	test("the terminal transport rule applies", async () => {
		const t = await setup();
		const id = await hostSession(t);
		t.ctx.forwardedProto = "http";
		await expect(t.caller.terminal.claude.probe({ id })).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: TRANSPORT_REFUSED_MESSAGE,
		});
		await expect(
			t.caller.terminal.claude.history({ id, sessionId: A, cursor: "f:10" }),
		).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
		await expect(
			(async () => {
				const it = await t.caller.terminal.claude.watch({ id });
				return it[Symbol.asyncIterator]().next();
			})(),
		).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
		// the refusal audit is one row per window, not one per call
		expect(
			t.rows().filter((r) => r.action === "terminal.refused transport").length,
		).toBeGreaterThanOrEqual(1);
		expect(t.fake.runScript).not.toHaveBeenCalled();
	});

	test("a container shell is refused and audited by watch and history, and probed quietly", async () => {
		const t = await setup(["home", "terminal", "docker"]);
		const targets = await t.caller.terminal.targets.list();
		const container = targets.find((target) => target.kind === "container");
		const session = await t.caller.terminal.sessions.create({
			target: container?.id ?? "",
		});
		// a probe polls: it answers "no Claude" and writes no row, however often it runs
		for (let i = 0; i < 3; i++)
			await expect(
				t.caller.terminal.claude.probe({ id: session.id }),
			).resolves.toEqual({ present: false, state: "none" });
		expect(
			t.rows().filter((r) => r.action === "claude.view.refused container"),
		).toEqual([]);
		for (const run of [
			() =>
				t.caller.terminal.claude.history({
					id: session.id,
					sessionId: A,
					cursor: "f:10",
				}),
			async () => {
				const it = await t.caller.terminal.claude.watch({ id: session.id });
				return it[Symbol.asyncIterator]().next();
			},
		])
			await expect(run()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("container shells"),
			});
		expect(
			t.rows().filter((r) => r.action === "claude.view.refused container"),
		).toMatchObject([{ target: session.id }, { target: session.id }]);
		expect(t.fake.runScript).not.toHaveBeenCalled();
	});

	test("a session on a saved server has no chat, no message and no approval while its switch is off", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.db.update(terminalSession).set({ target: "srv-0a1b2c3d" }).run();
		const probe = () => t.caller.terminal.claude.probe({ id });
		await expect(probe()).resolves.toEqual({ present: false, state: "none" });
		// its switch is off: with it on, the chat and the dialogs open (below, and `terminal-claude-approvals.test.ts`)
		const chatOn = vi.fn(() => false);
		Object.assign(t.ctx.services, { claudeServers: { chatOn } });
		await expect(probe()).resolves.toEqual({ present: false, state: "none" });
		expect(chatOn).toHaveBeenCalledWith("srv-0a1b2c3d");
		const first = async <T>(call: Promise<AsyncIterable<T>>) =>
			(await call)[Symbol.asyncIterator]().next();
		for (const run of [
			() => first(t.caller.terminal.claude.watch({ id })),
			() =>
				t.caller.terminal.claude.history({ id, sessionId: A, cursor: "f:10" }),
			() =>
				t.caller.terminal.claude.send({
					id,
					clientId: A,
					kind: "prompt",
					text: "hi",
				}),
			() => t.caller.terminal.claude.commands({ id }),
			() => t.caller.terminal.claude.peek({ id }),
			() => t.caller.terminal.claude.approvals.arm({ id }),
			() => first(t.caller.terminal.claude.approvals.watch({ id })),
		])
			await expect(run()).rejects.toMatchObject({
				code: "FORBIDDEN",
				message:
					"Switch on “Claude Code” in the server's details to use the chat view.",
			});
		expect(t.fake.runScript).not.toHaveBeenCalled();
	});

	test("a switched-on saved server is probed by its own service, and its chat opens for the panel", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.db.update(terminalSession).set({ target: "srv-0a1b2c3d" }).run();
		const found = { present: true, state: "waiting" as const };
		const claudeServers = {
			chatOn: vi.fn(() => true),
			probe: vi.fn(async () => found),
		};
		Object.assign(t.ctx.services, { claudeServers });
		await expect(t.caller.terminal.claude.probe({ id })).resolves.toEqual(
			found,
		);
		expect(claudeServers.probe).toHaveBeenCalledWith("srv-0a1b2c3d", id);
		await expect(
			t.caller.terminal.claude.commands({ id }),
		).resolves.toHaveProperty("commands");
		// an API token or an Assistant run gets nothing of it, as of a machine's
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			await expect(
				refused.terminal.claude.commands({ id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
	});

	test("what the owner does on a saved server's session is told to its service, to try an away server now", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.db.update(terminalSession).set({ target: "srv-0a1b2c3d" }).run();
		const wake = vi.fn();
		Object.assign(t.ctx.services, {
			claudeServers: {
				chatOn: () => true,
				probe: async () => ({ present: false, state: "unreachable" as const }),
				wake,
			},
		});
		const kinds = () => wake.mock.calls.map(([, kind]) => kind);
		// a list of sessions only glances at what neod knows: a server that is away is left alone
		await expect(
			t.caller.terminal.claude.probe({ id, glance: true }),
		).resolves.toEqual({ present: false, state: "unreachable" });
		expect(wake).not.toHaveBeenCalled();
		// opening the page asks for the state
		await t.caller.terminal.claude.probe({ id });
		expect(wake.mock.calls).toEqual([["srv-0a1b2c3d", "look"]]);
		wake.mockClear();
		await t.caller.terminal.claude
			.send({ id, kind: "stop", clientId: A })
			.catch(() => undefined);
		expect(kinds()).toEqual(["look", "press"]);
		wake.mockClear();
		await t.caller.terminal.claude
			.closeOverlay({ id, sum: "1 1" })
			.catch(() => undefined);
		expect(kinds()).toEqual(["look", "press"]);
	});

	test("a chat that is closed and opened again within five minutes writes one row", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const count = () =>
			t.rows().filter((r) => r.action === "claude.view").length;
		await t.firstMessage(id);
		await t.firstMessage(id);
		await t.firstMessage(id);
		expect(count()).toBe(1);
		t.clock.now += 5 * 60_000 + 1;
		await t.firstMessage(id);
		expect(count()).toBe(2);
	});

	test("the audit row carries ids only", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await t.firstMessage(id);
		const rows = t.rows().filter((r) => r.action === "claude.view");
		expect(rows).toMatchObject([
			{
				target: id,
				actor: "owner",
				detail: { machine: "host", claudeSession: A, outcome: "following" },
			},
		]);
		expect(JSON.stringify(t.rows())).not.toMatch(
			/List the files|\/work\/demo|demo session/,
		);
	});

	test("a pane without Claude opens an empty view and is audited as no-claude", async () => {
		const t = await setup(["home", "terminal"], { withClaude: false });
		const id = await hostSession(t);
		const first = (await t.firstMessage(id)) as SnapshotMessage;
		expect(first).toMatchObject({
			type: "snapshot",
			sessionId: null,
			status: { state: "none" },
			items: [],
		});
		expect(t.rows().filter((r) => r.action === "claude.view")).toMatchObject([
			{ detail: { outcome: "no-claude", claudeSession: null } },
		]);
	});

	test("history pages the transcript of the open view", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const stop = new AbortController();
		const iterable = await appRouter
			.createCaller(t.ctx, { signal: stop.signal })
			.terminal.claude.watch({ id });
		const iterator = iterable[Symbol.asyncIterator]();
		const snapshot = (await iterator.next()).value as SnapshotMessage;
		await expect(
			t.caller.terminal.claude.history({
				id,
				sessionId: A,
				cursor: snapshot.olderCursor ?? "f:1",
			}),
		).resolves.toMatchObject({ sessionId: A });
		await expect(
			t.caller.terminal.claude.history({
				id,
				sessionId: "22222222-2222-4222-8222-222222222222",
				cursor: "f:1",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			t.caller.terminal.claude.history({
				id,
				sessionId: "not-a-uuid",
				cursor: "f:1",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		stop.abort();
		await iterator.return?.(undefined);
	});

	test("full and image are panel only, need an open view and check the line", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const input = (src: number, itemId: string) => ({
			id,
			sessionId: A,
			src,
			itemId,
			field: "text" as const,
		});
		// no open view
		await expect(
			t.caller.terminal.claude.full(input(0, "x")),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Open the chat view first",
		});
		await expect(
			t.caller.terminal.claude.image({
				id,
				sessionId: A,
				src: 0,
				itemId: "x",
				index: 0,
				part: 0,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// an API token or an Assistant run
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			await expect(
				refused.terminal.claude.full(input(0, "x")),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				refused.terminal.claude.image({
					id,
					sessionId: A,
					src: 0,
					itemId: "x",
					index: 0,
					part: 0,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		// with an open view
		const stop = new AbortController();
		const iterator = (
			await appRouter
				.createCaller(t.ctx, { signal: stop.signal })
				.terminal.claude.watch({ id })
		)[Symbol.asyncIterator]();
		const snapshot = (await iterator.next()).value as SnapshotMessage;
		const message = snapshot.items.find(
			(item) => item.kind === "assistant-text" && item.src !== undefined,
		);
		expect(message?.src).toBeDefined();
		await expect(
			t.caller.terminal.claude.full(
				input(message?.src as number, message?.id ?? ""),
			),
		).resolves.toMatchObject({ kind: "text", cut: false });
		await expect(
			t.caller.terminal.claude.full(
				input((message?.src as number) + 1, message?.id ?? ""),
			),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			t.caller.terminal.claude.full({
				...input(0, "x"),
				field: "nope" as "text",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		stop.abort();
		await iterator.return?.(undefined);
		// no audit row for a read of what the chat already shows
		expect(t.rows().filter((r) => r.action.includes("full"))).toEqual([]);
	});

	test("history without an open view says so", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await expect(
			t.caller.terminal.claude.history({ id, sessionId: A, cursor: "f:10" }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Open the chat view first",
		});
	});

	test("probe says whether Claude runs in the session", async () => {
		const t = await setup();
		const id = await hostSession(t);
		t.fake.rosterIds.push(id);
		await expect(t.caller.terminal.claude.probe({ id })).resolves.toEqual({
			present: true,
			state: "busy",
		});
		const none = await setup(["home", "terminal"], { withClaude: false });
		const noneId = await hostSession(none);
		none.fake.rosterIds.push(noneId);
		await expect(
			none.caller.terminal.claude.probe({ id: noneId }),
		).resolves.toEqual({
			present: false,
			state: "none",
		});
		expect(t.rows().filter((r) => r.action.startsWith("claude."))).toEqual([]);
	});

	test("an ended or unknown session is refused like terminal.history", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const unknown = "zzzzzzzzzz";
		await expect(
			t.caller.terminal.claude.probe({ id: unknown }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			(async () => {
				const it = await t.caller.terminal.claude.watch({ id: unknown });
				return it[Symbol.asyncIterator]().next();
			})(),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			t.caller.terminal.claude.history({
				id: unknown,
				sessionId: A,
				cursor: "f:1",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		// its shell ends by itself
		await t.host.terminal.kill(id);
		t.clock.now += 1000;
		await t.registry.reconcile();
		await expect(t.caller.terminal.claude.probe({ id })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(
			(async () => {
				const it = await t.caller.terminal.claude.watch({ id });
				return it[Symbol.asyncIterator]().next();
			})(),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			t.caller.terminal.claude.history({ id, sessionId: A, cursor: "f:1" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("without the terminal feature or the service the calls are unavailable", async () => {
		const off = await setup(["home"]);
		await expect(
			off.caller.terminal.claude.probe({ id: "abcdefghij" }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		const bare = await setup(["home", "terminal"], { service: false });
		const id = await hostSession(bare);
		await expect(
			bare.caller.terminal.claude.probe({ id }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "The chat view is not available",
		});
	});

	test("too many views are refused and audited", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const stops: AbortController[] = [];
		const iterators: AsyncIterator<unknown>[] = [];
		for (let i = 0; i < 8; i++) {
			const stop = new AbortController();
			stops.push(stop);
			const it = (
				await appRouter
					.createCaller(t.ctx, { signal: stop.signal })
					.terminal.claude.watch({ id })
			)[Symbol.asyncIterator]();
			await it.next();
			iterators.push(it);
		}
		await expect(
			(async () => {
				const it = await t.caller.terminal.claude.watch({ id });
				return it[Symbol.asyncIterator]().next();
			})(),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			t.rows().filter((r) => r.action === "claude.view.refused too-many"),
		).toHaveLength(1);
		for (const stop of stops) stop.abort();
		for (const it of iterators) await it.return?.(undefined);
	});
});

const C1 = "00000000-0000-4000-8000-000000000001";
const C2 = "00000000-0000-4000-8000-000000000002";
const C3 = "00000000-0000-4000-8000-000000000003";

describe("terminal.claude sending", () => {
	test("send needs no unlock and no confirmation: signed in with terminal access is enough, at any time", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.poll();
		const sent = await t.caller.terminal.claude.send({
			id,
			clientId: C1,
			kind: "prompt",
			text: "hi",
		});
		expect(sent.send).toMatchObject({ state: "queued", kind: "prompt" });
		// the same press again: the same message
		const again = await t.caller.terminal.claude.send({
			id,
			clientId: C1,
			kind: "prompt",
			text: "hi",
		});
		expect(again.send.id).toBe(sent.send.id);
		// hours later: still nothing to unlock
		t.clock.now += 3 * 3_600_000;
		t.poll();
		const later = await t.caller.terminal.claude.send({
			id,
			clientId: C2,
			kind: "prompt",
			text: "x",
		});
		expect(later.send).toMatchObject({ state: "queued" });
	});

	test("there is no unlock procedure any more", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const names = Object.keys(appRouter._def.procedures);
		expect(names).toContain("terminal.claude.send");
		for (const gone of ["arm", "disarm", "armed"])
			expect(names).not.toContain(`terminal.claude.${gone}`);
		expect(t.bridge).not.toHaveProperty("arms");
	});

	describe("the chat has the terminal's access, no more and no less", () => {
		const policyWith = (level: "hidden" | "view" | "full") => {
			const policy = structuredClone(PRESET);
			policy.levels.hostTerminal.lan = level;
			return policy;
		};
		/** Does a call of the terminal itself (its history, a read of the shell at `change`) get past the gate? */
		const terminalPasses = async (
			t: Awaited<ReturnType<typeof setup>>,
			id: string,
		) =>
			t.caller.terminal.history({ id, lines: 5 }).then(
				() => true,
				(error: { code?: string }) => error.code !== "FORBIDDEN",
			);
		const calls = (
			t: Awaited<ReturnType<typeof setup>>,
			id: string,
			who = t.caller,
		) => ({
			send: () =>
				who.terminal.claude.send({
					id,
					clientId: C1,
					kind: "prompt",
					text: "hi",
				}),
			stop: () => who.terminal.claude.send({ id, clientId: C2, kind: "stop" }),
			command: () =>
				who.terminal.claude.send({
					id,
					clientId: C3,
					kind: "command",
					command: "model",
				}),
			cancel: () =>
				who.terminal.claude.cancel({ id, sendId: `s_${"a".repeat(22)}` }),
			commands: () => who.terminal.claude.commands({ id }),
			closeOverlay: () => who.terminal.claude.closeOverlay({ id, sum: "2 10" }),
		});

		test.each([
			["hidden", false],
			["view", false],
			["full", true],
		] as const)(
			"terminal app %s on this network: the chat may write = %s, exactly as the terminal may",
			async (level, allowed) => {
				const t = await setup(["home", "terminal"], {
					bridge: true,
					tmux: true,
				});
				const id = await hostSession(t);
				t.poll();
				await t.openView(id);
				writePolicy(t.db, policyWith(level), "owner", T0);
				expect(await terminalPasses(t, id)).toBe(allowed);
				for (const [name, run] of Object.entries(calls(t, id))) {
					const result = await run().then(
						() => "passed",
						(error: { code?: string; message?: string }) => error,
					);
					if (allowed)
						// past the gate: whatever it says is about the message, never about access
						expect(
							result === "passed" ? "" : String((result as Error).message),
							name,
						).not.toMatch(/Not available|view only|not available|Unlock/i);
					else expect(result, name).toMatchObject({ code: "FORBIDDEN" });
				}
			},
		);

		test("a send, a Stop and a command from a network where the Terminal app is off reach nothing", async () => {
			const t = await setup(["home", "terminal"], { bridge: true, tmux: true });
			const id = await hostSession(t);
			t.poll();
			writePolicy(t.db, policyWith("hidden"), "owner", T0);
			const before = t.fake.runScript.mock.calls.length;
			for (const run of Object.values(calls(t, id)))
				await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(t.fake.runScript.mock.calls.length).toBe(before);
			expect(
				t.bridge?.inbox.sends({ target: "host", claudeSession: A }),
			).toEqual([]);
		});

		test("the transport rule of the terminal applies to the chat's writes too", async () => {
			const t = await setup(["home", "terminal"], { bridge: true });
			const id = await hostSession(t);
			t.ctx.forwardedProto = "http";
			await expect(terminalPasses(t, id)).resolves.toBe(false);
			for (const [name, run] of Object.entries(calls(t, id)))
				await expect(run(), name).rejects.toMatchObject({
					message: TRANSPORT_REFUSED_MESSAGE,
				});
		});

		test("a machine's session is judged by the Shells app, like the machine's terminal", async () => {
			const t = await setup(["home", "terminal"], { bridge: true });
			const id = await hostSession(t);
			// the app of the call is the one of the session's target: the host's here
			const policy = structuredClone(PRESET);
			policy.levels.shells.lan = "hidden";
			policy.levels.hostTerminal.lan = "full";
			writePolicy(t.db, policy, "owner", T0);
			await expect(terminalPasses(t, id)).resolves.toBe(true);
			t.poll();
			await expect(calls(t, id).send()).resolves.toMatchObject({
				send: { state: "queued" },
			});
		});
	});

	test("an API token or an Assistant run is refused on every procedure", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			for (const call of [
				() => refused.terminal.claude.send({ id, clientId: C1, kind: "stop" }),
				() =>
					refused.terminal.claude.cancel({ id, sendId: `s_${"a".repeat(22)}` }),
				() => refused.terminal.claude.commands({ id }),
			])
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(t.fake.runScript).not.toHaveBeenCalled();
		expect(t.rows().filter((r) => r.action.startsWith("claude."))).toEqual([]);
	});

	test("the terminal transport rule applies", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.ctx.forwardedProto = "http";
		await expect(
			t.caller.terminal.claude.send({ id, clientId: C1, kind: "stop" }),
		).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
	});

	test("a container shell is refused", async () => {
		const t = await setup(["home", "terminal", "docker"], { bridge: true });
		const targets = await t.caller.terminal.targets.list();
		const container = targets.find((target) => target.kind === "container");
		const session = await t.caller.terminal.sessions.create({
			target: container?.id ?? "",
		});
		for (const run of [
			() =>
				t.caller.terminal.claude.send({
					id: session.id,
					clientId: C1,
					kind: "stop",
				}),
			() => t.caller.terminal.claude.commands({ id: session.id }),
		])
			await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
	});

	test("the audit rows carry ids and enums only", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.poll();
		const prompt = await t.caller.terminal.claude.send({
			id,
			clientId: C1,
			kind: "prompt",
			text: "SECRET PROMPT TEXT",
		});
		const command = await t.caller.terminal.claude.send({
			id,
			clientId: C2,
			kind: "command",
			command: "model",
			args: "secret-arg",
		});
		const offered = t.poll();
		expect(offered).toHaveLength(1);
		t.poll({ acks: [{ id: prompt.send.id, outcome: "submitted" }] });
		t.poll({
			acks: [{ id: command.send.id, outcome: "ran", text: "SECRET OUTPUT" }],
		});
		const rows = t.rows().filter((r) => r.action.startsWith("claude."));
		expect(rows.map((r) => r.action)).toEqual([
			"claude.send",
			"claude.send",
			"claude.send.settled",
			"claude.send.settled",
		]);
		expect(rows[0]).toMatchObject({
			target: id,
			actor: "owner",
			detail: {
				machine: "host",
				claudeSession: A,
				kind: "prompt",
				length: 18,
				source: "mod",
				outcome: "queued",
				sendId: prompt.send.id,
			},
		});
		expect(rows[1]?.detail).toMatchObject({
			kind: "command",
			command: "model",
			length: 10,
		});
		expect(rows[2]).toMatchObject({
			target: id,
			actor: "owner",
			ip: "127.0.0.1",
			detail: {
				machine: "host",
				claudeSession: A,
				kind: "prompt",
				sendId: prompt.send.id,
				outcome: "submitted",
			},
		});
		expect(rows[3]?.detail).toMatchObject({ command: "model", outcome: "ran" });
		expect(JSON.stringify(t.rows())).not.toMatch(/SECRET|secret-arg/);
	});

	test("a refusal is audited by its reason", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.poll();
		await expect(
			t.caller.terminal.claude.send({
				id,
				clientId: C2,
				kind: "prompt",
				text: "/compact",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "Commands go in as /name.",
		});
		await expect(
			t.caller.terminal.claude.send({
				id,
				clientId: C3,
				kind: "command",
				command: "logout",
			}),
		).rejects.toThrow("That command can only be run in the terminal.");
		const rows = t
			.rows()
			.filter((r) => r.action.startsWith("claude.send.refused"));
		expect(rows.map((r) => r.action)).toEqual([
			"claude.send.refused slash",
			"claude.send.refused command-blocked",
		]);
		expect(rows[0]).toMatchObject({
			target: id,
			detail: { machine: "host", kind: "prompt" },
		});
		expect(JSON.stringify(rows)).not.toContain("compact");
	});

	test("the same refusal of a session is audited once a minute", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		for (const clientId of [C1, C2, C3])
			await expect(
				t.caller.terminal.claude.send({
					id,
					clientId,
					kind: "prompt",
					text: "hi",
				}),
			).rejects.toThrow("The neod mod is not loaded in this Claude session.");
		const count = () =>
			t.rows().filter((r) => r.action === "claude.send.refused mod-not-loaded")
				.length;
		expect(count()).toBe(1);
		t.clock.now += 61_000;
		await expect(
			t.caller.terminal.claude.send({
				id,
				clientId: C1,
				kind: "prompt",
				text: "hi",
			}),
		).rejects.toThrow("The neod mod is not loaded in this Claude session.");
		expect(count()).toBe(2);
	});

	test("a session without the mod says so, a paused one says that", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		await expect(
			t.caller.terminal.claude.send({
				id,
				clientId: C1,
				kind: "prompt",
				text: "hi",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "The neod mod is not loaded in this Claude session.",
		});
		t.poll({ paused: true });
		await expect(
			t.caller.terminal.claude.send({
				id,
				clientId: C2,
				kind: "prompt",
				text: "hi",
			}),
		).rejects.toMatchObject({
			message: "Sending is paused in the terminal (/neo-resume).",
		});
		const none = await setup(["home", "terminal"], {
			bridge: true,
			withClaude: false,
		});
		const noneId = await hostSession(none);
		await expect(
			none.caller.terminal.claude.send({
				id: noneId,
				clientId: C1,
				kind: "stop",
			}),
		).rejects.toMatchObject({
			message: "Claude Code is not running in this session.",
		});
	});

	test("commands lists the mod's commands with neo's verdict", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.poll({
			commands: [
				{ name: "usage", description: "Show usage", source: "builtin" },
				{ name: "review", description: "R", source: "plugin" },
			],
		});
		expect(await t.caller.terminal.claude.commands({ id })).toEqual({
			commands: [
				{
					name: "usage",
					description: "Show usage",
					source: "builtin",
					allowed: false,
					panel: true,
				},
				{ name: "review", description: "R", source: "plugin", allowed: false },
			],
		});
	});

	test("cancel takes back a message that waits", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.poll();
		const sent = await t.caller.terminal.claude.send({
			id,
			clientId: C1,
			kind: "prompt",
			text: "a",
		});
		expect(
			(await t.caller.terminal.claude.cancel({ id, sendId: sent.send.id })).send
				.state,
		).toBe("cancelled");
		await expect(
			t.caller.terminal.claude.cancel({ id, sendId: sent.send.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a command that opens a panel in the terminal is refused with a word that says so", async () => {
		const t = await setup(["home", "terminal"], { bridge: true });
		const id = await hostSession(t);
		t.poll();
		await expect(
			t.caller.terminal.claude.send({
				id,
				clientId: C1,
				kind: "command",
				command: "usage",
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "This command opens a panel in the terminal. Run it there.",
		});
	});

	test("without the sender the calls are unavailable", async () => {
		const t = await setup(["home", "terminal"]);
		const id = await hostSession(t);
		await expect(
			t.caller.terminal.claude.commands({ id }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});
});

describe("terminal.claude, the tmux route", () => {
	const scripts = (t: Awaited<ReturnType<typeof setup>>) =>
		t.fake.runScript.mock.calls.map((call) => call[0].script);

	test("send takes the tmux route and audits source tmux with ids only", async () => {
		const t = await setup(["home", "terminal"], { bridge: true, tmux: true });
		const id = await hostSession(t);
		await t.openView(id);
		const sent = await t.caller.terminal.claude.send({
			id,
			clientId: C1,
			kind: "prompt",
			text: "hello",
		});
		expect(sent.send).toMatchObject({
			state: "queued",
			source: "tmux",
			kind: "prompt",
		});
		await vi.waitFor(() => expect(scripts(t)).toContain(ENTER_SCRIPT));
		const typed = t.fake.runScript.mock.calls.find(
			(call) => call[0].script === PASTE_SCRIPT,
		);
		expect(typed?.[0].stdin).toBe("hello");
		const rows = t.rows().filter((r) => r.action === "claude.send");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.detail).toMatchObject({
			source: "tmux",
			kind: "prompt",
			length: 5,
			outcome: "queued",
		});
		expect(JSON.stringify(t.rows())).not.toContain("hello");
		// the mod was never offered it
		expect(t.poll()).toEqual([]);
	});

	test("without an open view there is no tmux route", async () => {
		const t = await setup(["home", "terminal"], { bridge: true, tmux: true });
		const id = await hostSession(t);
		await expect(
			t.caller.terminal.claude.send({
				id,
				clientId: C1,
				kind: "prompt",
				text: "hello",
			}),
		).rejects.toMatchObject({ message: expect.stringContaining("mod") });
	});

	test("peek needs no unlock but is panel only and judged like terminal.history", async () => {
		const t = await setup(["home", "terminal"], { bridge: true, tmux: true });
		const id = await hostSession(t);
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		])
			await expect(
				appRouter
					.createCaller({ ...t.ctx, ...marker } as Context)
					.terminal.claude.peek({ id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		// the screen is read from the pane the follower found Claude in: it needs the open view
		await expect(t.caller.terminal.claude.peek({ id })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await t.openView(id);
		const peeked = await t.caller.terminal.claude.peek({ id });
		expect(peeked).toEqual({
			text: "Status",
			sum: "2 10",
			stable: true,
			panel: false,
		});
		// the panel flag is read from the live session's registry entry
		t.fake.pane.panel = true;
		expect(await t.caller.terminal.claude.peek({ id })).toMatchObject({
			panel: true,
		});
		// a read: no audit row of its own (only the view that was opened)
		expect(
			t
				.rows()
				.filter(
					(r) => r.action.startsWith("claude.") && r.action !== "claude.view",
				),
		).toEqual([]);
	});

	test("closeOverlay needs no unlock and refuses a malformed checksum at the input", async () => {
		const t = await setup(["home", "terminal"], { bridge: true, tmux: true });
		const id = await hostSession(t);
		await t.openView(id);
		await expect(
			t.caller.terminal.claude.closeOverlay({ id, sum: "1;2" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		// no panel is open: Escape is never sent
		expect(
			await t.caller.terminal.claude.closeOverlay({ id, sum: "2 10" }),
		).toMatchObject({ ok: false, reason: "no-panel" });
		t.fake.pane.panel = true;
		expect(
			await t.caller.terminal.claude.closeOverlay({ id, sum: "2 10" }),
		).toEqual({ ok: true });
		const key = t.fake.runScript.mock.calls.find(
			(call) => call[0].script === KEY_SCRIPT,
		);
		expect(key?.[0].args?.slice(4)).toEqual(["close", "2 10"]);
		const rows = t.rows().filter((r) => r.action === "claude.key");
		expect(rows).toHaveLength(2);
		expect(rows[0]?.detail).toMatchObject({ key: "close" });
		expect(rows[1]?.detail).toMatchObject({
			machine: "host",
			key: "close",
			outcome: "ok",
		});
	});
});
