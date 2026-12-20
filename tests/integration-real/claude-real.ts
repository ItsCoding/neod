import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect } from "vitest";
import { asLogin, HOME, LOGIN, NODE, sleep } from "./claude-plugin-common.js";
import { container, root, skipRealHost } from "./helpers.js";

// What the opt-in real Claude Code tests of the approvals share (claude-approvals.real-claude.test.ts). Rules, as in the other
// real-Claude files: the login user's API settings are never read out, logged or copied; Claude runs only inside tmux on neo's
// socket, in a scratch folder, with prompts of a few words; the screen and the KEYS of files are looked at, never a transcript's
// text (the only values read are enums of the permission decision and the owner's own test answers).

export const skipRealClaude =
	skipRealHost || process.env.NEO_REAL_CLAUDE !== "1";
/**
 * The tmux socket of these tests. NOT `neo`: the installed neo adopts every session on its own socket (it renames `neo-<name>` to
 * `neo-<its id>`), so a session found by its name disappears a few seconds after it started.
 */
export const TMUX_SOCKET = "cv-sendb";
export const SCRATCH_ROOT = `${HOME}/cv-scratch-approve`;
export const PLUGIN_ROOT = `${HOME}/cv-sendb-plugin/neo`;
export const STATE = `${HOME}/.local/state/neo/claude`;
export const RUN_DIR = `${HOME}/cv-sendb-run`;

const pluginDir = join(root, "apps/server/src/claude-view/plugin");

/** Writes one file into the container as the login user (the content comes over stdin; nothing is printed). */
export function putFile(path: string, content: string | Buffer, mode = "644") {
	const r = spawnSync(
		"docker",
		[
			"exec",
			"-i",
			"-u",
			LOGIN,
			container,
			"sh",
			"-c",
			`mkdir -p "$(dirname '${path}')" && cat >'${path}' && chmod ${mode} '${path}'`,
		],
		{ input: content },
	);
	if (r.status !== 0)
		throw new Error(`could not write ${path}: ${r.stderr.toString()}`);
}

/** The plugin of this checkout, as 1.2.0 ships it, in a folder of its own for `--plugin-dir` (the installed one is removed first). */
export function writePlugin() {
	const files: [string, string, string][] = [
		[".claude-plugin/plugin.json", ".claude-plugin/plugin.json", "644"],
		["hooks/hooks.json", "hooks/hooks.json", "644"],
		["hooks/neo-event.sh", "hooks/neo-event.sh", "755"],
		["hooks/neo-approve.sh", "hooks/neo-approve.sh", "755"],
		["../mod/hooks/register.ts", "hooks/register.ts", "644"],
	];
	for (const [from, to, mode] of files)
		putFile(`${PLUGIN_ROOT}/${to}`, readFileSync(join(pluginDir, from)), mode);
}

export const tmux = (...args: string[]) =>
	asLogin(`tmux -L ${TMUX_SOCKET} ${args.map((a) => `'${a}'`).join(" ")}`);
export const sendKeys = (name: string, ...args: string[]) =>
	tmux("send-keys", "-t", `=neo-${name}:`, ...args);
export const capture = async (name: string) => {
	const r = await tmux("capture-pane", "-p", "-t", `=neo-${name}:`);
	// a blank screen says what tmux said, so that a failed run is not a mystery
	return r.out.trim() === ""
		? `(blank; tmux status ${r.status}: ${r.err.trim()})`
		: r.out;
};

/** The last lines of a screen with words on them (for the message of a failed wait). */
export const lastLines = (text: string, n = 10) =>
	text
		.split("\n")
		.filter((l) => l.trim() !== "")
		.slice(-n)
		.join("\n");

export async function untilScreen(
	name: string,
	test: (text: string) => boolean,
	what: string,
	ms: number,
): Promise<string> {
	const end = Date.now() + ms;
	for (;;) {
		const text = await capture(name);
		if (test(text)) return text;
		if (Date.now() > end)
			throw new Error(
				`${what}: not on the screen in ${ms} ms\n${lastLines(text)}`,
			);
		await sleep(500);
	}
}

/** A permission dialog of the TUI (a question with numbered choices). */
export const dialogShown = (text: string) =>
	/Do you want to|Would you like to|Yes, and don't ask again|❯ 1\./.test(text);

export interface ClaudeOptions {
	args?: string[];
	env?: Record<string, string>;
	/** The Claude session id (a fixed one, so that the arm file and the fake neo's rules name it before the session exists). */
	sessionId: string;
}

/**
 * Starts `claude` in tmux on neo's socket, in `SCRATCH_ROOT/<name>`, with the plugin folder of `writePlugin`. The scratch folder is
 * pre-trusted in `~/.claude.json` (one key set, the file is not read out). Claude Code 2.1.353 asks about auto mode on a first
 * start (declined with Esc) and starts in auto mode unless `--permission-mode default` is given: that is the default here.
 */
export async function startClaude(
	name: string,
	options: ClaudeOptions,
): Promise<void> {
	const cwd = `${SCRATCH_ROOT}/${name}`;
	await asLogin(`mkdir -p ${cwd} ${RUN_DIR}`);
	const trusted = await asLogin(
		`cd "$HOME" && f=.claude.json && { [ -f $f ] || echo '{}' >$f; } && jq --arg d '${cwd}' '.projects[$d].hasTrustDialogAccepted = true' $f >$f.new && mv $f.new $f && chmod 600 $f`,
	);
	expect(trusted.status, "could not pre-trust the scratch folder").toBe(0);
	const args = options.args ?? ["--permission-mode", "default"];
	const env = Object.entries(options.env ?? {})
		.map(([k, v]) => `${k}='${v}'`)
		.join(" ");
	putFile(
		`${RUN_DIR}/${name}.sh`,
		`#!/bin/sh\ncd '${cwd}' && env ${env} "$HOME/.local/bin/claude" --plugin-dir '${PLUGIN_ROOT}' --session-id '${options.sessionId}' ${args.map((a) => `'${a}'`).join(" ")}\necho "claude ended with status $?"\nsleep 600\n`,
		"755",
	);
	const made = await asLogin(
		`tmux -L ${TMUX_SOCKET} -f /usr/share/neo/tmux.conf new-session -d -x 120 -y 40 -s neo-${name} -c ${cwd} '${RUN_DIR}/${name}.sh'`,
	);
	expect(made.status, made.err).toBe(0);
	for (let i = 0; i < 60; i++) {
		const text = await capture(name);
		if (/Trust this folder/i.test(text)) {
			await sendKeys(name, "Down");
			await sendKeys(name, "Enter");
			await sleep(1_000);
		} else if (/default permission mode\?/i.test(text)) {
			await sendKeys(name, "Escape");
			await sleep(1_000);
		} else if (
			/Bypass Permissions mode/i.test(text) &&
			/Yes, I accept/.test(text)
		) {
			await sendKeys(name, "Down");
			await sendKeys(name, "Enter");
			await sleep(1_000);
		} else if (
			/\? for shortcuts|bypass permissions on|plan mode on|auto mode on|accept edits on/.test(
				text,
			) &&
			/❯/.test(text)
		)
			return;
		else await sleep(500);
	}
	const last = (await capture(name))
		.split("\n")
		.filter((line) => line.trim() !== "")
		.slice(-12)
		.join("\n");
	throw new Error(
		`Claude Code never showed its prompt (${name}); the screen:\n${last}`,
	);
}

/**
 * Waits until the turn is over: after `minMs`, the prompt line shows and nothing says that Claude works, twice in a row. (The
 * screen holds the prompt text itself, so a word of the answer cannot tell.)
 */
export async function untilIdle(name: string, minMs: number, ms: number) {
	const start = Date.now();
	let calm = 0;
	while (Date.now() - start < ms) {
		const text = await capture(name);
		const idle =
			/\? for shortcuts|bypass permissions on|plan mode on|auto mode on|accept edits on/.test(
				text,
			) &&
			/❯/.test(text) &&
			!/esc to interrupt/i.test(text);
		calm = idle && Date.now() - start >= minMs ? calm + 1 : 0;
		if (calm >= 2) return;
		await sleep(1_500);
	}
	throw new Error(
		`${name}: the turn did not end in ${ms} ms\n${lastLines(await capture(name))}`,
	);
}

/** Types a prompt and submits it. */
export async function prompt(name: string, text: string) {
	await sendKeys(name, "-l", text);
	await sleep(300);
	await sendKeys(name, "Enter");
}

export async function stopClaude(name: string) {
	await tmux("kill-session", "-t", `=neo-${name}:`);
}

export interface TranscriptRecord {
	type?: string;
	permissionMode?: string;
	permissionDecision?: {
		decision?: string;
		source?: string;
		reasonType?: string;
	};
	toolUseResultKeys: string[];
	answers?: Record<string, string>;
}

/**
 * The records of a session's transcript reduced to metadata: the record type, the enums of the permission decision, the KEYS of
 * `toolUseResult` and, for AskUserQuestion, its `answers` (the test's own words). Never message or tool text.
 */
export async function transcript(
	sessionId: string,
): Promise<TranscriptRecord[]> {
	const r = await asLogin(
		`f=$(ls "$HOME"/.claude/projects/*/${sessionId}.jsonl 2>/dev/null | head -n 1); [ -n "$f" ] && jq -c '{type, permissionMode, permissionDecision: (if .permissionDecision then {decision: .permissionDecision.decision, source: .permissionDecision.source, reasonType: .permissionDecision.reasonType} else null end), toolUseResultKeys: (if (.toolUseResult | type) == "object" then (.toolUseResult | keys) else [] end), answers: (if (.toolUseResult | type) == "object" then .toolUseResult.answers else null end)}' "$f" || true`,
		120_000,
	);
	return r.out
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const v = JSON.parse(line) as Record<string, unknown>;
			const rec: TranscriptRecord = {
				toolUseResultKeys: (v.toolUseResultKeys as string[]) ?? [],
			};
			if (typeof v.type === "string") rec.type = v.type;
			if (typeof v.permissionMode === "string")
				rec.permissionMode = v.permissionMode;
			if (v.permissionDecision)
				rec.permissionDecision =
					v.permissionDecision as TranscriptRecord["permissionDecision"];
			if (v.answers && typeof v.answers === "object")
				rec.answers = v.answers as Record<string, string>;
			return rec;
		});
}

/** Arms a Claude session for neo-approve.sh: the arm file in the login user's state folder. */
export async function armSession(sessionId: string) {
	await asLogin(
		`umask 077; mkdir -p ${STATE}/approve/arm && chmod 700 ${STATE}/approve ${STATE}/approve/arm && : >${STATE}/approve/arm/${sessionId}`,
	);
}

export interface FakeNeo {
	log<T = LogEntry>(): Promise<T[]>;
	stop(): Promise<void>;
}
export interface LogEntry {
	at: number;
	id: string;
	event: string;
	tool: string | null;
	toolUse: string | null;
	session: string;
	elicitation: string | null;
	mode: string | null;
	suggestions: string[];
	questions: number;
	planChars: number;
	wait: number | null;
	/** key -> "string" | "boolean" | "number" | "array" | "object" | "null" of the tool input (never a value) */
	inputShape: Record<string, string>;
	nestedKeys: string[];
	hasRealRoot: boolean;
	hasRealFile: boolean;
	realInside: boolean;
	connectedAt: number;
	answeredAt: number | null;
	/** null while the request is open */
	closedAt: number | null;
}

/**
 * Starts the fake neo (claude-fake-neo.mjs, copied to `script` in the container) as the login user on the approve socket, with a
 * plan of rules. It ends when this process's docker exec ends; `stop` also removes the socket.
 */
export async function startFakeNeo(
	script: string,
	name: string,
	plan: unknown[],
): Promise<FakeNeo> {
	const planPath = `${RUN_DIR}/plan-${name}.json`;
	const logPath = `${RUN_DIR}/log-${name}.jsonl`;
	putFile(planPath, JSON.stringify(plan));
	putFile(logPath, "");
	await asLogin(`mkdir -p ${STATE} && chmod 700 ${STATE}`);
	const child = spawn(
		"docker",
		[
			"exec",
			"-i",
			"-u",
			LOGIN,
			"-e",
			`HOME=${HOME}`,
			container,
			NODE,
			script,
			`${STATE}/approve.sock`,
			logPath,
			planPath,
		],
		{ stdio: ["pipe", "pipe", "pipe"] },
	);
	let out = "";
	child.stdout.on("data", (d) => {
		out += d;
	});
	child.stderr.on("data", () => {});
	const end = Date.now() + 15_000;
	while (!out.includes("listening")) {
		if (Date.now() > end) throw new Error("the fake neo never listened");
		await sleep(100);
	}
	return {
		log: () => readLog<LogEntry>(logPath),
		async stop() {
			child.stdin.end();
			child.kill();
			await asLogin(`rm -f ${STATE}/approve.sock`);
		},
	};
}

export async function readLog<T = Record<string, unknown>>(
	path: string,
): Promise<T[]> {
	const r = await asLogin(`cat '${path}' 2>/dev/null || true`);
	// a request is logged on arrival and again on close: the last line of an id wins, in the order of first arrival
	const byId = new Map<string, T>();
	for (const line of r.out.split("\n").filter(Boolean)) {
		const entry = JSON.parse(line) as T & { id?: string };
		byId.set(entry.id ?? `line-${byId.size}`, entry);
	}
	return [...byId.values()];
}

/**
 * The hook events of one Claude session, by name (and tool), as the plugin's event hook spooled them (neo is not running in
 * these tests, so the spool takes every line). Names only: no field of a hook input beyond `event`, `tool` and the time.
 */
export async function spoolEvents(
	sessionId: string,
): Promise<{ at: number; event: string; tool?: string; mode?: string }[]> {
	const r = await asLogin(
		`jq -c 'select(.session == "${sessionId}") | {at, event, tool, mode}' ${STATE}/events.jsonl 2>/dev/null || true`,
	);
	return r.out
		.split("\n")
		.filter(Boolean)
		.map(
			(l) =>
				JSON.parse(l) as {
					at: number;
					event: string;
					tool?: string;
					mode?: string;
				},
		);
}
