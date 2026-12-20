import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { TerminalDriver } from "@neo/host";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit as auditTable } from "../db/schema.js";
import { createClaudeBridge } from "./bridge/services.js";
import { issueBridgeToken, writeOwnerCommands } from "./bridge/tokens.js";
import {
	type Api,
	bridgeState,
	register,
	resetBridge,
} from "./mod/hooks/register.js";
import { ClaudeViewService, type Timers } from "./service.js";
import type { SendView, ViewMessage } from "./wire.js";

// The automated end-to-end test of the mod bridge: the real mod module (mod/hooks/register.ts) on a hand-made `$` whose http.fetch is a REAL request
// over a unix socket to a REAL BridgeServer, with the real inbox, sender, arm registry and chat service. What the mod does to a
// real Claude Code is in tests/integration-real/claude-mod-send.real-claude.test.ts (opt-in).

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const T = "abcdefghij";
const NEO_T0 = 1_800_000_000_000;
const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures");

const probeOut = (id: string) =>
	[
		"pane 100",
		`reg ${JSON.stringify({ pid: 102, sessionId: id, cwd: "/work/demo", startedAt: 1, status: "idle", version: "2.1.349" })}`,
		"ps 100 1",
		"ps 102 100",
		"end",
		"",
	].join("\n");

const settle = async () => {
	for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r));
};

/** Timers the test fires by hand (the chat service's loops). */
function manualTimers() {
	let now = 0;
	let next = 1;
	const pending = new Map<number, { at: number; fn: () => void }>();
	const timers: Timers = {
		setTimeout(fn, ms) {
			const id = next++;
			pending.set(id, { at: now + ms, fn });
			return id;
		},
		clearTimeout(handle) {
			pending.delete(handle as number);
		},
	};
	return {
		timers,
		async run(ms: number) {
			const target = now + ms;
			for (;;) {
				const due = [...pending.entries()]
					.filter(([, t]) => t.at <= target)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				pending.delete(due[0]);
				now = due[1].at;
				due[1].fn();
				await settle();
			}
			now = target;
			await settle();
		},
	};
}

interface Engine {
	/** `idle | busy | waiting` as the engine reports it. */
	status: string;
	waitingFor?: string;
	draft: string;
	sessionId: string;
	mainTurn?: string;
	submitted: string[];
	ranCommands: { command: string; args: string }[];
	aborted: string[];
	submitBlocks?: boolean;
}

// What Claude Code 2.1.353 does (seen in real runs): `/usage` and a bare `/model` open a panel and `command.run` does not return until
// the owner closes it; `/context` runs and returns no text. Nothing here invents an output for them.

async function makeRig() {
	resetBridge();
	const socketDir = mkdtempSync(join(tmpdir(), "cv-exit-"));
	const db = openDb(":memory:");
	runMigrations(db);
	const neo = { now: NEO_T0 };
	const bridge = createClaudeBridge({
		db,
		now: () => neo.now,
		run: async () => ({ code: 0, stdout: "neo-cv:ok\n", stderr: "" }),
		dir: socketDir,
	});
	const token = issueBridgeToken(db, "host", neo.now);
	writeOwnerCommands(db, [], neo.now);
	const socket = await bridge.server.listen("host");

	// the machine's side: what Claude Code would be doing
	const engine: Engine = {
		status: "idle",
		draft: "",
		sessionId: A,
		submitted: [],
		ranCommands: [],
		aborted: [],
	};
	const driverSession = { id: A };
	const driver = {
		runScript: vi.fn(async () => ({
			code: 0,
			stdout: probeOut(driverSession.id),
			stderr: "",
		})),
		readClaudeTranscript: vi.fn(
			async (o: { fromEnd?: boolean; from: number; maxBytes: number }) => {
				const file = readFileSync(join(dir, "session-basic.jsonl"));
				const start = o.fromEnd
					? Math.max(0, file.length - o.maxBytes)
					: o.from;
				return {
					ino: "1",
					size: file.length,
					start,
					bytes: Buffer.from(file.subarray(start, start + o.maxBytes)),
				};
			},
		),
	} as unknown as Pick<TerminalDriver, "runScript" | "readClaudeTranscript">;

	const timers: {
		ms: number;
		fn: () => void;
		cancelled: boolean;
		cancel: () => void;
	}[] = [];
	const inflight = new Set<Promise<unknown>>();
	const modClock = { now: 1_000_000 };
	const $: Api = {
		env: {
			get: async (name: string) =>
				name === "NEO_BRIDGE_CONFIG" ? "/cfg/bridge.json" : "/home/x",
		},
		fs: {
			read: async () => JSON.stringify({ v: 1, socket, token, commands: [] }),
		},
		http: {
			// a real request over the unix socket to the real server
			fetch: (url, init) => {
				const done = new Promise<{ status: number; ok: boolean; text: string }>(
					(resolve, reject) => {
						const body = String(init.body ?? "");
						const req = request(
							{
								socketPath: String(init.socketPath),
								path: new URL(url).pathname,
								method: String(init.method),
								headers: {
									...(init.headers as Record<string, string>),
									"content-length": Buffer.byteLength(body),
								},
							},
							(res) => {
								let text = "";
								res.on("data", (c) => {
									text += c;
								});
								res.on("end", () =>
									resolve({
										status: res.statusCode ?? 0,
										ok: (res.statusCode ?? 0) < 300,
										text,
									}),
								);
							},
						);
						req.on("error", reject);
						req.end(body);
					},
				);
				inflight.add(done);
				done.then(
					() => inflight.delete(done),
					() => inflight.delete(done),
				);
				return done;
			},
		},
		clock: {
			now: async () => modClock.now,
			after: (ms, fn) => {
				const t = {
					ms,
					fn,
					cancelled: false,
					cancel: () => {
						t.cancelled = true;
					},
				};
				timers.push(t);
				return t;
			},
		},
		session: {
			info: async () => ({
				state: {
					status: engine.status,
					...(engine.waitingFor ? { waitingFor: engine.waitingFor } : {}),
				},
			}),
			id: async () => engine.sessionId,
		},
		turn: {
			abort: async ({ turnId }) => {
				engine.aborted.push(turnId);
				engine.status = "idle";
			},
		},
		prompt: {
			read: async () => ({ text: engine.draft }),
			submit: async ({ text }) => {
				engine.submitted.push(text);
			},
		},
		command: {
			list: async () =>
				["usage", "cost", "context", "model", "compact", "clear"].map(
					(name) => ({
						name,
						description: `the ${name} command`,
						source: "builtin",
					}),
				),
			register: async () => undefined,
			run: async ({ command, args }) => {
				engine.ranCommands.push({ command, args });
				if (command === "clear") {
					// /clear starts a new session: the pane runs B from now on
					engine.sessionId = B;
					driverSession.id = B;
					return { text: "" };
				}
				if (
					command === "usage" ||
					command === "cost" ||
					(command === "model" && !args)
				)
					return new Promise<{ text?: string }>(() => undefined);
				if (command === "context") return {};
				return { text: `ran ${command}` };
			},
		},
	};
	const handlers = new Map<
		string,
		{ matcher?: Record<string, unknown>; fn: (...a: never[]) => unknown }[]
	>();
	const on = ((event: string, a: unknown, b?: unknown) => {
		const list = handlers.get(event) ?? [];
		list.push(
			typeof a === "function"
				? { fn: a as never }
				: { matcher: a as Record<string, unknown>, fn: b as never },
		);
		handlers.set(event, list);
		return { catch: () => undefined };
	}) as never;
	register(on);
	const pass = async (e: unknown) => e;
	const fire = async (event: string, e: unknown = {}) => {
		const fn = handlers.get(event)?.[0]?.fn as unknown as (
			$: Api,
			e: unknown,
			n: typeof pass,
		) => Promise<unknown>;
		return fn($, e, pass);
	};
	const pending = () => timers.filter((t) => !t.cancelled);
	/** One poll of the mod: its timer fires and the whole round trip (the request, the handling) finishes. */
	const poll = async () => {
		const t = pending()[0];
		if (!t) throw new Error("the mod has no poll scheduled");
		t.cancelled = true;
		modClock.now += t.ms;
		neo.now += t.ms;
		t.fn();
		for (let i = 0; i < 40; i++) {
			await settle();
			if (inflight.size === 0) {
				await settle();
				if (inflight.size === 0) break;
			}
		}
	};
	const polls = async (n: number) => {
		for (let i = 0; i < n; i++) await poll();
	};
	const start = async () => {
		await fire("session.start");
		await settle();
	};

	// the chat's side
	const t = manualTimers();
	const service = new ClaudeViewService({
		driver: () => driver,
		timers: t.timers,
		bridge: bridge.inbox,
	});
	const handle = await service.open("host", T);
	const seen: ViewMessage[] = [];
	const collect = () => {
		seen.push(...handle.drain());
	};
	handle.onChange(collect);
	collect();
	bridge.arms.arm("owner-login", T);

	const send = async (
		input:
			| { kind: "prompt"; text: string }
			| { kind: "command"; command: string; args?: string }
			| { kind: "stop" },
	): Promise<SendView> => {
		const claudeSession = await service.claudeSessionOf("host", T);
		return bridge.sender.send(
			"owner-login",
			{ target: "host", terminalId: T, claudeSession },
			{ ...input, clientId: crypto.randomUUID() },
			{ actor: "owner", ip: "10.0.0.5", terminalId: T, machine: "host" },
		).view;
	};
	/** The newest state of a send, as the chat view shows it. */
	const stateOf = (id: string): SendView | undefined => {
		collect();
		for (const m of [...seen].reverse())
			if (m.type === "sends") {
				const row = m.sends.find((s) => s.id === id);
				if (row) return row;
			}
		return undefined;
	};

	return {
		db,
		bridge,
		neo,
		engine,
		driverSession,
		service,
		handle,
		seen,
		collect,
		send,
		stateOf,
		poll,
		polls,
		start,
		fire,
		runService: (ms: number) => t.run(ms),
		submitted: engine.submitted,
		close: async () => {
			resetBridge();
			handle.close();
			service.stop();
			await bridge.server.stop();
			db.$client.close();
			rmSync(socketDir, { recursive: true, force: true });
		},
	};
}

type Rig = Awaited<ReturnType<typeof makeRig>>;
let rig: Rig;
beforeEach(async () => {
	rig = await makeRig();
});
afterEach(async () => {
	await rig.close();
});

describe("the mod, the bridge and the chat view together", () => {
	it("a prompt while idle is submitted once and shows as sent", async () => {
		await rig.start();
		await rig.poll(); // the mod's first poll: neo knows the session has a mod
		const sent = await rig.send({ kind: "prompt", text: "hello there" });
		expect(rig.stateOf(sent.id)?.state).toBe("queued");
		await rig.poll(); // offered, handled, submitted
		await rig.poll(); // the ack
		expect(rig.engine.submitted).toEqual(["hello there"]);
		expect(rig.stateOf(sent.id)?.state).toBe("submitted");
		await rig.polls(3);
		expect(rig.engine.submitted).toEqual(["hello there"]);
	});

	it("a prompt while busy waits, then goes in when Claude is idle", async () => {
		await rig.start();
		await rig.poll();
		rig.engine.status = "busy";
		const sent = await rig.send({ kind: "prompt", text: "when you can" });
		await rig.polls(3);
		expect(rig.engine.submitted).toEqual([]);
		expect(rig.stateOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "busy",
		});
		rig.engine.status = "idle";
		await rig.polls(3);
		expect(rig.engine.submitted).toEqual(["when you can"]);
		expect(rig.stateOf(sent.id)?.state).toBe("submitted");
	});

	it("a draft holds the message until the box is empty", async () => {
		await rig.start();
		await rig.poll();
		rig.engine.draft = "half a sentence";
		const sent = await rig.send({ kind: "prompt", text: "hello" });
		await rig.polls(3);
		expect(rig.stateOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "draft",
		});
		expect(rig.engine.submitted).toEqual([]);
		rig.engine.draft = "";
		await rig.polls(3);
		expect(rig.engine.submitted).toEqual(["hello"]);
		expect(rig.stateOf(sent.id)?.state).toBe("submitted");
	});

	it("an open dialog holds the message", async () => {
		await rig.start();
		await rig.poll();
		rig.engine.status = "waiting";
		rig.engine.waitingFor = "permission prompt";
		const sent = await rig.send({ kind: "prompt", text: "hello" });
		await rig.polls(3);
		expect(rig.stateOf(sent.id)).toMatchObject({
			state: "held",
			heldFor: "waiting",
		});
		expect(rig.engine.submitted).toEqual([]);
		rig.engine.status = "idle";
		rig.engine.waitingFor = undefined;
		await rig.polls(3);
		expect(rig.engine.submitted).toEqual(["hello"]);
	});

	it("/context runs and shows no output, /usage and a bare /model are never sent (they open a panel in the terminal)", async () => {
		await rig.start();
		await rig.poll();
		for (const command of ["usage", "cost", "model"])
			await expect(
				rig.send({ kind: "command", command }),
			).rejects.toMatchObject({ reason: "command-panel" });
		const context = await rig.send({ kind: "command", command: "context" });
		await rig.polls(2);
		expect(rig.engine.ranCommands).toEqual([{ command: "context", args: "" }]);
		expect(rig.stateOf(context.id)).toMatchObject({ state: "ran" });
		expect(rig.stateOf(context.id)?.output ?? "").toBe("");
	});

	it("Stop aborts the running turn", async () => {
		await rig.start();
		await rig.fire("turn.start", { turnId: "turn-main", text: "work" });
		rig.engine.status = "busy";
		await rig.poll();
		const stop = await rig.send({ kind: "stop" });
		await rig.polls(2);
		expect(rig.engine.aborted).toEqual(["turn-main"]);
		expect(rig.stateOf(stop.id)?.state).toBe("stopped");
	});

	it("/clear runs, the chat follows the new session, a later prompt goes to the new session", async () => {
		await rig.start();
		await rig.poll();
		const clear = await rig.send({ kind: "command", command: "clear" });
		await rig.polls(2);
		expect(rig.stateOf(clear.id)?.state).toBe("ran");
		// the chat's probe sees B; what waited for A is superseded
		await rig.runService(2_100);
		expect(rig.handle.sessionId).toBe(B);
		expect(
			rig.seen.some((m) => m.type === "snapshot" && m.sessionId === B),
		).toBe(true);
		// the mod's next poll comes from session B (the engine's id changed)
		await rig.poll();
		const next = await rig.send({ kind: "prompt", text: "after the clear" });
		await rig.polls(3);
		expect(rig.engine.submitted).toEqual(["after the clear"]);
		expect(rig.stateOf(next.id)?.state).toBe("submitted");
		expect(
			rig.bridge.inbox
				.sends({ target: "host", claudeSession: B })
				.map((s) => s.state),
		).toEqual(["submitted"]);
	});

	it("a reload while a prompt is offered never doubles it", async () => {
		await rig.start();
		await rig.poll();
		const sent = await rig.send({ kind: "prompt", text: "once only" });
		await rig.poll(); // offered and submitted; the ack is on its way with the next poll
		expect(rig.engine.submitted).toEqual(["once only"]);
		// /reload-plugins: the mod's state is gone before the ack went out
		resetBridge();
		await rig.start();
		await rig.polls(4);
		expect(rig.engine.submitted).toEqual(["once only"]);
		expect(rig.stateOf(sent.id)?.state).not.toBe("queued");
		// no ack ever came: after 180 s it is unconfirmed, and nothing sends it again
		rig.neo.now += 181_000;
		rig.bridge.inbox.sweep();
		expect(rig.stateOf(sent.id)?.state).toBe("unconfirmed");
		await rig.polls(4);
		expect(rig.engine.submitted).toEqual(["once only"]);
	});

	it("neo down and back: the mod backs off and the waiting message is delivered after", async () => {
		await rig.start();
		await rig.poll();
		await rig.bridge.server.unlisten("host");
		const sent = await rig.send({ kind: "prompt", text: "while neo was away" });
		await rig.polls(2); // both fail, the mod backs off
		expect(rig.engine.submitted).toEqual([]);
		expect(bridgeState.failures).toBeGreaterThanOrEqual(2);
		await rig.bridge.server.listen("host");
		await rig.polls(4);
		expect(rig.engine.submitted).toEqual(["while neo was away"]);
		expect(rig.stateOf(sent.id)?.state).toBe("submitted");
	});

	it("the whole run leaves audit rows with ids and enums only", async () => {
		await rig.start();
		await rig.poll();
		const secret = "SECRET-PROMPT-TEXT";
		const prompt = await rig.send({ kind: "prompt", text: secret });
		const command = await rig.send({
			kind: "command",
			command: "model",
			args: "SECRET-ARGS",
		});
		await rig.polls(4);
		expect(rig.stateOf(prompt.id)?.state).toBe("submitted");
		expect(rig.stateOf(command.id)?.state).toBe("ran");
		const rows = rig.db.select().from(auditTable).all();
		const settled = rows.filter((r) => r.action === "claude.send.settled");
		expect(
			settled.map((r) => (r.detail as { outcome: string }).outcome).sort(),
		).toEqual(["ran", "submitted"]);
		const text = JSON.stringify(rows);
		expect(text).not.toMatch(/SECRET|Model: sonnet|Usage/);
		for (const row of settled)
			expect(Object.keys(row.detail as object).sort()).toEqual(
				expect.arrayContaining([
					"machine",
					"claudeSession",
					"kind",
					"sendId",
					"outcome",
				]),
			);
	});
});
