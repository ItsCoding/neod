import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHost, createMockTerminal } from "@neo/host";
import { CONFIRM_MESSAGE } from "@neo/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signIn } from "../../../test/signin.js";
import { writeAudit } from "../../auth/audit.js";
import { createAuth } from "../../auth/sessions.js";
import { issueSetupToken } from "../../auth/setup-token.js";
import type { Context } from "../../context.js";
import { createCsrf } from "../../csrf.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { audit as auditTable } from "../../db/schema.js";
import { appRouter } from "../../routers/index.js";
import { TerminalRegistry } from "../../terminal/registry.js";
import { createRefusalAudit } from "../../terminal/ws.js";
import { createClaudeBridge } from "../bridge/services.js";
import { EventHub } from "../events.js";
import { getentStub } from "../plugin/getent-stub.js";
import type { SpoolEvent } from "../plugin/spool.js";
import { PROBE_SCRIPT, type RunScript } from "../probe.js";
import { ClaudeViewService } from "../service.js";
import { ApprovalService } from "./service.js";

// The automated end-to-end test of the approvals, over fakes: the app's tRPC caller with a real ApprovalService, the real chain
// between the hook and neo (the mock driver's reverse forward relays $HOME/.local/state/neo/claude/approve.sock to the service's
// private listener, the arm script runs for real under /bin/sh with a temp HOME) and the REAL hook script, neo-approve.sh, run
// under /bin/sh. The pane probe is a canned answer. The terminal's own dialog (a PostToolUse event) is emitted by the test, because
// the event hub only carries it once the plugin is installed. No Claude Code runs; the real one is
// tests/integration-real/claude-approvals.real-claude.test.ts (opt-in).

const hook = join(
	dirname(fileURLToPath(import.meta.url)),
	"..",
	"plugin",
	"hooks",
	"neo-approve.sh",
);
const ready =
	spawnSync("jq", ["--version"]).status === 0 &&
	spawnSync("perl", ["-e", "1"]).status === 0;

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const SID = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const PHONE = "00000000-0000-4000-8000-000000000001";
const LAPTOP = "00000000-0000-4000-8000-000000000002";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(test: () => boolean, ms: number, what: string) {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
		await sleep(10);
	}
}

const probeAnswer = () =>
	[
		"pane 100",
		`reg ${JSON.stringify({ pid: 102, sessionId: SID, cwd: "/work/demo", startedAt: 1, status: "busy", version: "2.1.349" })}`,
		"ps 100 1",
		"ps 102 100",
		"end",
		"",
	].join("\n");

let home: string;
let env: Record<string, string>;
let terminalId: string;
let caller: ReturnType<typeof appRouter.createCaller>;
let caller2: ReturnType<typeof appRouter.createCaller>;
let confirm: () => unknown;
let approvals: ApprovalService;
let hub: EventHub;
let db: ReturnType<typeof openDb>;
let ctx: Context;
const terminalEvents = new Set<(event: SpoolEvent) => void>();
const cleanup: (() => unknown)[] = [];
let counter = 0;

interface HookRun {
	out: Promise<{ code: number | null; stdout: string; ms: number }>;
}
/** The real neo-approve.sh with this hook input; neo answers within `wait` seconds or the hook falls through. */
function runHook(input: Record<string, unknown>, wait = 20): HookRun {
	const started = Date.now();
	const child = spawn("/bin/sh", [hook], {
		env: { ...env, NEO_APPROVE_WAIT: String(wait) },
	});
	let stdout = "";
	child.stdout.on("data", (d) => {
		stdout += d;
	});
	child.stderr.on("data", () => {});
	child.stdin.on("error", () => {});
	child.stdin.end(JSON.stringify(input));
	return {
		out: new Promise((resolve) =>
			child.on("close", (code) =>
				resolve({ code, stdout, ms: Date.now() - started }),
			),
		),
	};
}
const decision = (run: { stdout: string }) =>
	JSON.parse(run.stdout).hookSpecificOutput;

function bash(command = "echo hi", extra: Record<string, unknown> = {}) {
	counter += 1;
	return {
		hook_event_name: "PermissionRequest",
		session_id: SID,
		cwd: "/work/demo",
		tool_name: "Bash",
		tool_use_id: `toolu_${counter}`,
		tool_input: { command },
		permission_mode: "default",
		permission_suggestions: [],
		...extra,
	};
}
const questions = [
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
		question: "Which parts?",
		header: "Parts",
		multiSelect: true,
		options: [
			{ label: "a", description: "" },
			{ label: "b", description: "" },
		],
	},
];

const pending = () =>
	approvals
		.message(terminalId, "x")
		.requests.filter((r) => r.state === "pending");
/** The id of the next pending card that is not one of `known`. */
async function nextCard(known: string[] = []) {
	await until(
		() => pending().some((r) => !known.includes(r.id)),
		15_000,
		"a pending card",
	);
	return pending().find((r) => !known.includes(r.id));
}

/** Answers; where the server asks for the second factor, confirms and answers again (the dialog of the web does the same). */
async function answer(
	who: typeof caller,
	input: Parameters<typeof caller.terminal.claude.approvals.answer>[0],
	confirmWith: () => unknown = confirm,
) {
	try {
		return await who.terminal.claude.approvals.answer(input);
	} catch (cause) {
		if (!(cause instanceof Error) || cause.message !== CONFIRM_MESSAGE)
			throw cause;
		await confirmWith();
		return who.terminal.claude.approvals.answer(input);
	}
}

beforeAll(async () => {
	if (!ready) return;
	home = mkdtempSync("/tmp/cv-x-");
	env = {
		PATH: `${getentStub(home, home)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: home,
	};
	const mock = createMockTerminal(undefined, {
		env,
		keyOptions: () => "restrict,pty,port-forwarding",
	});
	const run: RunScript = (options) => {
		if (options.script === PROBE_SCRIPT)
			return Promise.resolve({ code: 0, stdout: probeAnswer(), stderr: "" });
		if (!mock.runScript) throw new Error("the mock has no runScript");
		return mock.runScript(options);
	};
	db = openDb(":memory:");
	runMigrations(db);
	const clock = { now: T0 };
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const first = await signIn(auth, PASSWORD, "127.0.0.1", "phone", false);
	const second = await signIn(auth, PASSWORD, "127.0.0.2", "laptop", false);
	if (!("session" in first) || !("session" in second))
		throw new Error("expected a session");
	const bridge = createClaudeBridge({
		db,
		now: () => clock.now,
		run: async () => ({ code: 0, stdout: "", stderr: "" }),
	});
	const sockets = join(home, "sock");
	mkdirSync(sockets, { recursive: true });
	const local = new Set<(event: SpoolEvent) => void>();
	let eventHub: EventHub | undefined;
	approvals = new ApprovalService({
		run,
		driverTarget: () => undefined,
		link: {
			acquire: (target) => eventHub?.acquire(target) ?? (() => {}),
			transport: (target) => eventHub?.transport(target) ?? "off",
			pluginTrusted: () => true,
		},
		hookEvents: (target, cb) => {
			const off = eventHub?.subscribe(target, cb);
			terminalEvents.add(cb);
			local.add(cb);
			return () => {
				off?.();
				terminalEvents.delete(cb);
			};
		},
		socketDir: join(home, "approve"),
		sendWindow: {
			isOpen: (o, t) => bridge.arms.armedUntil(o, t) !== null,
			open: (o, t) => {
				bridge.arms.arm(o, t);
			},
			until: (o, t) => bridge.arms.armedUntil(o, t),
		},
		sessionName: () => "build",
		terminalEnded: () => false,
		audit: (row) =>
			writeAudit(db, clock.now, {
				actor: row.actor ?? "system",
				action: row.action,
				target: row.target,
				...(row.ip !== undefined ? { ip: row.ip } : {}),
				detail: row.detail,
			}),
		auditKey: () => Buffer.from("k".repeat(32)),
		clock: () => clock.now,
	});
	hub = new EventHub({
		driver: () => mock,
		socketDir: join(home, "events"),
		forwards: async (target) => [
			{ name: "approve" as const, localSocket: await approvals.listen(target) },
		],
	});
	eventHub = hub;
	const host = createHost({ NEO_HOST: "mock" });
	const registry = new TerminalRegistry({
		db,
		driver: host.terminal,
		user: "neo",
		clock: () => clock.now,
		timers: { setInterval: () => 0, clearInterval: () => {} },
	});
	const claudeView = new ClaudeViewService({
		driver: () => ({ ...host.terminal, runScript: run }) as never,
	});
	const csrf = createCsrf(db, T0);
	const contextOf = (s: typeof first.session) =>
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
	ctx = contextOf(first.session);
	caller = appRouter.createCaller(ctx);
	caller2 = appRouter.createCaller(contextOf(second.session));
	confirm = () => auth.confirm(first.session, PASSWORD, undefined, "10.0.0.5");
	cleanup.push(
		() => approvals.stop(),
		() => hub.stop(),
		() => claudeView.stop(),
		() => rmSync(home, { recursive: true, force: true }),
	);
	terminalId = (await caller.terminal.sessions.create({ target: "host" })).id;
	await confirm();
	await caller.terminal.claude.approvals.arm({ id: terminalId });
	const sock = join(home, ".local/state/neo/claude/approve.sock");
	await until(
		() =>
			hub.transport("host") === "socket" &&
			spawnSync("test", ["-S", sock]).status === 0,
		30_000,
		"the approve forward",
	);
}, 60_000);

afterAll(async () => {
	for (const fn of cleanup.splice(0)) await fn();
});

describe.skipIf(!ready)("approvals end to end (fakes)", () => {
	it("Bash approve and deny through the hook", async () => {
		const allow = runHook(bash("echo SECRETCMD"));
		const card = await nextCard();
		expect(card).toMatchObject({ class: "critical", tool: "Bash" });
		// a critical card needs a fresh confirmation: without it the tap is refused and the hook still waits
		await expect(
			caller.terminal.claude.approvals.answer({
				id: terminalId,
				request: card?.id ?? "",
				verdict: "allow",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN", message: CONFIRM_MESSAGE });
		await sleep(300);
		expect(pending()).toHaveLength(1);
		await answer(caller, {
			id: terminalId,
			request: card?.id ?? "",
			verdict: "allow",
			deviceId: PHONE,
			deviceLabel: "Phone",
		});
		const allowed = await allow.out;
		expect(allowed.code).toBe(0);
		expect(decision(allowed).decision).toEqual({ behavior: "allow" });

		const deny = runHook(bash("echo again"));
		const second = await nextCard([card?.id ?? ""]);
		await answer(caller, {
			id: terminalId,
			request: second?.id ?? "",
			verdict: "deny",
			message: "SECRETREASON",
		});
		expect(decision(await deny.out).decision).toEqual({
			behavior: "deny",
			message: "SECRETREASON",
		});
	});

	it("Always is scoped to the session", async () => {
		const suggestion = {
			type: "addRules",
			rules: [{ toolName: "Bash", ruleContent: "npm test" }],
			behavior: "allow",
			destination: "localSettings",
		};
		const run = runHook(
			bash("npm test", { permission_suggestions: [suggestion] }),
		);
		const card = await nextCard();
		expect(card?.suggestions).toMatchObject([{ index: 0, type: "addRules" }]);
		await answer(caller, {
			id: terminalId,
			request: card?.id ?? "",
			verdict: "allow",
			alwaysIndex: 0,
		});
		const out = decision(await run.out);
		expect(out.decision.updatedPermissions).toEqual([
			{ ...suggestion, destination: "session" },
		]);
	});

	it("a mode change by Always: bypassPermissions and acceptEdits each need a fresh confirmation, only bypass carries confirmBypass", async () => {
		const modes = [
			{ type: "setMode", mode: "acceptEdits", destination: "session" },
			{ type: "setMode", mode: "bypassPermissions", destination: "session" },
		];
		for (const [index, mode] of [
			"acceptEdits",
			"bypassPermissions",
		].entries()) {
			const run = runHook(bash("echo mode", { permission_suggestions: modes }));
			const card = await nextCard();
			await expect(
				caller.terminal.claude.approvals.answer({
					id: terminalId,
					request: card?.id ?? "",
					verdict: "allow",
					alwaysIndex: index,
				}),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			await sleep(200);
			expect(pending()).toHaveLength(1);
			await answer(caller, {
				id: terminalId,
				request: card?.id ?? "",
				verdict: "allow",
				alwaysIndex: index,
			});
			expect(decision(await run.out).decision.updatedPermissions).toEqual([
				{ type: "setMode", mode, destination: "session" },
			]);
		}
	});

	it("AskUserQuestion single, multi and Other, through PreToolUse and through PermissionRequest", async () => {
		const asked = (event: "PreToolUse" | "PermissionRequest") => {
			counter += 1;
			return {
				hook_event_name: event,
				session_id: SID,
				cwd: "/work/demo",
				tool_name: "AskUserQuestion",
				tool_use_id: `toolu_${counter}`,
				tool_input: { questions },
				permission_mode: "default",
			};
		};
		const answers = {
			"Which database?": "SECRETANSWER",
			"Which parts?": "a, b",
		};
		const viaPre = runHook(asked("PreToolUse"));
		const card = await nextCard();
		expect(card).toMatchObject({ kind: "question" });
		await answer(caller, {
			id: terminalId,
			request: card?.id ?? "",
			verdict: "allow",
			answers,
		});
		const pre = decision(await viaPre.out);
		expect(pre).toMatchObject({
			hookEventName: "PreToolUse",
			permissionDecision: "allow",
		});
		expect(pre.updatedInput.answers).toEqual(answers);
		const viaPermission = runHook(asked("PermissionRequest"));
		const next = await nextCard([card?.id ?? ""]);
		await answer(caller, {
			id: terminalId,
			request: next?.id ?? "",
			verdict: "allow",
			answers,
		});
		expect(
			decision(await viaPermission.out).decision.updatedInput.answers,
		).toEqual(answers);
	});

	it("ExitPlanMode approve keeps the input and adds no permissions; revise denies with feedback", async () => {
		const plan = (): Record<string, unknown> => {
			counter += 1;
			return {
				hook_event_name: "PermissionRequest",
				session_id: SID,
				cwd: "/work/demo",
				tool_name: "ExitPlanMode",
				tool_use_id: `toolu_${counter}`,
				tool_input: { plan: "# SECRETPLAN\n\n1. do it" },
				permission_mode: "plan",
				permission_suggestions: [
					{ type: "setMode", mode: "acceptEdits", destination: "session" },
				],
			};
		};
		const approve = runHook(plan());
		const card = await nextCard();
		expect(card).toMatchObject({ kind: "plan" });
		await answer(caller, {
			id: terminalId,
			request: card?.id ?? "",
			verdict: "allow",
		});
		const out = decision(await approve.out).decision;
		expect(out.behavior).toBe("allow");
		expect(out.updatedInput).toEqual({ plan: "# SECRETPLAN\n\n1. do it" });
		expect(out.updatedPermissions).toBeUndefined();
		const revise = runHook(plan());
		const next = await nextCard([card?.id ?? ""]);
		await answer(caller, {
			id: terminalId,
			request: next?.id ?? "",
			verdict: "deny",
			message: "smaller steps",
		});
		expect(decision(await revise.out).decision).toEqual({
			behavior: "deny",
			message: "smaller steps",
		});
	});

	it("an MCP form is accepted with typed content", async () => {
		counter += 1;
		const run = runHook({
			hook_event_name: "Elicitation",
			session_id: SID,
			cwd: "/work/demo",
			mcp_server_name: "demo",
			message: "Which name?",
			mode: "form",
			requested_schema: {
				type: "object",
				properties: { name: { type: "string" }, count: { type: "number" } },
				required: ["name"],
			},
		});
		const card = await nextCard();
		expect(card).toMatchObject({ kind: "form" });
		await answer(caller, {
			id: terminalId,
			request: card?.id ?? "",
			verdict: "allow",
			content: { name: "neo", count: 3 },
		});
		expect(decision(await run.out)).toEqual({
			hookEventName: "Elicitation",
			action: "accept",
			content: { name: "neo", count: 3 },
		});
	});

	it("a double tap from two devices answers once", async () => {
		const run = runHook(bash("echo double"));
		const card = await nextCard();
		await confirm();
		const base = {
			id: terminalId,
			request: card?.id ?? "",
			verdict: "allow" as const,
		};
		await caller.terminal.claude.approvals.answer({
			...base,
			deviceId: PHONE,
			deviceLabel: "Phone",
		});
		await expect(
			caller2.terminal.claude.approvals.answer({
				...base,
				verdict: "deny",
				deviceId: LAPTOP,
				deviceLabel: "Laptop",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Already answered on Phone"),
		});
		expect(decision(await run.out).decision).toEqual({ behavior: "allow" });
	});

	it("answered in the terminal first: the hook falls through and a late tap is refused", async () => {
		const input = bash("echo terminal");
		const run = runHook(input);
		const card = await nextCard();
		for (const cb of terminalEvents)
			cb({
				at: Date.now(),
				event: "PostToolUse",
				session: SID,
				toolUse: input.tool_use_id,
			} as SpoolEvent);
		const out = await run.out;
		expect(out.code).toBe(0);
		expect(out.stdout).toBe("");
		await confirm();
		await expect(
			caller.terminal.claude.approvals.answer({
				id: terminalId,
				request: card?.id ?? "",
				verdict: "allow",
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "This dialog was answered in the terminal.",
		});
	});

	it("an unarmed session never reaches neo and the hook returns at once", async () => {
		const before = approvals.message(terminalId, "x").requests.length;
		const out = await runHook(bash("echo nobody", { session_id: OTHER })).out;
		expect(out.code).toBe(0);
		expect(out.stdout).toBe("");
		expect(out.ms).toBeLessThan(500);
		await sleep(200);
		expect(approvals.message(terminalId, "x").requests.length).toBe(before);
	});

	it("the audit log of the whole run holds no command, path, answer, message or plan", async () => {
		const rows = db.select().from(auditTable).all();
		const approvalRows = rows.filter((r) =>
			r.action.startsWith("claude.approv"),
		);
		expect(approvalRows.length).toBeGreaterThan(5);
		const text = JSON.stringify(rows);
		for (const secret of [
			"SECRETCMD",
			"SECRETREASON",
			"SECRETANSWER",
			"SECRETPLAN",
			"smaller steps",
			"/work/demo",
			"echo ",
			"npm test",
		])
			expect(text).not.toContain(secret);
		// every answer row has an HMAC of the tool input
		expect(
			approvalRows
				.filter((r) => r.action === "claude.approve")
				.every((r) =>
					/^[0-9a-f]{16}$/.test(String((r.detail as { hash?: string }).hash)),
				),
		).toBe(true);
	});

	it("neo stopped mid-request: the hook prints nothing and exits 0 within 2 s", async () => {
		const run = runHook(bash("echo stopping"), 60);
		await nextCard();
		const stopped = Date.now();
		await approvals.stop();
		const out = await run.out;
		expect(out.code).toBe(0);
		expect(out.stdout).toBe("");
		expect(Date.now() - stopped).toBeLessThan(2_000);
	});
});
