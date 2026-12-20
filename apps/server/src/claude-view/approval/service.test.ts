import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, type Socket } from "node:net";
import type { RunScriptOptions } from "@neo/host";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpoolEvent } from "../plugin/spool.js";
import { PROBE_SCRIPT } from "../probe.js";
import { MESSAGE_BYTES } from "../wire.js";
import { ARM_SCRIPT } from "./arm-script.js";
import { FakeTime } from "./fake-time.js";
import {
	type AnswerInput,
	ApprovalService,
	type SendWindowPort,
} from "./service.js";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const T1 = "abcdefghij";
const KEY = Buffer.from("k".repeat(32));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, ms = 3000) {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await sleep(5);
	}
}

const probeOut = (id: string | null) =>
	id === null
		? "pane 100\nps 100 1\nend\n"
		: [
				"pane 100",
				`reg ${JSON.stringify({ pid: 102, sessionId: id, cwd: "/work/demo", startedAt: 1, status: "busy", version: "2.1.349" })}`,
				"ps 100 1",
				"ps 102 100",
				"end",
				"",
			].join("\n");

let dir: string;
let counter = 0;
const sockets: Socket[] = [];
const stopFns: (() => Promise<void>)[] = [];
beforeEach(() => {
	dir = mkdtempSync("/tmp/cv-as-");
	counter = 0;
});
afterEach(async () => {
	for (const s of sockets.splice(0)) s.destroy();
	for (const stop of stopFns.splice(0)) await stop();
	rmSync(dir, { recursive: true, force: true });
});

/** The hook of one dialog: one line out, the reply lines and the end of the connection in. */
function hook(path: string) {
	const socket = connect(path);
	sockets.push(socket);
	let buffer = "";
	let ended = false;
	socket.on("error", () => {});
	socket.on("data", (d) => {
		buffer += d.toString();
	});
	socket.on("close", () => {
		ended = true;
	});
	return {
		send(request: Record<string, unknown>) {
			socket.write(`${JSON.stringify(request)}\n`);
		},
		get reply(): Record<string, unknown> | null {
			return buffer.includes("\n")
				? (JSON.parse(buffer.split("\n")[0] as string) as Record<
						string,
						unknown
					>)
				: null;
		},
		get raw() {
			return buffer;
		},
		get ended() {
			return ended;
		},
	};
}

function request(over: Record<string, unknown> = {}) {
	counter += 1;
	return {
		v: 1,
		id: `1766000000-${counter}-0123456789ab`,
		event: "PermissionRequest",
		session: A,
		cwd: "/work/demo",
		tool: "Bash",
		toolUse: `toolu_${counter}`,
		input: { command: "npm test", description: "Run the tests" },
		suggestions: [
			{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "npm test" }],
				behavior: "allow",
				destination: "localSettings",
			},
			{ type: "setMode", mode: "acceptEdits", destination: "localSettings" },
			{
				type: "setMode",
				mode: "bypassPermissions",
				destination: "userSettings",
			},
		],
		mode: "default",
		wait: 900,
		...over,
	};
}
const question = (over: Record<string, unknown> = {}) =>
	request({
		tool: "AskUserQuestion",
		input: {
			questions: [
				{
					question: "Which database?",
					header: "DB",
					multiSelect: false,
					options: [
						{ label: "SQLite", description: "file" },
						{ label: "Postgres", description: "server" },
					],
				},
				{
					question: "Which?",
					header: "Pick",
					multiSelect: true,
					options: [
						{ label: "a", description: "" },
						{ label: "b", description: "" },
					],
				},
			],
		},
		suggestions: [],
		...over,
	});
const readRequest = (over: Record<string, unknown> = {}) =>
	request({
		tool: "Read",
		input: { file_path: "/work/demo/a.ts" },
		suggestions: [],
		...over,
	});

async function setup(
	options: {
		arm?: boolean;
		key?: Buffer | undefined;
		scope?: "all" | "read-only";
		notify?: boolean;
		name?: string;
	} = {},
) {
	const time = new FakeTime();
	const window = new Map<string, number>();
	const wkey = (o: string, t: string) => `${o}\n${t}`;
	const sendWindow: SendWindowPort = {
		isOpen: (o, t) => (window.get(wkey(o, t)) ?? 0) > time.now,
		open: (o, t) => {
			window.set(wkey(o, t), time.now + 600_000);
		},
		until: (o, t) => {
			const until = window.get(wkey(o, t));
			return until !== undefined && until > time.now ? until : null;
		},
	};
	const armCalls: string[][] = [];
	const pane: { id: string | null } = { id: A };
	const run = vi.fn(async (o: RunScriptOptions) => {
		if (o.script === PROBE_SCRIPT)
			return { code: 0, stdout: probeOut(pane.id), stderr: "" };
		if (o.script === ARM_SCRIPT) {
			armCalls.push(o.args ?? []);
			return { code: 0, stdout: "", stderr: "" };
		}
		throw new Error("unexpected script");
	});
	const acquired: string[] = [];
	const released: string[] = [];
	const hookListeners = new Map<string, Set<(e: SpoolEvent) => void>>();
	const audit: {
		action: string;
		target: string;
		detail: Record<string, unknown>;
		actor?: string;
	}[] = [];
	const sent: {
		event: Record<string, unknown>;
		opts: Record<string, unknown> | undefined;
	}[] = [];
	const notify = {
		send: vi.fn(
			async (
				event: Record<string, unknown>,
				opts?: Record<string, unknown>,
			) => {
				sent.push({ event, opts });
				return { idle: false, delivered: 1, failed: 0, held: 0 };
			},
		),
	};
	const service = new ApprovalService({
		...(options.notify ? { notify: notify as never } : {}),
		run,
		driverTarget: (t) => (t === "host" ? undefined : t),
		link: {
			acquire: (t) => {
				acquired.push(t);
				return () => {
					released.push(t);
				};
			},
			transport: () => "socket",
		},
		hookEvents: (target, cb) => {
			const set = hookListeners.get(target) ?? new Set();
			set.add(cb);
			hookListeners.set(target, set);
			return () => {
				set.delete(cb);
			};
		},
		socketDir: dir,
		sendWindow,
		sessionName: () => options.name ?? "build",
		terminalEnded: () => false,
		audit: (row) => audit.push(row),
		auditKey: () => ("key" in options ? options.key : KEY),
		clock: time.clock,
		timers: time.timers,
	});
	stopFns.push(() => service.stop());
	const path = await service.listen("host");
	if (options.arm !== false)
		await service.commitArm(
			await service.prepareArm("host", T1),
			options.scope ?? "all",
		);
	const emit = (
		event: Partial<SpoolEvent> & { event: SpoolEvent["event"] },
	) => {
		for (const cb of [...(hookListeners.get("host") ?? [])])
			cb({ at: 1, session: A, ...event } as SpoolEvent);
	};
	const pending = () =>
		service.message(T1, "owner").requests.filter((r) => r.state === "pending");
	return {
		service,
		time,
		path,
		audit,
		armCalls,
		acquired,
		released,
		emit,
		sendWindow,
		pending,
		pane,
		sent,
		notify,
	};
}

const OWNER = "owner";
const input = (
	over: Partial<AnswerInput> & { request: string },
): AnswerInput => ({
	verdict: "allow",
	deviceId: "00000000-0000-4000-8000-000000000001",
	deviceLabel: "Phone",
	...over,
});
const spend = () => vi.fn();

describe("ApprovalService", () => {
	it("an armed session's request becomes a pending card with its class", async () => {
		const s = await setup();
		const h = hook(s.path);
		const r = request();
		h.send(r);
		await until(() => s.pending().length === 1);
		const [view] = s.service.message(T1, OWNER).requests;
		expect(view).toMatchObject({
			id: r.id,
			state: "pending",
			class: "critical",
			reasons: ["bash"],
			tool: "Bash",
			kind: "tool",
			mode: "default",
			display: { type: "bash", command: { text: "npm test" } },
		});
		expect(view?.suggestions.map((x) => x.type)).toEqual([
			"addRules",
			"setMode",
			"setMode",
		]);
		const row = s.audit.find((a) => a.action === "claude.approve.request");
		expect(row).toMatchObject({
			target: T1,
			detail: {
				machine: "host",
				claudeSession: A,
				request: r.id,
				event: "PermissionRequest",
				tool: "Bash",
				class: "critical",
				reasons: ["bash"],
			},
		});
		expect(JSON.stringify(row)).not.toContain("npm test");
		expect(s.service.message(T1, OWNER).arm).toMatchObject({
			scope: "all",
			claudeSession: A,
			sendWindowUntil: null,
			socket: "ready",
		});
	});

	it("a request for an unarmed session, a wrong target or a broken line gets no card and the hook falls through", async () => {
		const s = await setup();
		const other = hook(s.path);
		other.send(request({ session: B }));
		await until(() => other.ended);
		const garbage = hook(s.path);
		garbage.send({ nonsense: true });
		await until(() => garbage.ended);
		const wrongTarget = hook(await s.service.listen("vm1"));
		wrongTarget.send(request());
		await until(() => wrongTarget.ended);
		expect([other, garbage, wrongTarget].map((h) => h.raw)).toEqual([
			"",
			"",
			"",
		]);
		expect(s.pending()).toHaveLength(0);
		const reasons = s.audit
			.filter((a) => a.action.startsWith("claude.approve.skipped"))
			.map((a) => a.action);
		expect(reasons).toEqual(
			expect.arrayContaining([
				"claude.approve.skipped unarmed",
				"claude.approve.skipped malformed",
			]),
		);
	});

	it("without any arm no request is answered, and refusals are audited once a minute per reason", async () => {
		const s = await setup({ arm: false });
		for (let i = 0; i < 3; i++) {
			const h = hook(s.path);
			h.send(request());
			await until(() => h.ended);
		}
		expect(
			s.audit.filter((a) => a.action === "claude.approve.skipped unarmed"),
		).toHaveLength(1);
		s.time.advance(60_001);
		const h = hook(s.path);
		h.send(request());
		await until(() => h.ended);
		expect(
			s.audit.filter((a) => a.action === "claude.approve.skipped unarmed"),
		).toHaveLength(2);
	});

	it("closes at once what it cannot show whole or does not take", async () => {
		const s = await setup({ scope: "read-only" });
		const cases: Record<string, unknown>[] = [
			request({ input: { command: "x".repeat(70_000) } }), // too large (and out of scope)
			request({
				event: "Elicitation",
				tool: undefined,
				mcp: "f",
				elicitation: "url",
				input: {},
			}),
			request({
				event: "Elicitation",
				tool: undefined,
				mcp: "f",
				elicitation: "form",
				input: {},
				schema: { properties: { o: { type: "object" } } },
			}),
			request(), // Bash: out of the read-only scope
		];
		for (const c of cases) {
			const h = hook(s.path);
			h.send(c);
			await until(() => h.ended);
			expect(h.raw).toBe("");
		}
		const reasons = s.audit
			.filter((a) => a.action.startsWith("claude.approve.skipped"))
			.map((a) => a.action.split(" ")[1]);
		expect(reasons).toEqual(
			expect.arrayContaining([
				"too-large",
				"url-elicitation",
				"unsupported-form",
				"scope",
			]),
		);
		// a read is in scope
		const ok = hook(s.path);
		ok.send(readRequest());
		await until(() => s.pending().length === 1);
	});

	it("a Bash allow spends a fresh confirmation and answers the hook", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const h = hook(s.path);
		const r = request();
		h.send(r);
		await until(() => s.pending().length === 1);
		const spent = spend();
		expect(
			s.service.answer(T1, OWNER, input({ request: r.id }), spent),
		).toEqual({
			outcome: "delivered",
		});
		expect(spent).toHaveBeenCalledTimes(1);
		await until(() => h.reply !== null);
		expect(h.reply).toEqual({ v: 1, id: r.id, verdict: "allow" });
		await until(() => h.ended);
		expect(s.service.message(T1, OWNER).requests[0]).toMatchObject({
			state: "answered",
			answer: { verdict: "allow", always: "none", deviceLabel: "Phone" },
		});
		expect(s.service.message(T1, OWNER).answeredToolUses).toEqual([r.toolUse]);
	});

	it("an ordinary answer with the window open spends nothing; with it closed it spends one and reopens it", async () => {
		const s = await setup();
		const a = hook(s.path);
		const first = readRequest();
		a.send(first);
		await until(() => s.pending().length === 1);
		const open = spend();
		s.sendWindow.open(OWNER, T1);
		s.service.answer(T1, OWNER, input({ request: first.id }), open);
		expect(open).not.toHaveBeenCalled();
		// the window ends
		s.time.advance(600_001);
		expect(s.sendWindow.isOpen(OWNER, T1)).toBe(false);
		const b = hook(s.path);
		const second = readRequest();
		b.send(second);
		await until(() => s.pending().length === 1);
		const closed = spend();
		s.service.answer(T1, OWNER, input({ request: second.id }), closed);
		expect(closed).toHaveBeenCalledTimes(1);
		expect(s.sendWindow.isOpen(OWNER, T1)).toBe(true);
		// a deny needs the window too, and never a fresh factor beyond that
		s.time.advance(600_001);
		const c = hook(s.path);
		const third = request();
		c.send(third);
		await until(() => s.pending().length === 1);
		const deny = spend();
		s.service.answer(
			T1,
			OWNER,
			input({ request: third.id, verdict: "deny", message: "no" }),
			deny,
		);
		expect(deny).toHaveBeenCalledTimes(1);
		await until(() => c.reply !== null);
		expect(c.reply).toEqual({
			v: 1,
			id: third.id,
			verdict: "deny",
			message: "no",
		});
		// the window is per sign-in: another owner's window is not this one's
		expect(s.sendWindow.isOpen("someone else", T1)).toBe(false);
	});

	it("a refused confirmation leaves the card pending and writes nothing to the hook", async () => {
		const s = await setup();
		const h = hook(s.path);
		const r = request();
		h.send(r);
		await until(() => s.pending().length === 1);
		expect(() =>
			s.service.answer(T1, OWNER, input({ request: r.id }), () => {
				throw new NeoError(
					"FORBIDDEN",
					"Confirm with your password and code first.",
				);
			}),
		).toThrow("Confirm");
		expect(s.pending()).toHaveLength(1);
		await sleep(50);
		expect(h.raw).toBe("");
		expect(h.ended).toBe(false);
		expect(s.audit.some((a) => a.action === "claude.approve")).toBe(false);
	});

	it("Always sends only an offered index, and bypass only with confirmBypass after a fresh confirmation", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const rules = hook(s.path);
		const r1 = request();
		rules.send(r1);
		const mode = hook(s.path);
		const r2 = request();
		mode.send(r2);
		const bypass = hook(s.path);
		const r3 = request();
		bypass.send(r3);
		await until(() => s.pending().length === 3);
		// an index that is not offered
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({ request: r1.id, alwaysIndex: 7 }),
				spend(),
			),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
		const spent = spend();
		s.service.answer(
			T1,
			OWNER,
			input({ request: r1.id, alwaysIndex: 0 }),
			spent,
		);
		expect(spent).toHaveBeenCalledTimes(1);
		await until(() => rules.reply !== null);
		expect(rules.reply).toEqual({
			v: 1,
			id: r1.id,
			verdict: "allow",
			alwaysIndex: 0,
		});
		const spentMode = spend();
		s.service.answer(
			T1,
			OWNER,
			input({ request: r2.id, alwaysIndex: 1 }),
			spentMode,
		);
		await until(() => mode.reply !== null);
		expect(mode.reply).toEqual({
			v: 1,
			id: r2.id,
			verdict: "allow",
			alwaysIndex: 1,
		});
		const spentBypass = spend();
		s.service.answer(
			T1,
			OWNER,
			input({ request: r3.id, alwaysIndex: 2 }),
			spentBypass,
		);
		expect(spentBypass).toHaveBeenCalledTimes(1);
		await until(() => bypass.reply !== null);
		expect(bypass.reply).toEqual({
			v: 1,
			id: r3.id,
			verdict: "allow",
			alwaysIndex: 2,
			confirmBypass: true,
		});
		const done = s.audit.filter((a) => a.action === "claude.approve");
		expect(done.map((a) => a.detail.always)).toEqual([
			"rule",
			"mode:acceptEdits",
			"mode:bypassPermissions",
		]);
		expect(done[2]?.detail.reasons).toEqual(["bash", "always", "bypass"]);
		// an ordinary read with an Always still takes its own confirmation, even with the window open
		const read = hook(s.path);
		const r4 = readRequest({
			suggestions: [
				{ type: "addRules", rules: [{ toolName: "Read" }], behavior: "allow" },
			],
		});
		read.send(r4);
		await until(() => s.pending().length === 1);
		const spentRead = spend();
		s.service.answer(
			T1,
			OWNER,
			input({ request: r4.id, alwaysIndex: 0 }),
			spentRead,
		);
		expect(spentRead).toHaveBeenCalledTimes(1);
		// Always goes only with Allow
		const deny = hook(s.path);
		const r5 = request();
		deny.send(r5);
		await until(() => s.pending().length === 1);
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({ request: r5.id, verdict: "deny", alwaysIndex: 0 }),
				spend(),
			),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
	});

	it("an answer for request A never reaches request B with the same tool and input", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const a = hook(s.path);
		const b = hook(s.path);
		const ra = request({ toolUse: "toolu_a" });
		const rb = request({ toolUse: "toolu_b" });
		a.send(ra);
		await until(() => s.pending().length === 1);
		b.send(rb);
		await until(() => s.pending().length === 2);
		s.service.answer(T1, OWNER, input({ request: ra.id }), spend());
		await until(() => a.reply !== null);
		await sleep(50);
		expect(b.raw).toBe("");
		expect(s.pending().map((v) => v.id)).toEqual([rb.id]);
		// and B's own answer carries B's id
		s.service.answer(T1, OWNER, input({ request: rb.id }), spend());
		await until(() => b.reply !== null);
		expect(b.reply).toMatchObject({ id: rb.id });
	});

	it("an answer names the request of its own terminal session only", async () => {
		const s = await setup();
		const h = hook(s.path);
		const r = request();
		h.send(r);
		await until(() => s.pending().length === 1);
		expect(() =>
			s.service.answer("klmnopqrst", OWNER, input({ request: r.id }), spend()),
		).toThrow(
			expect.objectContaining({
				code: "NOT_FOUND",
				message: "This request is not open.",
			}),
		);
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({ request: "9-9-aaaaaaaaaaaa" }),
				spend(),
			),
		).toThrow(expect.objectContaining({ code: "NOT_FOUND" }));
		expect(s.pending()).toHaveLength(1);
	});

	it("question answers must name every question; form content must fit the schema", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const q = hook(s.path);
		const rq = question();
		q.send(rq);
		await until(() => s.pending().length === 1);
		const bad = (answers: Record<string, string> | undefined) => () =>
			s.service.answer(
				T1,
				OWNER,
				input({ request: rq.id, ...(answers ? { answers } : {}) }),
				spend(),
			);
		expect(bad(undefined)).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(bad({ "Which database?": "SQLite" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(bad({ "Which database?": "SQLite", Which: "a" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(
			bad({ "Which database?": "SQLite", "Which?": "x".repeat(501) }),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
		expect(bad({ "Which database?": "", "Which?": "a" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({
					request: rq.id,
					answers: { "Which database?": "SQLite", "Which?": "a, b" },
					alwaysIndex: 0,
				}),
				spend(),
			),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
		s.service.answer(
			T1,
			OWNER,
			input({
				request: rq.id,
				answers: { "Which database?": "my own words", "Which?": "a, b" },
			}),
			spend(),
		);
		await until(() => q.reply !== null);
		expect(q.reply).toEqual({
			v: 1,
			id: rq.id,
			verdict: "allow",
			answers: { "Which database?": "my own words", "Which?": "a, b" },
		});
		// a deny of a question takes no answers
		const d = hook(s.path);
		const rd = question();
		d.send(rd);
		await until(() => s.pending().length === 1);
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({
					request: rd.id,
					verdict: "deny",
					answers: { "Which database?": "x", "Which?": "y" },
				}),
				spend(),
			),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
		s.service.answer(
			T1,
			OWNER,
			input({ request: rd.id, verdict: "deny" }),
			spend(),
		);
		await until(() => d.reply !== null);
		expect(d.reply).toEqual({ v: 1, id: rd.id, verdict: "deny" });

		// a form
		const f = hook(s.path);
		const rf = request({
			event: "Elicitation",
			tool: undefined,
			toolUse: undefined,
			mcp: "forms",
			message: "Project key?",
			elicitation: "form",
			input: {},
			suggestions: [],
			schema: {
				type: "object",
				required: ["name"],
				properties: {
					name: { type: "string", maxLength: 5 },
					n: { type: "integer", minimum: 1, maximum: 9 },
					ok: { type: "boolean" },
					color: { type: "string", enum: ["red", "green"] },
				},
			},
		});
		f.send(rf);
		await until(() => s.pending().length === 1);
		const fill =
			(content: Record<string, string | number | boolean> | undefined) => () =>
				s.service.answer(
					T1,
					OWNER,
					input({ request: rf.id, ...(content ? { content } : {}) }),
					spend(),
				);
		expect(fill(undefined)).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(fill({ n: 3 })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		); // name is required
		expect(fill({ name: 5 })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		); // a string for a string
		expect(fill({ name: "toolong" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(fill({ name: "ok", n: "3" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(fill({ name: "ok", n: 3.5 })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(fill({ name: "ok", n: 10 })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(fill({ name: "ok", ok: "yes" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(fill({ name: "ok", color: "blue" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(fill({ name: "ok", extra: "x" })).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		fill({ name: "neo", n: 3, ok: true, color: "red" })();
		await until(() => f.reply !== null);
		expect(f.reply).toEqual({
			v: 1,
			id: rf.id,
			verdict: "allow",
			content: { name: "neo", n: 3, ok: true, color: "red" },
		});
	});

	it("a plan is approved once with no Always, and a form needs a fresh confirmation", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		// neo saw the session enter plan mode from default itself, so the plan is an ordinary tap
		s.emit({ event: "PreToolUse", tool: "EnterPlanMode", mode: "default" });
		s.emit({ event: "PostToolUse", tool: "EnterPlanMode", mode: "plan" });
		const p = hook(s.path);
		const rp = request({
			tool: "ExitPlanMode",
			input: { plan: "1. do it" },
			mode: "plan",
			suggestions: [{ type: "setMode", mode: "acceptEdits" }],
		});
		p.send(rp);
		await until(() => s.pending().length === 1);
		expect(s.pending()[0]?.suggestions).toEqual([]);
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({ request: rp.id, alwaysIndex: 0 }),
				spend(),
			),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
		const none = spend();
		s.service.answer(T1, OWNER, input({ request: rp.id }), none);
		expect(none).not.toHaveBeenCalled();
		await until(() => p.reply !== null);
		expect(p.reply).toEqual({ v: 1, id: rp.id, verdict: "allow" });
		// feedback only goes with Keep planning
		const k = hook(s.path);
		const rk = request({
			tool: "ExitPlanMode",
			input: { plan: "1. do it" },
			mode: "plan",
			suggestions: [],
		});
		k.send(rk);
		await until(() => s.pending().length === 1);
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({ request: rk.id, message: "smaller steps" }),
				spend(),
			),
		).toThrow(expect.objectContaining({ code: "INVALID" }));
		s.service.answer(
			T1,
			OWNER,
			input({ request: rk.id, verdict: "deny", message: "smaller steps" }),
			spend(),
		);
		await until(() => k.reply !== null);
		expect(k.reply).toEqual({
			v: 1,
			id: rk.id,
			verdict: "deny",
			message: "smaller steps",
		});
		const f = hook(s.path);
		const rf = request({
			event: "Elicitation",
			tool: undefined,
			toolUse: undefined,
			mcp: "forms",
			message: "m",
			elicitation: "form",
			input: {},
			suggestions: [],
			schema: { properties: { a: { type: "string" } } },
		});
		f.send(rf);
		await until(() => s.pending().length === 1);
		const spent = spend();
		s.service.answer(
			T1,
			OWNER,
			input({ request: rf.id, content: { a: "x" } }),
			spent,
		);
		expect(spent).toHaveBeenCalledTimes(1);
	});

	it("a PostToolUse event for the tool use supersedes the card and closes the hook", async () => {
		const s = await setup();
		const h = hook(s.path);
		const r = request();
		h.send(r);
		await until(() => s.pending().length === 1);
		s.emit({ event: "PostToolUse", toolUse: "something-else" });
		expect(s.pending()).toHaveLength(1);
		s.emit({ event: "PostToolUse", toolUse: r.toolUse as string });
		expect(s.service.message(T1, OWNER).requests[0]).toMatchObject({
			state: "superseded",
			endReason: "answered-elsewhere",
		});
		await until(() => h.ended);
		expect(h.raw).toBe("");
		expect(() =>
			s.service.answer(T1, OWNER, input({ request: r.id }), spend()),
		).toThrow(
			expect.objectContaining({
				code: "CONFLICT",
				message: "This dialog was answered in the terminal.",
			}),
		);
		// the other ending events
		for (const [event, reason] of [
			["Interrupt", "interrupted"],
			["Stop", "interrupted"],
			["StopFailure", "interrupted"],
			["SessionEnd", "session-ended"],
		] as const) {
			const x = hook(s.path);
			const rx = request();
			x.send(rx);
			await until(() => s.pending().length === 1);
			// an event inside a subagent never ends the main dialog
			s.emit({ event, agent: "a1" });
			expect(s.pending()).toHaveLength(1);
			s.emit({ event });
			expect(
				s.service.message(T1, OWNER).requests.find((v) => v.id === rx.id),
			).toMatchObject({
				state: "superseded",
				endReason: reason,
			});
			await until(() => x.ended);
		}
		// an event of another Claude session changes nothing
		const y = hook(s.path);
		y.send(request());
		await until(() => s.pending().length === 1);
		s.emit({ event: "Stop", session: B });
		expect(s.pending()).toHaveLength(1);
	});

	it("the main agent's Stop does not close the open dialog of a background subagent", async () => {
		const s = await setup();
		const main = hook(s.path);
		const rm = request();
		main.send(rm);
		const sub = hook(s.path);
		const rs = request({ agent: "a1", agentType: "general-purpose" });
		sub.send(rs);
		await until(() => s.pending().length === 2);
		s.emit({ event: "Stop" });
		const state = (id: unknown) =>
			s.service.message(T1, OWNER).requests.find((v) => v.id === id)?.state;
		expect(state(rm.id)).toBe("superseded");
		expect(state(rs.id)).toBe("pending");
		s.emit({ event: "StopFailure" });
		expect(state(rs.id)).toBe("pending");
		// the end of the session ends everything
		s.emit({ event: "SessionEnd" });
		expect(state(rs.id)).toBe("superseded");
	});

	it("a subagent's card closes when that subagent ends, and an answer to it says so", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const main = hook(s.path);
		const rm = request();
		main.send(rm);
		const sub = hook(s.path);
		const rs = request({ agent: "a1", agentType: "general-purpose" });
		sub.send(rs);
		const other = hook(s.path);
		const ro = request({ agent: "a2", agentType: "general-purpose" });
		other.send(ro);
		await until(() => s.pending().length === 3);
		const state = (id: unknown) =>
			s.service.message(T1, OWNER).requests.find((v) => v.id === id);
		// the end of another subagent changes nothing here
		s.emit({ event: "SubagentStop", agent: "a1", at: 1_766_000_005 });
		expect(state(rs.id)).toMatchObject({
			state: "superseded",
			endReason: "agent-ended",
		});
		expect(state(rm.id)?.state).toBe("pending");
		expect(state(ro.id)?.state).toBe("pending");
		await until(() => sub.ended);
		// the main agent's Stop does not touch a2 either, and the hasPending test of the notifier follows the cards
		s.emit({ event: "Stop" });
		expect(state(ro.id)?.state).toBe("pending");
		expect(s.service.hasPending("host", A)).toBe(true);
		s.emit({ event: "SubagentStop", agent: "a2", at: 1_766_000_005 });
		expect(s.service.hasPending("host", A)).toBe(false);
		expect(() =>
			s.service.answer(T1, OWNER, input({ request: rs.id }), spend()),
		).toThrow(
			expect.objectContaining({
				code: "CONFLICT",
				message:
					"This agent has finished. Answer in the terminal if Claude Code still asks.",
			}),
		);
	});

	it("a late SubagentStop does not close a card that is newer than the stop", async () => {
		const s = await setup();
		const sub = hook(s.path);
		// the agent stopped at second 100, was resumed (same id) and asked at second 1766000000 (the id of the request starts with it)
		const rs = request({ agent: "a1", agentType: "general-purpose" });
		sub.send(rs);
		await until(() => s.pending().length === 1);
		const state = () =>
			s.service.message(T1, OWNER).requests.find((v) => v.id === rs.id);
		// the spool line of that stop is read now
		s.emit({ event: "SubagentStop", agent: "a1", at: 1_765_999_900 });
		expect(state()?.state).toBe("pending");
		// a stop of the same second or later closes it
		s.emit({ event: "SubagentStop", agent: "a1", at: 1_766_000_000 });
		expect(state()).toMatchObject({
			state: "superseded",
			endReason: "agent-ended",
		});
	});

	it("the sentences of a refused tap say what happened", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const a = hook(s.path);
		const ra = request();
		a.send(ra);
		await until(() => s.pending().length === 1);
		s.service.answer(
			T1,
			OWNER,
			input({ request: ra.id, deviceLabel: "Phone" }),
			spend(),
		);
		expect(() =>
			s.service.answer(
				T1,
				OWNER,
				input({ request: ra.id, deviceLabel: "Laptop" }),
				spend(),
			),
		).toThrow(
			expect.objectContaining({
				code: "CONFLICT",
				message: "Already answered on Phone.",
			}),
		);
		const b = hook(s.path);
		const rb = request();
		b.send(rb);
		await until(() => s.pending().length === 1);
		(sockets.at(-1) as Socket).destroy();
		await until(() => s.pending().length === 0);
		expect(() =>
			s.service.answer(T1, OWNER, input({ request: rb.id }), spend()),
		).toThrow(
			expect.objectContaining({
				code: "CONFLICT",
				message: "This dialog has closed. Answer it in the terminal.",
			}),
		);
		const c = hook(s.path);
		const rc = request();
		c.send(rc);
		await until(() => s.pending().length === 1);
		s.time.advance(900_000 + 2_001);
		expect(() =>
			s.service.answer(T1, OWNER, input({ request: rc.id }), spend()),
		).toThrow(
			expect.objectContaining({
				code: "CONFLICT",
				message: "This dialog has closed. Answer it in the terminal.",
			}),
		);
	});

	it("disarm closes the open requests so the dialog appears at once", async () => {
		const s = await setup();
		const h = hook(s.path);
		const r = request();
		h.send(r);
		await until(() => s.pending().length === 1);
		await s.service.disarm(T1);
		expect(s.service.message(T1, OWNER).requests[0]).toMatchObject({
			state: "superseded",
			endReason: "disarmed",
		});
		expect(s.service.message(T1, OWNER).arm).toBeNull();
		await until(() => h.ended);
		expect(() =>
			s.service.answer(T1, OWNER, input({ request: r.id }), spend()),
		).toThrow(
			expect.objectContaining({
				message: "neod stopped asking for this session.",
			}),
		);
		// a new request of a disarmed session gets nothing
		const again = hook(s.path);
		again.send(request());
		await until(() => again.ended);
		expect(again.raw).toBe("");
	});

	it("a /clear that moves the arm ends the requests of the old Claude session", async () => {
		const s = await setup();
		const h = hook(s.path);
		h.send(request());
		await until(() => s.pending().length === 1);
		// the pane now runs another Claude session
		s.pane.id = B;
		await s.time.run(30_000);
		expect(s.pending()).toHaveLength(0);
		expect(s.service.message(T1, OWNER).requests[0]).toMatchObject({
			state: "superseded",
			endReason: "session-ended",
		});
		expect(s.service.message(T1, OWNER).arm?.claudeSession).toBe(B);
		await until(() => h.ended);
	});

	it("audit rows hold ids, enums and the HMAC only", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const secret = "rm -rf /work/demo/secret-folder --password=hunter2";
		const h = hook(s.path);
		const r = request({ input: { command: secret, description: "tidies up" } });
		h.send(r);
		await until(() => s.pending().length === 1);
		s.service.answer(
			T1,
			OWNER,
			input({
				request: r.id,
				verdict: "deny",
				message: "no way, that is dangerous",
			}),
			spend(),
		);
		const q = hook(s.path);
		const rq = question();
		q.send(rq);
		await until(() => s.pending().length === 1);
		s.service.answer(
			T1,
			OWNER,
			input({
				request: rq.id,
				answers: { "Which database?": "PrivateAnswerLabel", "Which?": "a" },
			}),
			spend(),
		);
		const json = JSON.stringify(s.audit);
		for (const text of [
			secret,
			"/work/demo",
			"secret-folder",
			"hunter2",
			"no way",
			"dangerous",
			"PrivateAnswerLabel",
			"tidies up",
			"Which database",
		])
			expect(json, text).not.toContain(text);
		const answered = s.audit.filter((a) => a.action === "claude.approve");
		expect(answered).toHaveLength(2);
		const expected = createHmac("sha256", KEY)
			.update(JSON.stringify({ command: secret, description: "tidies up" }))
			.digest("hex")
			.slice(0, 16);
		expect(answered[0]?.detail).toMatchObject({
			machine: "host",
			claudeSession: A,
			request: r.id,
			event: "PermissionRequest",
			tool: "Bash",
			class: "critical",
			reasons: ["bash"],
			decision: "deny",
			always: "none",
			outcome: "delivered",
			device: "00000000-0000-4000-8000-000000000001",
			hash: expected,
		});
		expect(expected).toMatch(/^[0-9a-f]{16}$/);
		// another key gives another hash; no key leaves the hash out
		const other = await setup({ key: Buffer.from("z".repeat(32)) });
		other.sendWindow.open(OWNER, T1);
		const oh = hook(other.path);
		const orq = request({
			input: { command: secret, description: "tidies up" },
		});
		oh.send(orq);
		await until(() => other.pending().length === 1);
		other.service.answer(T1, OWNER, input({ request: orq.id }), spend());
		const otherHash = other.audit.find((a) => a.action === "claude.approve")
			?.detail.hash;
		expect(otherHash).toMatch(/^[0-9a-f]{16}$/);
		expect(otherHash).not.toBe(expected);
		const bare = await setup({ key: undefined });
		bare.sendWindow.open(OWNER, T1);
		const bh = hook(bare.path);
		const brq = request();
		bh.send(brq);
		await until(() => bare.pending().length === 1);
		bare.service.answer(T1, OWNER, input({ request: brq.id }), spend());
		expect(
			bare.audit.find((a) => a.action === "claude.approve")?.detail,
		).not.toHaveProperty("hash");
	});

	it("a watch message never exceeds MESSAGE_BYTES", async () => {
		const s = await setup();
		const big = (n: number) =>
			request({
				tool: "Write",
				input: {
					file_path: `/work/demo/f${n}.txt`,
					content: "x".repeat(60_000),
				},
				suggestions: [],
			});
		const hooks: ReturnType<typeof hook>[] = [];
		for (let i = 0; i < 4; i++) {
			const h = hook(s.path);
			hooks.push(h);
			h.send(big(i));
			await sleep(30);
		}
		await until(() => s.pending().length >= 3);
		for (const v of s.pending()) expect(v.display.type).toBe("write");
		expect(
			Buffer.byteLength(JSON.stringify(s.service.message(T1, OWNER))),
		).toBeLessThanOrEqual(MESSAGE_BYTES);
		// answered ones stay for ten minutes: the message still fits
		s.sendWindow.open(OWNER, T1);
		for (const v of s.pending())
			s.service.answer(T1, OWNER, input({ request: v.id }), spend());
		for (let i = 0; i < 8; i++) {
			const h = hook(s.path);
			const r = big(10 + i);
			h.send(r);
			await until(() => s.pending().length === 1);
			s.service.answer(T1, OWNER, input({ request: r.id }), spend());
		}
		const h = hook(s.path);
		for (let i = 0; i < 3; i++) hook(s.path).send(big(30 + i));
		h.send(big(40));
		await until(() => s.pending().length >= 3);
		expect(
			Buffer.byteLength(JSON.stringify(s.service.message(T1, OWNER))),
		).toBeLessThanOrEqual(MESSAGE_BYTES);
		expect(s.pending().length).toBeGreaterThanOrEqual(3);
	});

	it("the arm holds the machine's link until it is over, and stop releases it", async () => {
		const s = await setup();
		expect(s.acquired).toEqual(["host"]);
		expect(s.armCalls).toEqual([["sync", A]]);
		await s.service.disarm(T1);
		expect(s.released).toEqual(["host"]);
	});

	it("tells the owner's view when the arm or the send window changes", async () => {
		const s = await setup();
		const seen: number[] = [];
		const off = s.service.onChange(T1, () => seen.push(1));
		const h = hook(s.path);
		h.send(request());
		await until(() => seen.length >= 1);
		off();
		const count = seen.length;
		await s.service.disarm(T1);
		expect(seen).toHaveLength(count);
	});

	it("refuses a tap that comes after the 24 h end of the arm, even before the next tick closes the card", async () => {
		const s = await setup();
		s.sendWindow.open(OWNER, T1);
		const h = hook(s.path);
		const r = readRequest();
		h.send(r);
		await until(() => s.pending().length === 1);
		// the time passes, no timer has run yet
		s.time.now += 24 * 3_600_000 + 1_000;
		expect(() =>
			s.service.answer(T1, OWNER, input({ request: r.id }), spend()),
		).toThrow(
			expect.objectContaining({
				code: "CONFLICT",
				message: "neod stopped asking for this session.",
			}),
		);
		expect(h.reply).toBeNull();
	});

	it("does not ask again for a tool use whose first hook ran out its wait", async () => {
		const s = await setup();
		const first = hook(s.path);
		const q = question({ event: "PreToolUse", wait: 20, toolUse: "toolu_q" });
		first.send(q);
		await until(() => s.pending().length === 1);
		await s.time.run(23_000);
		await until(() => first.ended);
		expect(s.pending()).toHaveLength(0);
		// Claude Code goes on to its PermissionRequest hook for the same tool use: closed at once, no card, no second push
		const pushes = s.sent.length;
		const second = hook(s.path);
		second.send({
			...question({ toolUse: "toolu_q" }),
			event: "PermissionRequest",
		});
		await until(() => second.ended);
		expect(second.raw).toBe("");
		expect(s.pending()).toHaveLength(0);
		expect(s.sent).toHaveLength(pushes);
		// another tool use is asked as usual
		const other = hook(s.path);
		other.send(question({ toolUse: "toolu_other" }));
		await until(() => s.pending().length === 1);
	});

	it("a plan is ordinary only when neo saw EnterPlanMode leave default mode, after the last event of any other mode", async () => {
		const s = await setup();
		const plan = () =>
			request({
				tool: "ExitPlanMode",
				input: { plan: "1. do it" },
				suggestions: [],
				mode: "plan",
			});
		const classOf = async (p: ReturnType<typeof plan>) => {
			const h = hook(s.path);
			h.send(p);
			await until(() => s.pending().length === 1);
			const view = s.pending()[0];
			s.service.answer(
				T1,
				OWNER,
				input({ request: p.id, verdict: "deny", message: "later" }),
				spend(),
			);
			await until(() => h.reply !== null);
			return view?.class;
		};
		// no event before: nothing is known, so the plan is critical
		expect(await classOf(plan())).toBe("critical");
		s.emit({ event: "UserPromptSubmit", mode: "acceptEdits" });
		expect(await classOf(plan())).toBe("critical");
		// the stale default: a prompt in default mode, then Shift-Tab twice (default, acceptEdits, plan) fires no event
		s.emit({ event: "UserPromptSubmit", mode: "default" });
		expect(await classOf(plan())).toBe("critical");
		// the plan mode itself never counts as the earlier mode
		s.emit({ event: "PreToolUse", mode: "plan" });
		expect(await classOf(plan())).toBe("critical");
		// a subagent's EnterPlanMode says nothing about the session
		s.emit({
			event: "PreToolUse",
			tool: "EnterPlanMode",
			mode: "default",
			agent: "a1",
		});
		expect(await classOf(plan())).toBe("critical");
		// EnterPlanMode out of acceptEdits brings acceptEdits back
		s.emit({ event: "PreToolUse", tool: "EnterPlanMode", mode: "acceptEdits" });
		expect(await classOf(plan())).toBe("critical");
		// neo saw the tool itself leave default mode, and nothing after it but plan mode
		s.emit({ event: "PreToolUse", tool: "EnterPlanMode", mode: "default" });
		s.emit({ event: "PostToolUse", tool: "EnterPlanMode", mode: "plan" });
		expect(await classOf(plan())).toBe("ordinary");
		// any later event of another mode makes it stale again
		s.emit({ event: "UserPromptSubmit", mode: "default" });
		expect(await classOf(plan())).toBe("critical");
	});

	describe("a plan after EnterPlanMode", () => {
		const enter = (s: Awaited<ReturnType<typeof setup>>) => {
			s.emit({ event: "UserPromptSubmit", mode: "default" });
			s.emit({ event: "PreToolUse", tool: "EnterPlanMode", mode: "default" });
		};
		const planClass = async (s: Awaited<ReturnType<typeof setup>>) => {
			const p = request({
				tool: "ExitPlanMode",
				input: { plan: "1. do it" },
				suggestions: [],
				mode: "plan",
			});
			const h = hook(s.path);
			h.send(p);
			await until(() => s.pending().length === 1);
			const view = s.pending()[0];
			s.service.answer(
				T1,
				OWNER,
				input({ request: p.id, verdict: "deny", message: "later" }),
				spend(),
			);
			await until(() => h.reply !== null);
			return view?.class;
		};

		it.each([
			["Stop"],
			["StopFailure"],
			["Interrupt"],
			["UserPromptSubmit"],
			["SessionStart"],
		] as const)(
			"a main-agent %s in plan mode ends the entry: a Shift-Tab cycle plan to plan between turns makes the next plan critical",
			async (event) => {
				const s = await setup();
				enter(s);
				s.emit({ event: "PostToolUse", tool: "EnterPlanMode", mode: "plan" });
				// the control: the same turn is still ordinary
				s.emit({ event: "PreToolUse", mode: "plan" });
				expect(await planClass(s)).toBe("ordinary");
				// the turn ends in plan mode, the owner cycles Shift-Tab back to plan (no event), the next plan comes
				s.emit({ event, mode: "plan" });
				expect(await planClass(s)).toBe("critical");
			},
		);

		it("a boundary inside a subagent changes nothing, and a boundary with no mode still ends the entry", async () => {
			const s = await setup();
			enter(s);
			s.emit({ event: "PostToolUse", tool: "EnterPlanMode", mode: "plan" });
			s.emit({ event: "Stop", mode: "plan", agent: "a1" });
			expect(await planClass(s)).toBe("ordinary");
			s.emit({ event: "Stop" });
			expect(await planClass(s)).toBe("critical");
		});

		it("a late spooled EnterPlanMode line cannot undo a newer live event", async () => {
			const s = await setup();
			s.emit({ event: "UserPromptSubmit", mode: "default", at: 100 });
			// the plan was approved live (t=130); the owner then cycled Shift-Tab to plan mode (no event)
			s.emit({
				event: "PostToolUse",
				tool: "ExitPlanMode",
				mode: "default",
				at: 130,
			});
			// the old line of the first entry is drained from the spool only now
			s.emit({
				event: "PreToolUse",
				tool: "EnterPlanMode",
				mode: "default",
				at: 101,
			});
			s.emit({
				event: "PostToolUse",
				tool: "EnterPlanMode",
				mode: "plan",
				at: 102,
			});
			expect(await planClass(s)).toBe("critical");
			// the control: the same lines in their own order are the entry
			const t = await setup();
			t.emit({ event: "UserPromptSubmit", mode: "default", at: 100 });
			t.emit({
				event: "PreToolUse",
				tool: "EnterPlanMode",
				mode: "default",
				at: 101,
			});
			t.emit({
				event: "PostToolUse",
				tool: "EnterPlanMode",
				mode: "plan",
				at: 102,
			});
			expect(await planClass(t)).toBe("ordinary");
		});

		it("an EnterPlanMode that was only asked or that failed is no entry", async () => {
			const s = await setup();
			// the PreToolUse event alone: neo does not know yet that the tool succeeded
			enter(s);
			expect(await planClass(s)).toBe("critical");
			// the tool failed (the event may carry either mode)
			enter(s);
			s.emit({
				event: "PostToolUseFailure",
				tool: "EnterPlanMode",
				mode: "plan",
			});
			s.emit({ event: "PostToolUse", tool: "EnterPlanMode", mode: "plan" });
			expect(await planClass(s)).toBe("critical");
			enter(s);
			s.emit({
				event: "PostToolUseFailure",
				tool: "EnterPlanMode",
				mode: "default",
			});
			expect(await planClass(s)).toBe("critical");
			// the permission was refused
			enter(s);
			s.emit({
				event: "PermissionDenied",
				tool: "EnterPlanMode",
				mode: "default",
			});
			expect(await planClass(s)).toBe("critical");
			// a PostToolUse of another tool does not confirm it
			enter(s);
			s.emit({ event: "PostToolUse", tool: "Read", mode: "plan" });
			expect(await planClass(s)).toBe("critical");
			// and the success of a clean run still counts
			enter(s);
			s.emit({ event: "PostToolUse", tool: "EnterPlanMode", mode: "plan" });
			expect(await planClass(s)).toBe("ordinary");
		});

		it("a permission request for EnterPlanMode that is refused is no entry", async () => {
			const s = await setup();
			s.emit({ event: "UserPromptSubmit", mode: "default" });
			const p = request({
				event: "PermissionRequest",
				tool: "EnterPlanMode",
				input: {},
				suggestions: [],
				mode: "default",
			});
			const h = hook(s.path);
			h.send(p);
			await until(() => s.pending().length === 1);
			s.service.answer(
				T1,
				OWNER,
				input({ request: p.id, verdict: "deny", message: "no" }),
				spend(),
			);
			await until(() => h.reply !== null);
			expect(await planClass(s)).toBe("critical");
		});
	});

	it("a prompt typed in the terminal ends the dialogs still open on neo", async () => {
		const s = await setup();
		const h = hook(s.path);
		h.send(request());
		await until(() => s.pending().length === 1);
		s.emit({ event: "UserPromptSubmit", agent: "a1" });
		expect(s.pending()).toHaveLength(1);
		s.emit({ event: "UserPromptSubmit", session: B });
		expect(s.pending()).toHaveLength(1);
		s.emit({ event: "UserPromptSubmit" });
		expect(s.service.message(T1, OWNER).requests[0]).toMatchObject({
			state: "superseded",
			endReason: "answered-elsewhere",
		});
		await until(() => h.ended);
	});

	describe("the push", () => {
		it("pushes the masked first command line, to push devices only", async () => {
			const s = await setup({ notify: true });
			const h = hook(s.path);
			h.send(
				request({
					input: { command: "export TOKEN=abc123secretvalue\nrm -rf /" },
				}),
			);
			await until(() => s.sent.length === 1);
			const [push] = s.sent;
			expect(push?.opts).toEqual({ only: "push" });
			expect(push?.event).toMatchObject({
				key: `claude.approval:${T1}`,
				kind: "claude.approval",
				title: "Session build needs approval (Bash)",
				href: `/terminal/${T1}?view=chat`,
			});
			const body = push?.event.body as string;
			expect(body).toContain("TOKEN \u2026");
			expect(body).not.toContain("abc123");
			expect(body).not.toContain("rm -rf");
		});

		it("pushes fixed words for questions, plans, forms and other tools", async () => {
			const s = await setup({ notify: true });
			const send = async (r: Record<string, unknown>) => {
				const before = s.sent.length;
				hook(s.path).send(r);
				await until(() => s.sent.length === before + 1);
				return s.sent.at(-1)?.event as { title: string; body: string };
			};
			expect(await send(question())).toMatchObject({
				title: "Session build has a question for you",
				body: "Answer it in neod or in the terminal.",
			});
			expect(
				await send(
					request({
						tool: "ExitPlanMode",
						input: { plan: "SECRET PLAN TEXT" },
						suggestions: [],
					}),
				),
			).toMatchObject({
				title: "Session build has a plan for you to review",
				body: "Approve once or keep planning.",
			});
			expect(
				await send(
					request({
						event: "Elicitation",
						tool: undefined,
						toolUse: undefined,
						mcp: "forms",
						message: "SECRET MESSAGE",
						elicitation: "form",
						input: {},
						suggestions: [],
						schema: { properties: { a: { type: "string" } } },
					}),
				),
			).toMatchObject({
				title: "Session build: forms asks for input",
				body: "Fill in the form in neod.",
			});
			expect(
				await send(
					readRequest({ input: { file_path: "/work/demo/SECRET.ts" } }),
				),
			).toMatchObject({
				title: "Session build needs approval (Read)",
				body: "Claude wants to use Read.",
			});
			expect(JSON.stringify(s.sent)).not.toMatch(/SECRET/);
		});

		it("cuts a long session name and makes hidden characters in it visible", async () => {
			const s = await setup({
				notify: true,
				name: `a\u202eb${"n".repeat(80)}`,
			});
			hook(s.path).send(request());
			await until(() => s.sent.length === 1);
			const title = s.sent[0]?.event.title as string;
			expect(title).toContain("a\u27e8U+202E\u27e9b");
			expect(title).toMatch(/^Session .{1,40} needs approval \(Bash\)$/);
			expect(title).not.toContain("\u202e");
		});

		it("reminds once two minutes before the deadline, only while pending", async () => {
			const s = await setup({ notify: true });
			const a = hook(s.path);
			const ra = request({ wait: 600 });
			a.send(ra);
			const b = hook(s.path);
			const rb = request({ wait: 600 });
			b.send(rb);
			await until(() => s.sent.length === 2);
			s.sendWindow.open(OWNER, T1);
			s.service.answer(T1, OWNER, input({ request: rb.id }), spend());
			await s.time.run(600_000 - 120_000 - 1);
			expect(s.sent).toHaveLength(2);
			await s.time.run(2);
			expect(s.sent).toHaveLength(3);
			expect(s.sent[2]?.event.title).toBe(
				"Still waiting: Session build needs approval (Bash)",
			);
			expect(s.sent[2]?.opts).toEqual({ only: "push" });
			await s.time.run(120_000);
			expect(s.sent).toHaveLength(3);
		});

		it("sends no reminder for a request that waits two minutes or less, and none when the owner has no push", async () => {
			const s = await setup({ notify: true });
			hook(s.path).send(request({ wait: 100 }));
			await until(() => s.sent.length === 1);
			await s.time.run(100_000);
			expect(s.sent).toHaveLength(1);
			// without a notify service nothing is sent and nothing breaks
			const quiet = await setup();
			hook(quiet.path).send(request());
			await until(() => quiet.pending().length === 1);
		});
	});
});
