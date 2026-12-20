import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getentStub } from "./getent-stub.js";
import {
	combineStatus,
	foldHookStates,
	HOOK_EVENTS,
	type HookLiveState,
	inboxMessage,
	inNeoServer,
	parseSpoolLine,
	reduceHookState,
	type SpoolEvent,
} from "./spool.js";

const dir = dirname(fileURLToPath(import.meta.url));
const SID = "11111111-1111-4111-8111-111111111111";
const SID2 = "22222222-2222-4222-8222-222222222222";

type Hook = {
	type: string;
	command?: string;
	async?: boolean;
	asyncRewake?: boolean;
	timeout?: number;
};
const hooksFile = JSON.parse(
	readFileSync(join(dir, "hooks", "hooks.json"), "utf8"),
) as {
	hooks: Record<string, { matcher?: string; hooks: Hook[] }[]>;
};

describe("the plugin files", () => {
	it("hooks.json subscribes TeammateIdle as an async observer of neo-event.sh only", () => {
		expect(hooksFile.hooks.TeammateIdle).toEqual([
			{
				hooks: [
					{
						type: "command",
						command: '"${CLAUDE_PLUGIN_ROOT}/hooks/neo-event.sh"',
						async: true,
						timeout: 5,
					},
				],
			},
		]);
	});

	it("has a valid minimal manifest", () => {
		const manifest = JSON.parse(
			readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8"),
		);
		expect(manifest.name).toBe("neo");
		expect(manifest.version).toMatch(/^\d+\.\d+\.\d+$/);
		expect(typeof manifest.description).toBe("string");
	});

	it("subscribes to exactly the events neo understands, plus the form event of the decision hook", () => {
		expect(Object.keys(hooksFile.hooks).sort()).toEqual(
			[...HOOK_EVENTS, "Elicitation"].sort(),
		);
	});

	it("ships the decision hook only on its three events and no waiter: every other hook is neo-event.sh, async with 5 s, SessionEnd sync with 1 s", () => {
		for (const [event, allGroups] of Object.entries(hooksFile.hooks)) {
			// the decision hooks are tested on their own (bundle.test.ts and below); here only the event hooks
			const groups = allGroups.filter(
				(g) => !g.hooks.some((h) => h.command?.includes("neo-approve")),
			);
			if (event === "Elicitation") {
				expect(groups, event).toHaveLength(0);
				continue;
			}
			expect(groups, event).toHaveLength(1);
			for (const group of groups) {
				expect(group.hooks, event).toHaveLength(1);
				for (const hook of group.hooks) {
					expect(hook.command, event).toMatch(/\/hooks\/neo-event\.sh"$/);
					if (event === "SessionEnd") {
						expect(hook.async ?? false, event).toBe(false);
						expect(hook.timeout, event).toBe(1);
					} else {
						expect(hook.async, event).toBe(true);
						expect(hook.timeout, event).toBe(5);
					}
				}
			}
		}
		const text = JSON.stringify(hooksFile);
		expect(text).not.toContain("neo-wait");
		const deciding = Object.entries(hooksFile.hooks)
			.filter(([, groups]) =>
				groups.some((g) =>
					g.hooks.some((h) => h.command?.includes("neo-approve")),
				),
			)
			.map(([event]) => event);
		expect(deciding.sort()).toEqual([
			"Elicitation",
			"PermissionRequest",
			"PreToolUse",
		]);
	});

	it("cannot hurt the session: command hooks only, background, short timeouts, no network, no decisions", () => {
		for (const [event, groups] of Object.entries(hooksFile.hooks)) {
			for (const group of groups) {
				for (const hook of group.hooks) {
					expect(hook.type, event).toBe("command");
					expect(hook.command, event).toMatch(
						/^"\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/neo-(event|wait|approve)\.sh"$/,
					);
					if (hook.command?.includes("neo-approve")) {
						// the one hook that can decide: only on the three events that open a dialog, and PreToolUse only
						// for the two structured tools; foreground, but bounded below the 600 s default
						expect([
							"PermissionRequest",
							"PreToolUse",
							"Elicitation",
						]).toContain(event);
						if (event === "PreToolUse")
							expect(group.matcher).toBe("AskUserQuestion|ExitPlanMode");
						expect(hook.async).toBeUndefined();
						expect(hook.timeout ?? 600).toBeLessThanOrEqual(960); // 15 minutes of waiting plus margin
						continue;
					}
					const background = hook.async === true || hook.asyncRewake === true;
					// SessionEnd has a 1.5 s budget and no async: its hook is one append and a 1 s timeout
					if (event !== "SessionEnd") expect(background, event).toBe(true);
					if (hook.command?.includes("neo-event"))
						expect(hook.timeout ?? 600, event).toBeLessThanOrEqual(5);
				}
			}
		}
		// waking an idle session with a system reminder is not wanted now, so the
		// asyncRewake waiter (hooks/neo-wait.sh, tested below) is parked and not subscribed
		const rewake = Object.entries(hooksFile.hooks).flatMap(([event, groups]) =>
			groups.flatMap((g) =>
				g.hooks.filter((h) => h.asyncRewake).map(() => event),
			),
		);
		expect(rewake).toEqual([]);
	});

	it("ships executable scripts", () => {
		for (const name of ["neo-event.sh", "neo-wait.sh", "neo-approve.sh"]) {
			expect(statSync(join(dir, "hooks", name)).mode & 0o111).not.toBe(0);
		}
	});
});

// ---- the scripts, run for real with sh ----------------------------------------------------------------------------------

const hasJq = spawnSync("jq", ["--version"]).status === 0;
let home: string;
let state: string;

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "cwv-plugin-"));
	state = join(home, ".local/state/neo/claude");
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function which(name: string): string {
	for (const d of ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]) {
		if (existsSync(join(d, name))) return join(d, name);
	}
	throw new Error(`no ${name}`);
}

/** A PATH that holds the tools of the script and no jq. */
function pathWithoutJq(): string {
	const bin = join(home, "bin");
	mkdirSync(bin);
	for (const tool of [
		"wc",
		"cat",
		"date",
		"head",
		"sed",
		"mkdir",
		"sleep",
		"rm",
		"mv",
		"kill",
		"grep",
	]) {
		symlinkSync(which(tool), join(bin, tool));
	}
	return bin;
}

function run(
	script: string,
	input: string,
	env: Record<string, string> = {},
	path?: string,
) {
	return spawnSync("/bin/sh", [join(dir, "hooks", script)], {
		input,
		encoding: "utf8",
		env: {
			// the hook finds its state folder through the passwd entry: a home of the test's own, as the tests' HOME says
			PATH: `${getentStub(home, env.HOME ?? home)}:${path ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin"}`,
			HOME: home,
			...env,
		},
		timeout: 20_000,
	});
}

const spoolLines = () =>
	existsSync(join(state, "events.jsonl"))
		? readFileSync(join(state, "events.jsonl"), "utf8")
				.split("\n")
				.filter(Boolean)
		: [];

const postToolUse = JSON.stringify({
	session_id: SID,
	transcript_path: "/home/dev/.claude/projects/-work-demo/x.jsonl",
	cwd: "/work/demo",
	permission_mode: "default",
	hook_event_name: "PostToolUse",
	tool_name: "Bash",
	tool_input: { command: "echo SECRET-COMMAND-TEXT" },
	tool_response: { stdout: "SECRET-OUTPUT-TEXT", stderr: "" },
	tool_use_id: "toolu_01ABC",
	duration_ms: 12,
});

/** A failed tool whose error is text, as a code word, as a code word followed by more lines, and as a plain message. */
const failure = (error: string) =>
	JSON.stringify({
		session_id: SID,
		cwd: "/work/demo",
		hook_event_name: "PostToolUseFailure",
		tool_name: "Bash",
		tool_use_id: "toolu_01ABC",
		error,
	});

describe.skipIf(!hasJq)("neo-event.sh with jq", () => {
	it("keeps only a code word of an error: an error text, one line or several, never leaves the script", () => {
		const text = "command failed\nSECRET-ERROR-LINE-2\n/home/dev/secret/path";
		// the code word followed by more lines must not pass either (the lines of a text are not the whole string)
		const cases = [text, "rate_limit\nSECRET-ERROR-LINE-2", "Rate Limit!"];
		for (const error of cases) {
			rmSync(state, { recursive: true, force: true });
			const r = run("neo-event.sh", failure(error));
			expect(r.status).toBe(0);
			const lines = spoolLines();
			expect(lines).toHaveLength(1);
			expect(lines[0]).not.toContain("SECRET");
			expect(lines[0]).not.toContain("command failed");
			expect(JSON.parse(lines[0] as string)).not.toHaveProperty("error");
		}
		rmSync(state, { recursive: true, force: true });
		run("neo-event.sh", failure("rate_limit"));
		expect(JSON.parse(spoolLines()[0] as string)).toMatchObject({
			event: "PostToolUseFailure",
			error: "rate_limit",
		});
	});

	it("appends one metadata-only line and copies no content", () => {
		const r = run("neo-event.sh", postToolUse, {
			TMUX_PANE: "%3",
			TMUX: "/tmp/tmux-1000/neo,4242,0",
		});
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("");
		expect(r.stderr).toBe("");
		const lines = spoolLines();
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("SECRET");
		const event = parseSpoolLine(lines[0] as string);
		expect(event).toMatchObject({
			event: "PostToolUse",
			session: SID,
			tool: "Bash",
			toolUse: "toolu_01ABC",
			durationMs: 12,
			pane: "%3",
			cwd: "/work/demo",
		});
		expect(event?.degraded).toBeUndefined();
	});

	it("keeps only the lengths of prompts and Claude's text", () => {
		const prompt = JSON.stringify({
			session_id: SID,
			hook_event_name: "UserPromptSubmit",
			prompt: "my private prompt text",
			prompt_id: "p-1",
		});
		const stop = JSON.stringify({
			session_id: SID,
			hook_event_name: "Stop",
			last_assistant_message: "private answer",
			stop_hook_active: false,
			background_tasks: [{ id: "1", type: "shell", status: "running" }],
			session_crons: [],
		});
		run("neo-event.sh", prompt);
		run("neo-event.sh", stop);
		const [a, b] = spoolLines();
		expect(a).not.toContain("private");
		expect(b).not.toContain("private");
		expect(JSON.parse(a as string)).toMatchObject({
			event: "UserPromptSubmit",
			promptChars: 22,
		});
		expect(parseSpoolLine(b as string)).toMatchObject({
			event: "Stop",
			background: 1,
			crons: 0,
		});
	});

	it("keeps the permission mode of an event", () => {
		expect(
			parseSpoolLine(
				JSON.stringify({
					v: 1,
					at: 1,
					event: "UserPromptSubmit",
					session: SID,
					mode: "acceptEdits",
				}),
			),
		).toMatchObject({ event: "UserPromptSubmit", mode: "acceptEdits" });
	});

	it("never fails and never prints, whatever the input is", () => {
		for (const input of [
			"",
			"not json at all",
			"[1,2,3]",
			'{"hook_event_name":"Stop"',
			"\u0000\u0001",
		]) {
			const r = run("neo-event.sh", input);
			expect(r.status).toBe(0);
			expect(r.stdout).toBe("");
			expect(r.stderr).toBe("");
		}
		for (const line of spoolLines())
			expect(() => JSON.parse(line)).not.toThrow();
	});
});

describe.skipIf(!hasJq)("neo-event.sh state folder", () => {
	it("writes under $HOME/.local/state/neo/claude whatever XDG_STATE_HOME says", () => {
		const xdg = join(home, "xdg");
		const r = spawnSync("/bin/sh", [join(dir, "hooks", "neo-event.sh")], {
			input: postToolUse,
			encoding: "utf8",
			env: {
				PATH: `${getentStub(home, home)}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`,
				HOME: home,
				XDG_STATE_HOME: xdg,
			},
			timeout: 20_000,
		});
		expect(r.status).toBe(0);
		expect(existsSync(join(home, ".local/state/neo/claude/events.jsonl"))).toBe(
			true,
		);
		expect(existsSync(xdg)).toBe(false);
	});
});

const teammateIdle = JSON.stringify({
	session_id: SID,
	hook_event_name: "TeammateIdle",
	teammate_name: "scout",
	team_name: "m3t",
	agent_id: "scout1",
});
const taskCompleted = JSON.stringify({
	session_id: SID,
	hook_event_name: "TaskCompleted",
	task_id: "3",
	task_subject: "SECRET-SUBJECT",
	task_description: "SECRET-DESC",
	teammate_name: "scout",
	team_name: "m3t",
});

describe.skipIf(!hasJq)("neo-event.sh with jq: teams", () => {
	it("TeammateIdle is observed, never decided", () => {
		const r = run("neo-event.sh", teammateIdle);
		expect(r.status).toBe(0);
		expect(r.stdout).toBe("");
		expect(r.stderr).toBe("");
		const lines = spoolLines();
		expect(lines).toHaveLength(1);
		expect(parseSpoolLine(lines[0] as string)).toMatchObject({
			event: "TeammateIdle",
			session: SID,
			teammate: "scout",
			team: "m3t",
			agent: "scout1",
		});
	});

	it("task subjects and descriptions never reach the spool", () => {
		run("neo-event.sh", taskCompleted);
		const lines = spoolLines();
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("SECRET");
		expect(parseSpoolLine(lines[0] as string)).toMatchObject({
			event: "TaskCompleted",
			task: "3",
			teammate: "scout",
		});
	});
});

describe("neo-event.sh without jq: teams", () => {
	it("names the teammate, the team and the task id, and never the task text", () => {
		const path = pathWithoutJq();
		run("neo-event.sh", teammateIdle, {}, path);
		run("neo-event.sh", taskCompleted, {}, path);
		const lines = spoolLines();
		expect(lines).toHaveLength(2);
		for (const line of lines) expect(line).not.toContain("SECRET");
		expect(lines.map((l) => parseSpoolLine(l))).toMatchObject([
			{ event: "TeammateIdle", teammate: "scout", team: "m3t", degraded: true },
			{ event: "TaskCompleted", task: "3", teammate: "scout", degraded: true },
		]);
	});
});

describe("neo-event.sh without jq", () => {
	it("keeps only a code word of an error: an error text, one line or several, never leaves the script", () => {
		const path = pathWithoutJq();
		const text = "command failed\nSECRET-ERROR-LINE-2\n/home/dev/secret/path";
		for (const error of [
			text,
			"rate_limit\nSECRET-ERROR-LINE-2",
			"Rate Limit!",
		]) {
			rmSync(state, { recursive: true, force: true });
			const r = run("neo-event.sh", failure(error), {}, path);
			expect(r.status).toBe(0);
			const lines = spoolLines();
			expect(lines).toHaveLength(1);
			expect(lines[0]).not.toContain("SECRET");
			expect(lines[0]).not.toContain("command failed");
			expect(JSON.parse(lines[0] as string)).not.toHaveProperty("error");
		}
		rmSync(state, { recursive: true, force: true });
		run("neo-event.sh", failure("rate_limit"), {}, path);
		expect(JSON.parse(spoolLines()[0] as string)).toMatchObject({
			event: "PostToolUseFailure",
			error: "rate_limit",
			degraded: true,
		});
	});

	it("falls back to the event name and the session id, marked degraded", () => {
		const r = run(
			"neo-event.sh",
			postToolUse,
			{ TMUX_PANE: "%3" },
			pathWithoutJq(),
		);
		expect(r.status).toBe(0);
		const lines = spoolLines();
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("SECRET");
		expect(parseSpoolLine(lines[0] as string)).toEqual(
			expect.objectContaining({
				event: "PostToolUse",
				session: SID,
				pane: "%3",
				degraded: true,
			}),
		);
	});

	it("sends the trigger of a compaction as well: a manual /compact ends idle without jq too", () => {
		const path = pathWithoutJq();
		for (const event of ["PreCompact", "PostCompact"])
			run(
				"neo-event.sh",
				JSON.stringify({
					session_id: SID,
					hook_event_name: event,
					trigger: "manual",
					custom_instructions: "",
				}),
				{},
				path,
			);
		const events = spoolLines().map((l) => parseSpoolLine(l));
		expect(events).toMatchObject([
			{ event: "PreCompact", trigger: "manual", degraded: true },
			{ event: "PostCompact", trigger: "manual", degraded: true },
		]);
		let state: HookLiveState | undefined;
		for (const e of events) if (e) state = reduceHookState(state, e);
		expect(state?.status).toBe("idle");
	});

	it("writes nothing for input it cannot read, and still exits 0", () => {
		const r = run("neo-event.sh", "garbage", {}, pathWithoutJq());
		expect(r.status).toBe(0);
		expect(spoolLines()).toEqual([]);
	});
});

// ---- no free text leaves the script: every event kind, every field, with and without jq ----------------------------------

/** A text with quotes, a backslash, a tab, a slash path and several lines: whatever of it comes out is a leak. */
const HOSTILE =
	'SECRET "quoted" it\'s\nSECRET-LINE-2 \\ \\" {"error":"rate_limit"}\t/etc/SECRET-PATH\nrate_limit';

/** Every string the script reads from an event, the way Claude Code names it. The session id and the event name are tested apart. */
const TEXT_FIELDS = [
	"cwd",
	"transcript_path",
	"agent_transcript_path",
	"permission_mode",
	"source",
	"reason",
	"trigger",
	"notification_type",
	"error",
	"agent_id",
	"agent_type",
	"tool_name",
	"tool_use_id",
	"prompt_id",
	"task_id",
	"teammate_name",
	"team_name",
] as const;
/** Fields that carry content: they must never come out whatever they hold. */
const CONTENT = {
	prompt: HOSTILE,
	last_assistant_message: HOSTILE,
	task_subject: HOSTILE,
	task_description: HOSTILE,
	message: HOSTILE,
	tool_input: {
		command: HOSTILE,
		error: HOSTILE,
		reason: HOSTILE,
		task_id: HOSTILE,
	},
	tool_response: { stdout: HOSTILE, error: HOSTILE },
};

/** The same fields with values of the shapes the script accepts. */
const GOOD = {
	cwd: "/work/demo",
	transcript_path: "/home/dev/.claude/projects/-work-demo/x.jsonl",
	agent_transcript_path: "/home/dev/.claude/projects/-work-demo/a.jsonl",
	permission_mode: "acceptEdits",
	source: "startup",
	reason: "prompt_input_exit",
	trigger: "manual",
	notification_type: "permission_prompt",
	error: "rate_limit",
	agent_id: "agent-1",
	agent_type: "plugin-dev:agent-creator",
	tool_name: "mcp__server__tool",
	tool_use_id: "toolu_01ABC",
	prompt_id: "p-1",
	task_id: "3",
	teammate_name: "scout",
	team_name: "m3t",
};

const eventOf = (kind: string, fields: Record<string, unknown>) =>
	JSON.stringify({
		hook_event_name: kind,
		session_id: SID,
		...fields,
		stop_hook_active: true,
		duration_ms: 12,
		background_tasks: [1, 2],
	});

/** What each way of running the script must carry for the good values (without jq only the words neo's state machine reads). */
const KEPT_WITH_JQ = {
	cwd: "/work/demo",
	transcript: "/home/dev/.claude/projects/-work-demo/x.jsonl",
	agentTranscript: "/home/dev/.claude/projects/-work-demo/a.jsonl",
	mode: "acceptEdits",
	source: "startup",
	reason: "prompt_input_exit",
	trigger: "manual",
	notification: "permission_prompt",
	error: "rate_limit",
	agent: "agent-1",
	agentType: "plugin-dev:agent-creator",
	tool: "mcp__server__tool",
	toolUse: "toolu_01ABC",
	promptId: "p-1",
	task: "3",
	teammate: "scout",
	team: "m3t",
	durationMs: 12,
	stopActive: true,
	background: 2,
};
const KEPT_WITHOUT_JQ = {
	source: "startup",
	reason: "prompt_input_exit",
	trigger: "manual",
	notification: "permission_prompt",
	error: "rate_limit",
	agent: "agent-1",
	tool: "mcp__server__tool",
	task: "3",
	teammate: "scout",
	team: "m3t",
	degraded: true,
};

describe.each(
	[
		{ name: "with jq", jq: true },
		{ name: "without jq", jq: false },
	].filter((c) => !c.jq || hasJq),
)("neo-event.sh $name: no free text leaves", ({ jq }) => {
	let noJqPath: string | undefined;
	beforeEach(() => {
		noJqPath = undefined;
	});
	const runIt = (input: string, env: Record<string, string> = {}) => {
		if (!jq && noJqPath === undefined) noJqPath = pathWithoutJq();
		return run("neo-event.sh", input, env, jq ? undefined : noJqPath);
	};
	const only = () => {
		const lines = spoolLines();
		expect(lines).toHaveLength(1);
		return lines[0] as string;
	};

	it.each([...HOOK_EVENTS])(
		"%s: a multi-line text with quotes in every text field, and in the content, comes out nowhere",
		(kind) => {
			const hostile = Object.fromEntries(TEXT_FIELDS.map((k) => [k, HOSTILE]));
			const r = runIt(eventOf(kind, { ...hostile, ...CONTENT }), {
				TMUX_PANE: HOSTILE,
				TMUX: HOSTILE,
			});
			expect(r.status).toBe(0);
			expect(r.stdout + r.stderr).toBe("");
			const line = only();
			expect(line).not.toContain("SECRET");
			expect(line).not.toContain("quoted");
			// the line is still a record the server takes, and no field holds a text
			const parsed = parseSpoolLine(line);
			expect(parsed).toMatchObject({ event: kind, session: SID });
			for (const [key, value] of Object.entries(JSON.parse(line))) {
				if (typeof value === "string")
					expect(value, key).not.toMatch(/[\n"\\]/);
			}
		},
	);

	it.each([...HOOK_EVENTS])(
		"%s: the words and ids of the right shape still come out",
		(kind) => {
			runIt(eventOf(kind, { ...GOOD, ...CONTENT }), { TMUX_PANE: "%3" });
			const line = only();
			expect(line).not.toContain("SECRET");
			expect(JSON.parse(line)).toMatchObject({
				event: kind,
				session: SID,
				pane: "%3",
				...(jq ? KEPT_WITH_JQ : KEPT_WITHOUT_JQ),
			});
		},
	);

	it("a sentence of the reason, as a PermissionDenied carries it, is dropped", () => {
		runIt(
			eventOf("PermissionDenied", {
				tool_name: "Bash",
				reason:
					"Auto mode could not evaluate this action and is blocking it for safety",
			}),
		);
		const parsed = JSON.parse(only());
		expect(parsed).toMatchObject({ event: "PermissionDenied", tool: "Bash" });
		expect(parsed).not.toHaveProperty("reason");
	});

	it("an event whose name or session id is not of its shape makes no line at all", () => {
		runIt(
			JSON.stringify({
				hook_event_name: HOSTILE,
				session_id: SID,
				tool_name: "Bash",
			}),
		);
		runIt(
			JSON.stringify({
				hook_event_name: "Stop",
				session_id: HOSTILE,
				tool_name: "Bash",
			}),
		);
		expect(spoolLines()).toEqual([]);
	});
});

describe("neo-event.sh bounds and permissions", () => {
	it("stops writing at 1 MiB (neo not reading) and exits 0", () => {
		mkdirSync(state, { recursive: true });
		writeFileSync(join(state, "events.jsonl"), "x".repeat(1_048_577));
		const r = run("neo-event.sh", postToolUse);
		expect(r.status).toBe(0);
		expect(readFileSync(join(state, "events.jsonl"), "utf8")).toHaveLength(
			1_048_577,
		);
	});

	it("creates its state directory and file private to the user", () => {
		run(
			"neo-event.sh",
			JSON.stringify({ session_id: SID, hook_event_name: "Stop" }),
		);
		expect(statSync(state).mode & 0o077).toBe(0);
		expect(statSync(join(state, "events.jsonl")).mode & 0o077).toBe(0);
	});

	it("survives an unwritable state directory", () => {
		const r = run("neo-event.sh", postToolUse, {
			HOME: "/proc/neo-does-not-exist",
		});
		expect(r.status).toBe(0);
		expect(r.stderr).toBe("");
	});
});

describe("neo-wait.sh (the asyncRewake waiter)", () => {
	const stopInput = JSON.stringify({
		session_id: SID,
		hook_event_name: "Stop",
	});
	const inboxDir = () => join(state, "inbox", SID);

	it("exits 2 with the message on stderr when one is waiting, and consumes it", () => {
		mkdirSync(inboxDir(), { recursive: true });
		writeFileSync(
			join(inboxDir(), "m1.msg"),
			"Please look at the failing test.\n",
		);
		const r = run("neo-wait.sh", stopInput, { NEO_WAIT_SECONDS: "3" });
		expect(r.status).toBe(2);
		expect(r.stderr).toBe("Please look at the failing test.\n");
		expect(existsSync(join(inboxDir(), "m1.msg"))).toBe(false);
		expect(existsSync(join(inboxDir(), "m1.msg.taken"))).toBe(false);
		expect(existsSync(join(inboxDir(), ".waiter"))).toBe(false);
	});

	it("exits 0 quietly when nothing arrives", () => {
		const r = run("neo-wait.sh", stopInput, { NEO_WAIT_SECONDS: "1" });
		expect(r.status).toBe(0);
		expect(r.stderr).toBe("");
		expect(existsSync(join(inboxDir(), ".waiter"))).toBe(false);
	});

	it("delivers at most 10,000 characters", () => {
		mkdirSync(inboxDir(), { recursive: true });
		writeFileSync(join(inboxDir(), "big.msg"), "a".repeat(50_000));
		const r = run("neo-wait.sh", stopInput, { NEO_WAIT_SECONDS: "3" });
		expect(r.status).toBe(2);
		expect(r.stderr).toHaveLength(10_000);
	});

	it("refuses a session id that is not a UUID (it becomes a path) and exits 0", () => {
		const r = run(
			"neo-wait.sh",
			JSON.stringify({ session_id: "../../etc", hook_event_name: "Stop" }),
			{ NEO_WAIT_SECONDS: "1" },
		);
		expect(r.status).toBe(0);
		expect(existsSync(join(state, "inbox"))).toBe(false);
	});

	it("lets only one waiter run per session", () => {
		mkdirSync(join(inboxDir(), ".waiter"), { recursive: true });
		writeFileSync(join(inboxDir(), ".waiter", "pid"), String(process.pid)); // a live pid: the test process
		writeFileSync(join(inboxDir(), "m1.msg"), "should stay");
		const r = run("neo-wait.sh", stopInput, { NEO_WAIT_SECONDS: "2" });
		expect(r.status).toBe(0);
		expect(existsSync(join(inboxDir(), "m1.msg"))).toBe(true);
	});

	it("takes over from a waiter whose process is gone", () => {
		mkdirSync(join(inboxDir(), ".waiter"), { recursive: true });
		writeFileSync(join(inboxDir(), ".waiter", "pid"), "999999");
		writeFileSync(join(inboxDir(), "m1.msg"), "now");
		const r = run("neo-wait.sh", stopInput, { NEO_WAIT_SECONDS: "3" });
		expect(r.status).toBe(2);
	});
});

// ---- neo's side -------------------------------------------------------------------------------------------------------

const ev = (
	event: SpoolEvent["event"],
	at: number,
	extra: Partial<SpoolEvent> = {},
): SpoolEvent => ({ event, at, session: SID, ...extra });

describe("parseSpoolLine", () => {
	it("accepts a record of this version and rejects the rest", () => {
		expect(
			parseSpoolLine(
				JSON.stringify({ v: 1, at: 5, event: "Stop", session: SID }),
			),
		).toEqual({ event: "Stop", at: 5, session: SID });
		expect(
			parseSpoolLine(
				JSON.stringify({ v: 2, at: 5, event: "Stop", session: SID }),
			),
		).toBeNull();
		expect(
			parseSpoolLine(
				JSON.stringify({ v: 1, at: 5, event: "Nope", session: SID }),
			),
		).toBeNull();
		expect(
			parseSpoolLine(
				JSON.stringify({ v: 1, at: 5, event: "Stop", session: "../x" }),
			),
		).toBeNull();
		expect(
			parseSpoolLine(
				JSON.stringify({ v: 1, at: -1, event: "Stop", session: SID }),
			),
		).toBeNull();
		expect(parseSpoolLine("{broken")).toBeNull();
		expect(parseSpoolLine("[]")).toBeNull();
		expect(parseSpoolLine("x".repeat(9000))).toBeNull();
	});

	it("caps strings and drops fields of the wrong type", () => {
		const parsed = parseSpoolLine(
			JSON.stringify({
				v: 1,
				at: 5,
				event: "PreToolUse",
				session: SID,
				tool: "T".repeat(1000),
				durationMs: "fast",
				background: 2.5,
			}),
		);
		expect(parsed?.tool).toHaveLength(200);
		expect(parsed?.durationMs).toBeUndefined();
		expect(parsed?.background).toBeUndefined();
	});
});

describe("parseSpoolLine, words", () => {
	it("keeps the words Claude Code defines as code words only, and drops a sentence instead of shortening it", () => {
		const parsed = parseSpoolLine(
			JSON.stringify({
				v: 1,
				at: 5,
				event: "PermissionDenied",
				session: SID,
				reason: "Auto mode could not evaluate this action [rule]",
				source: "startup",
				trigger: "Manual",
				notification: "permission_prompt",
				error: "rate limit",
			}),
		);
		expect(parsed).toEqual({
			event: "PermissionDenied",
			at: 5,
			session: SID,
			source: "startup",
			notification: "permission_prompt",
		});
	});
});

describe("parseSpoolLine, teams", () => {
	const line = (extra: Record<string, unknown>) =>
		JSON.stringify({
			v: 1,
			at: 5,
			event: "TeammateIdle",
			session: SID,
			...extra,
		});

	it("keeps teammate, team and task only in their shapes", () => {
		expect(
			parseSpoolLine(
				line({ teammate: "scout", team: "session-33333333", task: "12" }),
			),
		).toMatchObject({
			teammate: "scout",
			team: "session-33333333",
			task: "12",
		});
		const bad = parseSpoolLine(
			line({ teammate: "x".repeat(300), team: "../x", task: "a b" }),
		);
		expect(bad?.teammate).toBeUndefined();
		expect(bad?.team).toBeUndefined();
		expect(bad?.task).toBeUndefined();
		expect(
			parseSpoolLine(line({ teammate: "a b", task: 5 }))?.teammate,
		).toBeUndefined();
	});

	it("TeammateIdle does not change the main state", () => {
		const states = foldHookStates([
			ev("SessionStart", 1),
			ev("UserPromptSubmit", 2),
			ev("TeammateIdle", 3, { teammate: "scout" }),
		]);
		expect(states.get(SID)?.status).toBe("busy");
		const idle = foldHookStates([ev("SessionStart", 1), ev("TeammateIdle", 3)]);
		expect(idle.get(SID)?.status).toBe("idle");
	});
});

describe("reduceHookState", () => {
	const run = (events: SpoolEvent[]): HookLiveState => {
		const states = foldHookStates(events);
		const state = states.get(SID);
		if (!state) throw new Error("no state");
		return state;
	};

	it("follows a normal turn: idle, busy while working, idle at the stop", () => {
		expect(run([ev("SessionStart", 1, { source: "startup" })]).status).toBe(
			"idle",
		);
		expect(run([ev("SessionStart", 1), ev("UserPromptSubmit", 2)]).status).toBe(
			"busy",
		);
		expect(
			run([
				ev("SessionStart", 1),
				ev("UserPromptSubmit", 2),
				ev("PreToolUse", 3, { tool: "Bash" }),
				ev("PostToolUse", 4),
				ev("Stop", 5),
			]).status,
		).toBe("idle");
	});

	it("a SessionStart after a compaction is the same conversation: a busy turn stays busy", () => {
		const turn = [ev("UserPromptSubmit", 1), ev("PreToolUse", 2)];
		expect(
			run([...turn, ev("SessionStart", 3, { source: "compact" })]).status,
		).toBe("busy");
		// the other sources start a conversation: nothing is running in it yet
		for (const source of ["startup", "resume", "clear"])
			expect(run([...turn, ev("SessionStart", 3, { source })]).status).toBe(
				"idle",
			);
		// compaction in a waiting prompt does not clear the prompt either
		expect(
			run([
				ev("PermissionRequest", 1),
				ev("SessionStart", 2, { source: "compact" }),
			]).status,
		).toBe("waiting");
	});

	it("a manual /compact in an idle session ends idle: PostCompact (manual) says so, an automatic one does not", () => {
		const manual = [
			ev("SessionStart", 1, { source: "startup" }),
			ev("PreCompact", 2, { trigger: "manual" }),
		];
		expect(run(manual).status).toBe("busy");
		expect(
			run([
				...manual,
				ev("SessionStart", 3, { source: "compact" }),
				ev("PostCompact", 4, { trigger: "manual" }),
			]).status,
		).toBe("idle");
		// the order of the two last events is not promised
		expect(
			run([
				...manual,
				ev("PostCompact", 3, { trigger: "manual" }),
				ev("SessionStart", 4, { source: "compact" }),
			]).status,
		).toBe("idle");
		// inside a turn the compaction is not its end
		expect(
			run([
				ev("UserPromptSubmit", 1),
				ev("PreCompact", 2, { trigger: "auto" }),
				ev("SessionStart", 3, { source: "compact" }),
				ev("PostCompact", 4, { trigger: "auto" }),
			]).status,
		).toBe("busy");
	});

	it("a busy state that only a compaction made does not outlive the compaction for long, whether or not PostCompact came", () => {
		const hook = (extra: Partial<HookLiveState> = {}): HookLiveState => ({
			session: SID,
			status: "busy",
			pausedForBackground: false,
			agents: [],
			lastEvent: "PreCompact",
			updatedAt: 100,
			compactingSince: 100,
			...extra,
		});
		const status = (h: HookLiveState, now: number) =>
			combineStatus({ registry: { status: "idle" }, hook: h, nowSeconds: now })
				.status;
		expect(status(hook(), 160)).toBe("busy");
		expect(status(hook(), 100 + 601)).toBe("idle");
		// work that is proved by an event of its own (the busy state has no compaction behind it) keeps the hour of the rule
		expect(
			status(
				{ ...hook({ lastEvent: "PreToolUse" }), compactingSince: undefined },
				100 + 601,
			),
		).toBe("busy");
	});

	it("an event that proves no work does not take the limit of a lost PostCompact away; the next work does", () => {
		const status = (events: SpoolEvent[], after: number) =>
			combineStatus({
				registry: { status: "idle", updatedAt: 90 },
				hook: run(events),
				nowSeconds: 100 + after,
			}).status;
		const pre = ev("PreCompact", 100, { trigger: "manual" });
		for (const later of [
			ev("SessionStart", 110, { source: "compact" }),
			ev("SubagentStop", 110, { agent: "a1" }),
			ev("TaskCompleted", 110, { task: "3" }),
			ev("SubagentStart", 110, { agent: "a1" }),
		]) {
			expect(status([pre, later], 660)).toBe("idle");
			expect(status([pre, later], 60)).toBe("busy");
		}
		// work after the compaction clears it: the turn goes on, the hour of the rule applies
		expect(status([pre, ev("PreToolUse", 110, { tool: "Bash" })], 660)).toBe(
			"busy",
		);
		// a PostCompact (automatic: the turn goes on) ends the compaction
		expect(
			status(
				[
					ev("UserPromptSubmit", 90),
					pre,
					ev("PostCompact", 120, { trigger: "auto" }),
				],
				660,
			),
		).toBe("busy");
	});

	it("is waiting from the permission request until a tool ran or was denied", () => {
		const waiting = run([
			ev("UserPromptSubmit", 1),
			ev("PreToolUse", 2, { tool: "Bash", toolUse: "t1" }),
			ev("PermissionRequest", 3, { tool: "Bash" }),
		]);
		expect(waiting).toMatchObject({
			status: "waiting",
			waitingFor: "permission prompt",
			pendingTool: { name: "Bash", toolUse: "t1" },
		});
		expect(run([ev("PermissionRequest", 3), ev("PostToolUse", 4)]).status).toBe(
			"busy",
		);
		expect(
			run([ev("PermissionRequest", 3), ev("PermissionDenied", 4)]).status,
		).toBe("busy");
		expect(run([ev("PermissionRequest", 3), ev("Interrupt", 4)]).status).toBe(
			"idle",
		);
	});

	it("knows the notification kinds that mean waiting for the owner", () => {
		expect(
			run([ev("Notification", 1, { notification: "permission_prompt" })])
				.status,
		).toBe("waiting");
		expect(
			run([ev("Notification", 1, { notification: "elicitation_dialog" })]),
		).toMatchObject({ status: "waiting", waitingFor: "input needed" });
		expect(
			run([
				ev("UserPromptSubmit", 1),
				ev("Notification", 2, { notification: "idle_prompt" }),
			]).status,
		).toBe("busy");
	});

	it("tells done from paused for background work (the Stop event carries the counts)", () => {
		expect(
			run([
				ev("UserPromptSubmit", 1),
				ev("Stop", 2, { background: 0, crons: 0 }),
			]).pausedForBackground,
		).toBe(false);
		expect(
			run([ev("UserPromptSubmit", 1), ev("Stop", 2, { background: 1 })])
				.pausedForBackground,
		).toBe(true);
		expect(
			run([ev("Stop", 2, { crons: 1 }), ev("UserPromptSubmit", 3)])
				.pausedForBackground,
		).toBe(false);
	});

	it("a subagent's events never change the main state, only the agents list", () => {
		const s = run([
			ev("UserPromptSubmit", 1),
			ev("SubagentStart", 2, { agent: "a1", agentType: "Explore" }),
			ev("PermissionRequest", 3, { agent: "a1", tool: "Bash" }),
			ev("SubagentStop", 4, { agent: "a1" }),
		]);
		expect(s.status).toBe("busy");
		expect(s.agents).toEqual([]);
		expect(
			run([ev("UserPromptSubmit", 1), ev("SubagentStart", 2, { agent: "a1" })])
				.agents,
		).toEqual(["a1"]);
	});

	it("records an API-error end, the end of the session, /clear's new session, and the pane", () => {
		expect(
			run([
				ev("UserPromptSubmit", 1),
				ev("StopFailure", 2, { reason: "rate_limit" }),
			]),
		).toMatchObject({ status: "idle", failed: "rate_limit" });
		expect(
			run([ev("UserPromptSubmit", 1), ev("SessionEnd", 2, { reason: "clear" })])
				.status,
		).toBe("ended");
		const both = foldHookStates([
			ev("SessionEnd", 5, { reason: "clear" }),
			{
				event: "SessionStart",
				at: 6,
				session: SID2,
				source: "clear",
				pane: "%3",
			},
		]);
		expect(both.get(SID)?.status).toBe("ended");
		expect(both.get(SID2)).toMatchObject({ status: "idle", pane: "%3" });
	});
});

describe("StopFailure error", () => {
	const base = { v: 1, at: 100, session: SID, event: "StopFailure" };
	it("keeps the StopFailure error and turns it into failed", () => {
		const event = parseSpoolLine(
			JSON.stringify({ ...base, error: "rate_limit" }),
		) as SpoolEvent;
		expect(event.error).toBe("rate_limit");
		expect(
			parseSpoolLine(JSON.stringify({ ...base, error: "Rate Limit!" })),
		).not.toHaveProperty("error");
		expect(foldHookStates([event]).get(SID)?.failed).toBe("rate_limit");
		const reasonOnly = parseSpoolLine(
			JSON.stringify({ ...base, reason: "x" }),
		) as SpoolEvent;
		expect(foldHookStates([reasonOnly]).get(SID)?.failed).toBe("x");
		const none = parseSpoolLine(JSON.stringify(base)) as SpoolEvent;
		expect(foldHookStates([none]).get(SID)?.failed).toBe("error");
	});
});

describe("combineStatus", () => {
	const hook = (
		status: HookLiveState["status"],
		updatedAt: number,
		extra: Partial<HookLiveState> = {},
	): HookLiveState => ({
		session: SID,
		status,
		pausedForBackground: false,
		agents: [],
		lastEvent: "Stop",
		updatedAt,
		...extra,
	});
	const reg = (
		status: "idle" | "busy" | "waiting" | "unknown",
		waitingFor?: string,
	) => ({ status, ...(waitingFor ? { waitingFor } : {}) });

	it("says idle only when nothing says otherwise", () => {
		expect(
			combineStatus({
				registry: reg("idle"),
				hook: hook("idle", 100),
				nowSeconds: 110,
			}),
		).toMatchObject({ status: "idle", conflict: false });
		expect(
			combineStatus({
				registry: reg("idle"),
				hook: hook("busy", 100),
				nowSeconds: 110,
			}),
		).toMatchObject({ status: "busy", conflict: true });
		expect(
			combineStatus({
				registry: reg("busy"),
				hook: hook("waiting", 100, { waitingFor: "permission prompt" }),
				nowSeconds: 110,
			}),
		).toMatchObject({
			status: "waiting",
			waitingFor: "permission prompt",
			conflict: true,
		});
		expect(
			combineStatus({
				registry: reg("waiting", "dialog open"),
				hook: hook("idle", 100),
				nowSeconds: 110,
			}),
		).toMatchObject({ status: "waiting", waitingFor: "dialog open" });
	});

	it("calls a turn the owner stopped interrupted, only while the stop decides", () => {
		expect(
			combineStatus({
				registry: reg("idle"),
				hook: hook("idle", 100, { interrupted: true }),
				nowSeconds: 110,
			}),
		).toMatchObject({ status: "idle", interrupted: true });
		expect(
			combineStatus({
				registry: reg("idle"),
				hook: hook("idle", 100, { lastEvent: "Stop" }),
				nowSeconds: 110,
			}).interrupted,
		).toBeUndefined();
		expect(
			combineStatus({
				registry: reg("busy"),
				hook: hook("idle", 100, { interrupted: true }),
				nowSeconds: 110,
			}).interrupted,
		).toBeUndefined();
	});

	it("a later event of a subagent does not hide that the owner stopped the turn; the next prompt clears it", () => {
		const fold = (events: SpoolEvent[]) =>
			foldHookStates(events).get(SID) as HookLiveState;
		const after = fold([
			ev("UserPromptSubmit", 1),
			ev("Interrupt", 2),
			ev("SubagentStop", 3, { agent: "a1" }),
			ev("SubagentStart", 4, { agent: "a2" }),
			ev("PreToolUse", 5, { agent: "a2", tool: "Bash" }),
		]);
		expect(
			combineStatus({ registry: reg("idle"), hook: after, nowSeconds: 110 })
				.interrupted,
		).toBe(true);
		const next = fold([
			ev("UserPromptSubmit", 1),
			ev("Interrupt", 2),
			ev("UserPromptSubmit", 3),
			ev("Stop", 4),
		]);
		expect(
			combineStatus({ registry: reg("idle"), hook: next, nowSeconds: 110 })
				.interrupted,
		).toBeUndefined();
		// a turn that goes on (a tool runs) after the stop is no stopped turn either
		const goes = fold([
			ev("UserPromptSubmit", 1),
			ev("Interrupt", 2),
			ev("PreToolUse", 3, { tool: "Bash" }),
			ev("Stop", 4),
		]);
		expect(goes.interrupted).toBeUndefined();
	});

	it("works with only one of the two signals, and ignores a stale hook state", () => {
		expect(
			combineStatus({ registry: reg("idle"), hook: undefined, nowSeconds: 110 })
				.status,
		).toBe("idle");
		expect(
			combineStatus({
				registry: null,
				hook: hook("waiting", 100),
				nowSeconds: 110,
			}).status,
		).toBe("waiting");
		expect(
			combineStatus({
				registry: reg("idle"),
				hook: hook("busy", 100),
				nowSeconds: 100 + 7200,
			}),
		).toMatchObject({ status: "idle", conflict: false });
		expect(
			combineStatus({ registry: null, hook: undefined, nowSeconds: 1 }).status,
		).toBe("unknown");
	});

	it("ignores a hook state that is older than the registry's own last update", () => {
		// the registry says idle since 10 s ago (ms); a PermissionRequest from 20 minutes ago never got its follow-up
		const now = 1_800_000_000;
		const stale = hook("waiting", now - 1_200, {
			waitingFor: "permission prompt",
		});
		expect(
			combineStatus({
				registry: { status: "idle", updatedAt: (now - 10) * 1000 },
				hook: stale,
				nowSeconds: now,
			}),
		).toMatchObject({ status: "idle", conflict: false });
		// the same in seconds
		expect(
			combineStatus({
				registry: { status: "idle", updatedAt: now - 10 },
				hook: stale,
				nowSeconds: now,
			}).status,
		).toBe("idle");
		// the hook state is the newer one, or within the slack of a clock second: the hook escalates as before
		expect(
			combineStatus({
				registry: { status: "idle", updatedAt: (now - 5) * 1000 },
				hook: hook("waiting", now - 2, { waitingFor: "permission prompt" }),
				nowSeconds: now,
			}),
		).toMatchObject({ status: "waiting", waitingFor: "permission prompt" });
		expect(
			combineStatus({
				registry: { status: "idle", updatedAt: (now - 1) * 1000 },
				hook: hook("busy", now - 2),
				nowSeconds: now,
			}).status,
		).toBe("busy");
		// a stale hook state leaves no paused or failed flag behind either
		expect(
			combineStatus({
				registry: { status: "idle", updatedAt: (now - 10) * 1000 },
				hook: hook("idle", now - 600, {
					pausedForBackground: true,
					failed: "rate_limit",
				}),
				nowSeconds: now,
			}),
		).toMatchObject({ status: "idle", pausedForBackground: false });
	});

	it("reports an ended session and keeps the paused-for-background flag", () => {
		expect(
			combineStatus({
				registry: reg("idle"),
				hook: hook("ended", 100),
				nowSeconds: 110,
			}).status,
		).toBe("ended");
		expect(
			combineStatus({
				registry: reg("idle"),
				hook: hook("idle", 100, { pausedForBackground: true }),
				nowSeconds: 110,
			}).pausedForBackground,
		).toBe(true);
	});
});

describe("inboxMessage", () => {
	it("builds a sanitized, capped message for a session's inbox", () => {
		const made = inboxMessage(SID, "m-1", "check the logs\x1b[201~ please");
		expect(made?.path).toBe(`inbox/${SID}/m-1.msg`);
		expect(made?.content).not.toContain("\x1b");
		expect(
			made?.content.startsWith("Message from the owner through neod"),
		).toBe(true);
		expect(
			inboxMessage(SID, "m-2", "x".repeat(60_000))?.content.length,
		).toBeLessThan(9700);
		expect(inboxMessage(SID, "m-3", "x".repeat(70_000))).toBeNull();
	});

	it("refuses a bad session or id (they become a path) and empty text", () => {
		expect(inboxMessage("../x", "m", "hi")).toBeNull();
		expect(inboxMessage(SID, "../m", "hi")).toBeNull();
		expect(inboxMessage(SID, "m", "  ")).toBeNull();
	});
});

describe("inNeoServer", () => {
	it("accepts neo's own tmux server, and the very server the pane was seen on", () => {
		expect(inNeoServer("/tmp/tmux-1000/neo,4242,0", 4242)).toBe(true);
		expect(inNeoServer("/tmp/tmux-1000/neo,4242,0", null)).toBe(true);
		expect(inNeoServer("/tmp/tmux-1000/neo,9999,0", 4242)).toBe(false);
	});

	it("refuses another socket, a missing value and a lookalike name", () => {
		expect(inNeoServer("/tmp/tmux-1000/default,4242,0", 4242)).toBe(false);
		expect(inNeoServer("/tmp/tmux-1000/not-neo,4242,0", 4242)).toBe(false);
		expect(inNeoServer(undefined, 4242)).toBe(false);
		expect(inNeoServer("", null)).toBe(false);
	});
});
