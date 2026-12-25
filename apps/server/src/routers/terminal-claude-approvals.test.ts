import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { createHost, type RunScriptOptions } from "@neo/host";
import { TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { signIn } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { ARM_SCRIPT } from "../claude-view/approval/arm-script.js";
import { ApprovalService } from "../claude-view/approval/service.js";
import type { ApprovalsMessage } from "../claude-view/approval/wire.js";
import { createClaudeBridge } from "../claude-view/bridge/services.js";
import { PROBE_SCRIPT } from "../claude-view/probe.js";
import { ClaudeViewService } from "../claude-view/service.js";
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
const DEVICE_1 = "00000000-0000-4000-8000-000000000001";
const DEVICE_2 = "00000000-0000-4000-8000-000000000002";

const cleanup: Array<() => Promise<void> | void> = [];
const sockets: Socket[] = [];
afterEach(async () => {
	for (const s of sockets.splice(0)) s.destroy();
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await sleep(5);
	}
}

const probeOut = (withClaude: boolean) =>
	[
		"pane 100",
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

async function setup(withClaude = true) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	const second = await signIn(auth, PASSWORD, "127.0.0.2", "other", false);
	if (!("session" in login) || !("session" in second))
		throw new Error("expected a session");
	const host = createHost({ NEO_HOST: "mock" });
	const registry = new TerminalRegistry({
		db,
		driver: host.terminal,
		user: "neo",
		clock: () => clock.now,
		timers: { setInterval: () => 0, clearInterval: () => {} },
	});
	const armCalls: string[][] = [];
	const runScript = vi.fn(async (o: RunScriptOptions) => {
		if (o.script === ARM_SCRIPT) {
			armCalls.push(o.args ?? []);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (o.script === PROBE_SCRIPT)
			return { code: 0, stdout: probeOut(withClaude), stderr: "" };
		return { code: 0, stdout: "", stderr: "" };
	});
	const claudeView = new ClaudeViewService({
		driver: () => ({ ...host.terminal, runScript }) as never,
	});
	const bridge = createClaudeBridge({
		db,
		now: () => clock.now,
		run: async () => ({ code: 0, stdout: "neo-cv:ok\n", stderr: "" }),
	});
	const socketDir = mkdtempSync("/tmp/cv-ra-");
	const rows: Array<{ action: string; detail: Record<string, unknown> }> = [];
	const approvals = new ApprovalService({
		run: runScript,
		driverTarget: () => undefined,
		link: { acquire: () => () => {}, transport: () => "socket" },
		socketDir,
		sessionName: () => "build",
		terminalEnded: () => false,
		audit: (row) => rows.push(row),
		auditKey: () => Buffer.from("k".repeat(32)),
		clock: () => clock.now,
	});
	const path = await approvals.listen("host");
	const csrf = createCsrf(db, T0);
	const contextOf = (s: typeof login.session) =>
		({
			deps: {
				db,
				auth,
				host,
				clock: () => clock.now,
				config: {
					origins: [],
					features: ["home", "terminal"],
					version: "1",
					cookieSecure: "false",
				},
			},
			csrf,
			metrics: {},
			terminal: registry,
			services: {
				claudeView,
				claudeBridge: bridge,
				claudeApprovals: approvals,
			},
			session: s,
			ip: "127.0.0.1",
			network: "lan",
			peer: "127.0.0.1",
			forwardedProto: undefined,
			policy: { transportMode: () => "interim" },
			refusal: createRefusalAudit(db, () => clock.now),
			userAgent: undefined,
			csrfHeader: csrf.token(s.id),
			secureCookie: false,
			requireHttp: () => {},
			setCookie: () => {},
		}) as unknown as Context;
	const ctx = contextOf(login.session);
	const ctx2 = contextOf(second.session);
	cleanup.push(async () => {
		await approvals.stop();
		claudeView.stop();
		for (const s of await host.terminal.list()) {
			if (s.id) await host.terminal.kill(s.id);
		}
		rmSync(socketDir, { recursive: true, force: true });
		db.$client.close();
	});
	return {
		db,
		ctx,
		caller: appRouter.createCaller(ctx),
		caller2: appRouter.createCaller(ctx2),
		clock,
		runScript,
		armCalls,
		approvals,
		path,
		bridge,
		auditRows: () => db.select().from(audit).all(),
		serviceRows: rows,
	};
}

type T = Awaited<ReturnType<typeof setup>>;
const hostSession = async (t: T) =>
	(await t.caller.terminal.sessions.create({ target: "host" })).id;

let counter = 0;
/** The hook of one dialog: sends the request line, collects what comes back. */
function hook(path: string, over: Record<string, unknown> = {}) {
	counter += 1;
	const socket = connect(path);
	sockets.push(socket);
	let buffer = "";
	socket.on("error", () => {});
	socket.on("data", (d) => {
		buffer += d.toString();
	});
	const id = `1766000000-${counter}-0123456789ab`;
	socket.write(
		`${JSON.stringify({
			v: 1,
			id,
			event: "PermissionRequest",
			session: A,
			cwd: "/work/demo",
			tool: "Read",
			toolUse: `toolu_${counter}`,
			input: { file_path: "/work/demo/a.ts" },
			suggestions: [],
			mode: "default",
			wait: 900,
			...over,
		})}\n`,
	);
	return {
		id,
		get reply() {
			return buffer.includes("\n")
				? (JSON.parse(buffer.split("\n")[0] as string) as Record<
						string,
						unknown
					>)
				: null;
		},
	};
}

async function firstMessage(t: T, id: string): Promise<ApprovalsMessage> {
	const stop = new AbortController();
	const iterable = await appRouter
		.createCaller(t.ctx, { signal: stop.signal })
		.terminal.claude.approvals.watch({ id });
	const iterator = iterable[Symbol.asyncIterator]();
	try {
		return (await iterator.next()).value as ApprovalsMessage;
	} finally {
		stop.abort();
		await iterator.return?.(undefined);
	}
}

describe("terminal.claude.approvals", () => {
	test("arm needs no confirmation: the terminal's access is all it asks, after its checks", async () => {
		const t = await setup();
		const id = await hostSession(t);
		// a probe without Claude fails first
		const none = await setup(false);
		const noneId = await hostSession(none);
		await expect(
			none.caller.terminal.claude.approvals.arm({ id: noneId }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(none.approvals.message(noneId).arm).toBeNull();

		// no confirmation was given: armed all the same, with an audit row
		await t.caller.terminal.claude.approvals.arm({ id, scope: "read-only" });
		const message = t.approvals.message(id);
		expect(message.arm).toMatchObject({
			scope: "read-only",
			claudeSession: A,
		});
		expect(message.arm).not.toHaveProperty("sendWindowUntil");
		expect(
			t.auditRows().filter((r) => r.action === "claude.approvals.arm"),
		).toMatchObject([
			{
				target: id,
				detail: { machine: "host", claudeSession: A, scope: "read-only" },
			},
		]);
	});

	test("answers need what the terminal needs and nothing more: a critical one asks for no fresh confirmation either", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await t.caller.terminal.claude.approvals.arm({ id });
		const read = hook(t.path);
		await until(() => t.approvals.message(id).requests.length === 1);
		// an ordinary Read, hours after switching on: no confirmation, no unlock
		t.clock.now += 3 * 3_600_000;
		await expect(
			t.caller.terminal.claude.approvals.answer({
				id,
				request: read.id,
				verdict: "allow",
			}),
		).resolves.toEqual({ outcome: "delivered" });
		// a Bash command is critical by what it does: the chat's confirm dialog is its confirmation, the server asks for no
		// password or code. An API token and an Assistant run are still refused, and the card keeps waiting.
		const bash = hook(t.path, {
			tool: "Bash",
			input: { command: "npm test" },
		});
		await until(() => t.approvals.message(id).requests.length === 2);
		expect(t.approvals.message(id).requests[1]).toMatchObject({
			class: "critical",
		});
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			await expect(
				refused.terminal.claude.approvals.answer({
					id,
					request: bash.id,
					verdict: "allow",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(bash.reply).toBeNull();
		await expect(
			t.caller.terminal.claude.approvals.answer({
				id,
				request: bash.id,
				verdict: "allow",
			}),
		).resolves.toEqual({ outcome: "delivered" });
		await until(() => bash.reply !== null);
		expect(bash.reply).toMatchObject({ verdict: "allow" });
	});

	describe("the chat's dialog answers are judged like the terminal's own input", () => {
		const policyWith = (level: "hidden" | "view" | "full") => {
			const policy = structuredClone(PRESET);
			policy.levels.hostTerminal.lan = level;
			return policy;
		};

		test.each([["hidden"], ["view"]] as const)(
			"terminal app %s on this network: arm, watch, answer and disarm are refused",
			async (level) => {
				const t = await setup();
				const id = await hostSession(t);
				await t.caller.terminal.claude.approvals.arm({ id });
				const h = hook(t.path);
				await until(() => t.approvals.message(id).requests.length === 1);
				writePolicy(t.db, policyWith(level), "owner", T0);
				const calls = [
					() => t.caller.terminal.claude.approvals.arm({ id }),
					() => t.caller.terminal.claude.approvals.disarm({ id }),
					() =>
						t.caller.terminal.claude.approvals.answer({
							id,
							request: h.id,
							verdict: "allow",
						}),
					async () => {
						const it = await t.caller.terminal.claude.approvals.watch({ id });
						return it[Symbol.asyncIterator]().next();
					},
				];
				for (const call of calls)
					await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
				// nothing reached the hook, and the card still waits
				expect(h.reply).toBeNull();
				expect(t.approvals.message(id).requests[0]?.state).toBe("pending");
			},
		);

		test("terminal app full: the same calls go through with no extra step", async () => {
			const t = await setup();
			const id = await hostSession(t);
			writePolicy(t.db, policyWith("full"), "owner", T0);
			await t.caller.terminal.claude.approvals.arm({ id });
			const h = hook(t.path);
			await until(() => t.approvals.message(id).requests.length === 1);
			await expect(
				t.caller.terminal.claude.approvals.answer({
					id,
					request: h.id,
					verdict: "deny",
				}),
			).resolves.toEqual({ outcome: "delivered" });
		});

		test("the terminal's transport rule applies to every one of them", async () => {
			const t = await setup();
			const id = await hostSession(t);
			t.ctx.forwardedProto = "http";
			for (const call of [
				() => t.caller.terminal.claude.approvals.arm({ id }),
				() =>
					t.caller.terminal.claude.approvals.answer({
						id,
						request: "1766000000-1-0123456789ab",
						verdict: "allow",
					}),
			])
				await expect(call()).rejects.toMatchObject({
					message: TRANSPORT_REFUSED_MESSAGE,
				});
		});
	});

	test("an API token, an Assistant run and a refused transport cannot arm, watch, answer or disarm", async () => {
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
			const request = "1766000000-1-0123456789ab";
			await expect(
				refused.terminal.claude.approvals.arm({ id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				refused.terminal.claude.approvals.disarm({ id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				refused.terminal.claude.approvals.answer({
					id,
					request,
					verdict: "allow",
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await expect(
				(async () => {
					const it = await refused.terminal.claude.approvals.watch({ id });
					return it[Symbol.asyncIterator]().next();
				})(),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		t.ctx.forwardedProto = "http";
		await expect(
			t.caller.terminal.claude.approvals.arm({ id }),
		).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
		expect(t.armCalls).toEqual([]);
	});

	test("watch yields the pending card", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await t.caller.terminal.claude.approvals.arm({ id });
		hook(t.path);
		await until(() => t.approvals.message(id).requests.length === 1);
		const message = await firstMessage(t, id);
		expect(message.type).toBe("approvals");
		expect(message.arm).toMatchObject({ claudeSession: A });
		expect(message.requests).toMatchObject([
			{ state: "pending", class: "ordinary", tool: "Read" },
		]);
	});

	test("a double tap from two devices: the second sees who answered", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await t.caller.terminal.claude.approvals.arm({ id });
		const h = hook(t.path);
		await until(() => t.approvals.message(id).requests.length === 1);
		await expect(
			t.caller.terminal.claude.approvals.answer({
				id,
				request: h.id,
				verdict: "allow",
				deviceId: DEVICE_1,
				deviceLabel: "Phone",
			}),
		).resolves.toEqual({ outcome: "delivered" });
		await expect(
			t.caller2.terminal.claude.approvals.answer({
				id,
				request: h.id,
				verdict: "deny",
				deviceId: DEVICE_2,
				deviceLabel: "Laptop",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Already answered on Phone"),
		});
		await until(() => h.reply !== null);
		expect(h.reply).toMatchObject({ verdict: "allow" });
	});

	test("the device in the audit row comes from the login session, and the label's hidden characters are made visible", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await t.caller.terminal.claude.approvals.arm({ id });
		const h = hook(t.path);
		await until(() => t.approvals.message(id).requests.length === 1);
		await t.caller.terminal.claude.approvals.answer({
			id,
			request: h.id,
			verdict: "allow",
			deviceId: DEVICE_1,
			deviceLabel: "Pho\u202ene",
		});
		const row = t.serviceRows.find((r) => r.action === "claude.approve");
		expect(row?.detail.device).toMatch(/^[0-9a-f]{16}$/);
		expect(row?.detail.device).not.toBe(DEVICE_1);
		expect(JSON.stringify(t.serviceRows)).not.toContain(DEVICE_1);
		expect(t.approvals.message(id).requests[0]?.answer?.deviceLabel).toBe(
			"Pho⟨U+202E⟩ne",
		);
	});

	test("an answer names the request of its own session only", async () => {
		const t = await setup();
		const x = await hostSession(t);
		const y = await hostSession(t);
		await t.caller.terminal.claude.approvals.arm({ id: x });
		const h = hook(t.path);
		await until(() => t.approvals.message(x).requests.length === 1);
		await expect(
			t.caller.terminal.claude.approvals.answer({
				id: y,
				request: h.id,
				verdict: "allow",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(h.reply).toBeNull();
		expect(t.approvals.message(x).requests[0]?.state).toBe("pending");
	});

	test("disarm needs no confirmation", async () => {
		const t = await setup();
		const id = await hostSession(t);
		await t.caller.terminal.claude.approvals.arm({ id });
		await t.caller.terminal.claude.approvals.disarm({ id });
		expect(t.approvals.message(id).arm).toBeNull();
		expect(
			t.auditRows().filter((r) => r.action === "claude.approvals.disarm"),
		).toMatchObject([{ target: id, detail: { machine: "host" } }]);
	});

	test("a service that is not wired answers UNAVAILABLE", async () => {
		const t = await setup();
		const id = await hostSession(t);
		const bare = appRouter.createCaller({
			...t.ctx,
			services: { ...t.ctx.services, claudeApprovals: undefined },
		} as Context);
		await expect(
			bare.terminal.claude.approvals.disarm({ id }),
		).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message: "Answering from neod is not available",
		});
	});
});

// The same calls for a session on a saved server: allowed while the server's "Claude Code" switch is on, and by nothing else.
describe("terminal.claude.approvals of a session on a saved server", () => {
	const SERVER = "srv-0a1b2c3d";

	async function onServer(state: "on" | "away" | "off" | undefined) {
		const t = await setup();
		const id = await hostSession(t);
		t.db.update(terminalSession).set({ target: SERVER }).run();
		if (state)
			Object.assign(t.ctx.services as object, {
				claudeServers: {
					status: () => state,
					// the switch itself, as the chat view's own check asks for it
					chatOn: () => state !== "off",
				},
			});
		return { ...t, id };
	}

	test("switched on: arm, watch, answer and disarm, with the server in the audit rows", async () => {
		const t = await onServer("on");
		await t.caller.terminal.claude.approvals.arm({ id: t.id });
		expect((await firstMessage(t, t.id)).arm).toMatchObject({
			claudeSession: A,
		});
		const sent: string[] = [];
		t.approvals.take(
			SERVER,
			JSON.stringify({
				v: 1,
				id: "1766000000-1-0123456789ab",
				event: "PermissionRequest",
				session: A,
				cwd: "/work/demo",
				tool: "Bash",
				input: { command: "npm test" },
			}),
			{
				reply: (line) => sent.push(line) > 0,
				close: () => {},
				onClose: () => {},
			},
		);
		await t.caller.terminal.claude.approvals.answer({
			id: t.id,
			request: "1766000000-1-0123456789ab",
			verdict: "allow",
		});
		expect(sent).toEqual([
			'{"v":1,"id":"1766000000-1-0123456789ab","verdict":"allow"}\n',
		]);
		await t.caller.terminal.claude.approvals.disarm({ id: t.id });
		expect(
			t
				.auditRows()
				.filter((r) => r.action.startsWith("claude.approvals."))
				.map((r) => (r.detail as { machine?: string }).machine),
		).toEqual([SERVER, SERVER]);
		expect(
			t.serviceRows.find((r) => r.action === "claude.approve")?.detail,
		).toMatchObject({ machine: SERVER });
	});

	test("an API token and an Assistant run get nothing of it, switched on or not", async () => {
		const t = await onServer("on");
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			await expect(
				refused.terminal.claude.approvals.arm({ id: t.id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(t.armCalls).toEqual([]);
	});

	test.each([["off"], [undefined]] as const)(
		"switch %s: every call is refused and nothing is run",
		async (state) => {
			const t = await onServer(state);
			for (const call of [
				() => t.caller.terminal.claude.approvals.arm({ id: t.id }),
				() => t.caller.terminal.claude.approvals.disarm({ id: t.id }),
				() => firstMessage(t, t.id),
				() =>
					t.caller.terminal.claude.approvals.answer({
						id: t.id,
						request: "1766000000-1-0123456789ab",
						verdict: "allow",
					}),
			])
				await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(t.runScript).not.toHaveBeenCalled();
		},
	);
});
