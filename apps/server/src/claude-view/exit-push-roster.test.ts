import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createMockTerminal } from "@neo/host";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { writeBigTranscript } from "./fixtures/generate.js";
import { ClaudeNotifier, type Observation } from "./notifier.js";
import { NotifyLoop } from "./notify-loop.js";
import type { HookLiveState, SpoolEvent } from "./plugin/spool.js";
import { parseRoster, ROSTER_SCRIPT } from "./roster.js";
import { ClaudeViewService, type Timers } from "./service.js";
import type { SnapshotMessage } from "./wire.js";

// The automated end-to-end test: on-demand reads of a 22 MB transcript through the mock driver's real reader (a real
// /bin/sh under a temp HOME), the roster's one ssh for ten tabs, and push for an unattended session from the registry alone,
// by plugin events, and not at all while the chat is open.

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const A = "11111111-1111-4111-8111-111111111111";
const PATH_A = `.claude/projects/-work-demo/${A}.jsonl`;
const MESSAGE_BYTES = 512 * 1024;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

const probeOut = (id: string) =>
	[
		"pane 100",
		`reg ${JSON.stringify({ pid: 102, sessionId: id, cwd: "/work/demo", startedAt: 1, status: "idle", version: "2.1.353" })}`,
		"ps 100 1",
		"ps 102 100",
		"end",
		"",
	].join("\n");

const noTimers: Timers = {
	setTimeout: () => 0,
	clearTimeout: () => {},
};

const line = (value: unknown) => `${JSON.stringify(value)}\n`;
const call = (id: string, name: string, input: unknown) =>
	line({
		type: "assistant",
		uuid: `a-${id}`,
		timestamp: "2026-02-01T00:00:00.000Z",
		message: {
			id: `m-${id}`,
			role: "assistant",
			content: [{ type: "tool_use", id, name, input }],
		},
	});
const result = (id: string, content: unknown, toolUseResult: unknown) =>
	line({
		type: "user",
		uuid: `r-${id}`,
		timestamp: "2026-02-01T00:00:01.000Z",
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: id, content }],
		},
		toolUseResult,
	});

describe("on-demand reads of a 22 MB transcript", () => {
	let home: string;
	let svc: ClaudeViewService;
	const bigOut = "漢字🚀".repeat(90_000);
	const imageBase64 = "QUJD".repeat((700 * 1024) / 4);

	beforeAll(async () => {
		home = await mkdtemp(join(tmpdir(), "neo-claude-exit-push-roster-"));
		await mkdir(join(home, dirname(PATH_A)), { recursive: true });
		await writeBigTranscript(join(home, PATH_A), 22 * 1024 * 1024, {
			sessionId: A,
		});
		await appendFile(
			join(home, PATH_A),
			[
				call("toolu_big", "Bash", { command: "cat big.txt" }),
				result("toolu_big", bigOut, {
					stdout: bigOut,
					stderr: "",
					interrupted: false,
				}),
				call("toolu_img", "Read", { file_path: "/work/demo/shot.png" }),
				result(
					"toolu_img",
					[
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: imageBase64,
							},
						},
					],
					{ type: "image" },
				),
				call("toolu_w", "Write", {
					file_path: "/work/demo/big.txt",
					content: "x".repeat(3_000_000),
				}),
			].join(""),
		);
		const mock = createMockTerminal(undefined, {
			env: { PATH: process.env.PATH, HOME: home },
		});
		svc = new ClaudeViewService({
			driver: () => ({
				runScript: async () => ({
					code: 0,
					stdout: probeOut(A),
					stderr: "",
				}),
				readClaudeTranscript: (options) => {
					if (!mock.readClaudeTranscript) throw new Error("no reader");
					return mock.readClaudeTranscript(options);
				},
			}),
			timers: noTimers,
		});
	});

	afterAll(async () => {
		svc?.stop();
		await rm(home, { recursive: true, force: true });
	});

	/** An item by id: in the snapshot, else in the history pages (the 22 MB file is paged back from the newest end). */
	const find = async (id: string) => {
		const handle = await svc.open("host", "abcdefghij");
		const snapshot = handle.drain()[0] as SnapshotMessage;
		let item = snapshot.items.find((i) => i.id === id);
		let cursor = snapshot.olderCursor;
		for (let pages = 0; !item && cursor !== null && pages < 40; pages++) {
			const page = await svc.history("host", "abcdefghij", A, cursor);
			item = page.items.find((i) => i.id === id);
			cursor = page.cursor;
		}
		handle.close();
		return item;
	};

	const snapshotOf = async () => {
		const handle = await svc.open("host", "abcdefghij");
		const [first] = handle.drain();
		handle.close();
		return first as SnapshotMessage;
	};

	it("Show all of a 900 KB CJK output answers within the message budget in under 1 s", async () => {
		const item = await find("toolu_big");
		if (item?.kind !== "tool-call" || !item.result?.src)
			throw new Error("the call is not in the snapshot");
		expect(item.result.truncated).toBe(true);
		const started = performance.now();
		const answer = await svc.full(
			"host",
			"abcdefghij",
			A,
			item.result.src,
			"toolu_big",
			"stdout",
		);
		const ms = performance.now() - started;
		console.info(
			`exit-push-roster: full() of a 900 KB output in ${ms.toFixed(0)} ms`,
		);
		expect(ms).toBeLessThan(1_000);
		expect(answer).toMatchObject({ kind: "text", cut: true });
		expect(size(answer)).toBeLessThanOrEqual(MESSAGE_BYTES);
		expect(bigOut.startsWith((answer as { text: string }).text)).toBe(true);
	});

	it("a 3 MB Write line shows as an oversize call, and its image neighbour opens in parts that join to the original", async () => {
		const handle = await svc.open("host", "abcdefghij");
		const snapshot = handle.drain()[0] as SnapshotMessage;
		const write = snapshot.items.find((i) => i.id === "toolu_w");
		expect(write).toMatchObject({
			kind: "tool-call",
			name: "Write",
			oversize: { bytes: expect.any(Number) },
		});
		const img = snapshot.items.find((i) => i.id === "toolu_img");
		if (img?.kind !== "tool-call" || !img.result?.src)
			throw new Error("the image call is not in the snapshot");
		const first = await svc.image(
			"host",
			"abcdefghij",
			A,
			img.result.src,
			"toolu_img",
			0,
			0,
		);
		expect(first.mediaType).toBe("image/png");
		expect(first.parts).toBeGreaterThan(1);
		let joined = first.data;
		for (let part = 1; part < first.parts; part++) {
			const next = await svc.image(
				"host",
				"abcdefghij",
				A,
				img.result.src,
				"toolu_img",
				0,
				part,
			);
			expect(size(next)).toBeLessThanOrEqual(MESSAGE_BYTES);
			joined += next.data;
		}
		expect(joined).toBe(imageBase64);
		handle.close();
		expect((await snapshotOf()).sessionId).toBe(A);
	});
});

describe("the roster", () => {
	it("the probes of ten tabs cost one ssh per machine per 10 s", async () => {
		const ids = Array.from(
			{ length: 10 },
			(_, i) => `${String.fromCharCode(97 + i).repeat(10)}`,
		);
		const sessions = ids.map(
			(_, i) => `${(i + 1).toString(16).repeat(8)}-1111-4111-8111-111111111111`,
		);
		const text = [
			...ids.map((id, i) => `tpane neo-${id} ${100 + i * 10} %${i + 1} 4242`),
			...sessions.map(
				(s, i) =>
					`reg ${JSON.stringify({ pid: 102 + i * 10, sessionId: s, cwd: "/work/demo", startedAt: 1, status: "idle", version: "2.1.353" })}`,
			),
			...ids.flatMap((_, i) => [
				`ps ${100 + i * 10} 1`,
				`ps ${102 + i * 10} ${100 + i * 10}`,
			]),
			"end",
			"",
		].join("\n");
		const runs: string[] = [];
		const svc = new ClaudeViewService({
			driver: () => ({
				runScript: async (options) => {
					runs.push(options.script);
					return { code: 0, stdout: text, stderr: "" };
				},
				readClaudeTranscript: async () => null,
			}),
			timers: noTimers,
		});
		const answers = await Promise.all(ids.map((id) => svc.probe("host", id)));
		expect(answers.every((a) => a.present && a.state === "idle")).toBe(true);
		expect(runs.filter((s) => s === ROSTER_SCRIPT)).toHaveLength(1);
		svc.stop();
	});
});

// ---- push ---------------------------------------------------------------------------------------------------------------

const T1 = "aaaaaaaaaa";
const T2 = "bbbbbbbbbb";
const B = "22222222-2222-4222-8222-222222222222";

function pushSetup(over: { watched?: boolean } = {}) {
	let now = 1_000_000;
	let id = 0;
	const pending = new Map<number, { at: number; run: () => void }>();
	const time = {
		now: () => now,
		timers: {
			setTimeout: (run: () => void, ms: number) => {
				const handle = ++id;
				pending.set(handle, { at: now + ms, run });
				return handle;
			},
			clearTimeout: (handle: unknown) => {
				pending.delete(handle as number);
			},
		},
		run(ms: number) {
			const end = now + ms;
			for (;;) {
				const due = [...pending.entries()]
					.filter(([, t]) => t.at <= end)
					.sort((a, b) => a[1].at - b[1].at)[0];
				if (!due) break;
				pending.delete(due[0]);
				now = Math.max(now, due[1].at);
				due[1].run();
			}
			now = end;
		},
	};
	const sent: Array<{ message: Record<string, unknown>; opts: unknown }> = [];
	let status = "busy";
	let regAt = 1;
	let secondShown = false;
	let tail: Buffer | null = null;
	const looks: string[] = [];
	const hooks = new Map<string, HookLiveState>();
	let listener: ((event: SpoolEvent) => void) | undefined;
	const rosterText = () =>
		[
			`tpane neo-${T1} 100 %1 4242`,
			`reg ${JSON.stringify({ pid: 102, sessionId: A, cwd: "/work/demo", startedAt: 1, status, updatedAt: regAt, version: "2.1.353", ...(status === "waiting" ? { waitingFor: "permission prompt" } : {}) })}`,
			"ps 100 1",
			"ps 102 100",
			...(secondShown
				? [
						`tpane neo-${T2} 200 %2 4242`,
						`reg ${JSON.stringify({ pid: 202, sessionId: B, cwd: "/work/demo", startedAt: 1_030, status: "waiting", updatedAt: 1_031, version: "2.1.353", waitingFor: "permission prompt" })}`,
						"ps 200 1",
						"ps 202 200",
					]
				: []),
			"end",
			"",
		].join("\n");
	let confirm: ((o: Observation) => Promise<boolean>) | undefined;
	const notifier = new ClaudeNotifier({
		notify: {
			send: ((message: Record<string, unknown>, opts: unknown) => {
				sent.push({ message, opts });
				return Promise.resolve({});
			}) as never,
			eventOn: () => true,
			deviceCount: () => 1,
		},
		watched: () => over.watched ?? false,
		confirmWaiting: (o) => confirm?.(o) ?? Promise.resolve(true),
		clock: time.now,
		timers: time.timers,
	});
	const loop = new NotifyLoop({
		notifier,
		roster: {
			get: async (target) => {
				looks.push(target);
				return parseRoster(rosterText());
			},
		},
		events: {
			acquire: () => () => {},
			subscribe: (_target, cb) => {
				listener = cb;
				return () => {
					listener = undefined;
				};
			},
			hookState: (_target, session) => hooks.get(session),
			transport: () => "spool",
			pluginTrusted: () => true,
			seen: () => new Set<string>(),
		},
		sessions: () => [
			{ id: T1, name: "The refactor", target: "host", state: "running" },
			...(secondShown
				? [{ id: T2, name: "The second", target: "host", state: "running" }]
				: []),
		],
		isMachine: async () => true,
		enabled: () => true,
		read: async () =>
			tail ? { ino: "1", size: 10, start: 5, bytes: tail } : null,
		clock: time.now,
		timers: {
			setTimeout: (fn) => fn as never,
			clearTimeout: () => {},
		},
	});
	confirm = (o) => loop.confirmWaiting(o);
	/** One look at the machine, 31 s after the one before (the loop looks once per 30 s). */
	const look = async (next: string) => {
		status = next;
		time.run(31_000);
		await loop.tick();
	};
	return {
		loop,
		sent,
		looks,
		hooks,
		time,
		look,
		setTail: (bytes: Buffer | null) => {
			tail = bytes;
		},
		fire: (event: SpoolEvent) => listener?.(event),
		/** A second terminal, begun just now: its Claude session is waiting at a prompt and is in the registry from now on. */
		beginSecond: () => {
			secondShown = true;
		},
		/** The registry file of Claude Code, which a hook event is followed by. */
		setStatus: (next: string, at = regAt) => {
			regAt = at;
			status = next;
		},
		stop: () => notifier.stop(),
	};
}

describe("push for Claude Code sessions", () => {
	it("an unattended session gives waiting, finished and failed pushes from the registry alone", async () => {
		const t = pushSetup();
		await t.loop.tick();
		await t.look("busy");
		await t.look("waiting");
		// the prompt stands for 20 s
		t.time.run(25_000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(t.sent.map((s) => s.message.key)).toEqual([`claude.waiting:${T1}`]);
		await t.look("busy");
		// two more minutes of work, then it is idle: a finished turn
		t.time.run(120_000);
		await t.look("idle");
		expect(t.sent.map((s) => s.message.key)).toEqual([
			`claude.waiting:${T1}`,
			`claude.finished:${T1}`,
		]);
		await t.look("busy");
		t.setTail(
			Buffer.from(
				[
					"cut off first line",
					JSON.stringify({
						type: "assistant",
						isApiErrorMessage: true,
						error: "rate_limit",
						message: { content: [{ type: "text", text: "secret words" }] },
					}),
				].join("\n"),
			),
		);
		await t.look("idle");
		expect(t.sent.map((s) => s.message.key)).toEqual([
			`claude.waiting:${T1}`,
			`claude.finished:${T1}`,
			`claude.failed:${T1}`,
		]);
		for (const s of t.sent) {
			expect(s.opts).toEqual({ only: "push" });
			expect(s.message.href).toBe(`/terminal/${T1}?view=chat`);
			expect(JSON.stringify(s.message)).not.toContain("secret words");
		}
		t.stop();
	});

	it("with plugin events the same session pushes without waiting for a poll: the event asks for one fresh look", async () => {
		const t = pushSetup();
		await t.loop.tick();
		await t.look("busy");
		const looksBefore = t.looks.length;
		t.hooks.set(A, {
			session: A,
			status: "idle",
			failed: "rate_limit",
			pausedForBackground: false,
			agents: [],
			lastEvent: "StopFailure",
			updatedAt: 1,
		});
		t.setStatus("idle");
		t.fire({
			event: "StopFailure",
			at: 1,
			session: A,
			pane: "%1",
			tmux: "/tmp/tmux-1000/neo,4242,0",
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(t.sent.map((s) => s.message.key)).toEqual([`claude.failed:${T1}`]);
		expect(t.looks).toHaveLength(looksBefore + 1);
		t.stop();
	});

	it("a session that has just begun and whose first event is a permission prompt gives a 'waits for you' push", async () => {
		const t = pushSetup();
		await t.loop.tick();
		expect(t.sent).toEqual([]);
		// a second terminal begins; its Claude is in the registry, and its first event is a permission prompt
		t.beginSecond();
		t.hooks.set(B, {
			session: B,
			status: "waiting",
			waitingFor: "permission prompt",
			pausedForBackground: false,
			agents: [],
			lastEvent: "PermissionRequest",
			updatedAt: 1_031,
		});
		t.fire({
			event: "PermissionRequest",
			at: 1_031,
			session: B,
			pane: "%2",
			tmux: "/tmp/tmux-1000/neo,4242,0",
		});
		await new Promise((resolve) => setImmediate(resolve));
		t.time.run(25_000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(t.sent.map((s) => s.message.key)).toEqual([`claude.waiting:${T2}`]);
		t.stop();
	});

	it("a prompt answered at the terminal while a long command runs gives no 'waits for you' push", async () => {
		const t = pushSetup();
		await t.loop.tick();
		await t.look("busy");
		// 1031 s on the machine's clock: the prompt comes up and the plugin says so
		t.setStatus("waiting", 1_031);
		t.hooks.set(A, {
			session: A,
			status: "waiting",
			waitingFor: "permission prompt",
			pausedForBackground: false,
			agents: [],
			lastEvent: "PermissionRequest",
			updatedAt: 1_031,
		});
		t.fire({
			event: "PermissionRequest",
			at: 1_031,
			session: A,
			pane: "%1",
			tmux: "/tmp/tmux-1000/neo,4242,0",
		});
		await new Promise((resolve) => setImmediate(resolve));
		// answered at the terminal after 3 s: Claude Code's registry says busy at once, the plugin hears nothing until the command ends
		t.time.run(3_000);
		t.setStatus("busy", 1_034);
		t.time.run(25_000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(t.sent).toEqual([]);
		t.stop();
	});

	it("a prompt answered within 2 s, or allowed at once by another hook, and then a command of over 20 s: no push, so no cooldown is spent", async () => {
		for (const answeredAt of [1_032, null]) {
			const t = pushSetup();
			await t.loop.tick();
			await t.look("busy");
			t.setStatus(answeredAt === null ? "busy" : "waiting", 1_031);
			t.hooks.set(A, {
				session: A,
				status: "waiting",
				waitingFor: "permission prompt",
				pausedForBackground: false,
				agents: [],
				lastEvent: "PermissionRequest",
				updatedAt: 1_031,
			});
			t.fire({
				event: "PermissionRequest",
				at: 1_031,
				session: A,
				pane: "%1",
				tmux: "/tmp/tmux-1000/neo,4242,0",
			});
			await new Promise((resolve) => setImmediate(resolve));
			t.time.run(1_500);
			// the registry's own update comes at most 2 s after the hook's waiting: the hook state of that moment must not outrank it
			if (answeredAt !== null) t.setStatus("busy", answeredAt);
			t.time.run(25_000);
			await new Promise((resolve) => setImmediate(resolve));
			expect(t.sent, String(answeredAt)).toEqual([]);
			t.stop();
		}
	});

	it("a prompt that still stands after the grace time is pushed once the fresh look agrees", async () => {
		const t = pushSetup();
		await t.loop.tick();
		await t.look("busy");
		await t.look("waiting");
		t.time.run(25_000);
		await new Promise((resolve) => setImmediate(resolve));
		expect(t.sent.map((s) => s.message.key)).toEqual([`claude.waiting:${T1}`]);
		t.stop();
	});

	it("nothing is pushed while the chat is open", async () => {
		const t = pushSetup({ watched: true });
		await t.loop.tick();
		await t.look("busy");
		await t.look("waiting");
		t.time.run(25_000);
		await t.look("busy");
		t.time.run(120_000);
		await t.look("idle");
		expect(t.sent).toEqual([]);
		t.stop();
	});
});
