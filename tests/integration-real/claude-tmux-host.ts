import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunScript } from "../../apps/server/src/claude-view/probe.js";
import {
	checkClaudeRead,
	claudeReadArgs,
	parseClaudeRead,
} from "../../packages/host/src/claude-read.js";
import {
	CLAUDE_READ_SCRIPT,
	type ClaudeReadOptions,
	type ClaudeReadResult,
	type RunScriptOptions,
	type RunScriptResult,
	type TerminalDriver,
} from "../../packages/host/src/index.js";
import { NeoError } from "../../packages/shared/src/index.js";
import {
	container,
	ok,
	type Result,
	releaseTarball,
	root,
	run,
	skipRealHost,
} from "./helpers.js";

// What the tmux tests of the chat view share: a fake Claude Code TUI (harness/fake-tui.mjs) in a real tmux on socket `neo` inside the
// dev target, started as the login user, and a `RunScript` / driver that run neo's own scripts there with `docker exec` instead of
// ssh. The server code under test runs on this machine; the scripts run in the container as the login user.

import { LOGIN } from "./claude-plugin-common.js";

export { LOGIN };
/** The node binary, the fake, tmux.conf, logs and scratch projects of these tests. */
export const WORK = "/var/tmp/cv-send";
const HOME = `/home/${LOGIN}`;

export interface FakeEvent {
	t: number;
	ev: string;
	[key: string]: unknown;
}

export const sleep = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

/** As root: WORK for the login user, the release's bundled node, the fake and install/tmux.conf copied in. */
export function prepareContainer(): void {
	ok(["mkdir", "-p", WORK]);
	ok(["chmod", "755", WORK]);
	ok(["chown", LOGIN, WORK]);
	const scratch = mkdtempSync(join(tmpdir(), "neo-cv-send-"));
	try {
		// the release carries node as an archive (neo/node/node-v<version>-linux-arm64.tar.xz); the installer unpacks it to /opt/neo/node
		const tarball = releaseTarball();
		const listing = execFileSync("tar", ["-tzf", tarball], {
			encoding: "utf8",
			maxBuffer: 256 * 1024 * 1024,
		});
		const archive = listing
			.split("\n")
			.find((line) =>
				/^neo\/node\/node-v[\d.]+-linux-arm64\.tar\.xz$/.test(line),
			);
		if (!archive) throw new Error(`no node archive in ${tarball}`);
		execFileSync("tar", ["-xzf", tarball, "-C", scratch, archive]);
		const name = archive.split("/").pop() as string;
		execFileSync("docker", [
			"cp",
			join(scratch, archive),
			`${container}:${WORK}/${name}`,
		]);
		ok([
			"sh",
			"-c",
			`cd ${WORK} && tar -xJf ${name} --strip-components=2 --wildcards '*/bin/node' && rm -f ${name} && chmod 755 node`,
		]);
		for (const [from, to] of [
			[
				"apps/server/src/claude-view/harness/fake-tui.mjs",
				`${WORK}/fake-tui.mjs`,
			],
			[
				"apps/server/src/claude-view/harness/sample-message.txt",
				`${WORK}/sample-message.txt`,
			],
			["install/tmux.conf", `${WORK}/tmux.conf`],
		] as const) {
			execFileSync("docker", ["cp", join(root, from), `${container}:${to}`]);
			ok(["chmod", "644", to]);
		}
		ok(["chown", "-R", LOGIN, WORK]);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

const dockerArgs = (home: string, script: string, args: readonly string[]) => [
	"exec",
	"-i",
	"-u",
	LOGIN,
	"-e",
	`HOME=${home}`,
	container,
	"sh",
	"-c",
	script,
	"neo-script",
	...args,
];

interface Collected {
	code: number;
	stdout: Buffer;
	stderr: string;
}

function dockerExec(
	args: string[],
	stdin: string | undefined,
	timeoutMs: number,
): Promise<Collected> {
	return new Promise((resolve, reject) => {
		const child = spawn("docker", args, { stdio: ["pipe", "pipe", "pipe"] });
		const out: Buffer[] = [];
		let err = "";
		const timer = setTimeout(() => {
			child.kill();
			reject(new NeoError("UNAVAILABLE", "The machine did not answer in time"));
		}, timeoutMs);
		child.stdout.on("data", (d: Buffer) => out.push(d));
		child.stderr.on("data", (d: Buffer) => {
			err += d.toString("utf8");
		});
		child.on("error", () => {
			clearTimeout(timer);
			reject(new NeoError("UNAVAILABLE", "docker exec could not start"));
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			// docker's own failures (no such container, cannot exec): the machine is not reachable
			if (code === 125 || code === 126)
				return reject(
					new NeoError("UNAVAILABLE", `docker exec failed: ${err}`),
				);
			resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: err });
		});
		child.stdin.on("error", () => {});
		child.stdin.end(stdin ?? "");
	});
}

/** `RunScript` for neo's scripts: `docker exec -i -u <login> -e HOME=<home> <container> sh -c <script> neo-script <args...>`, stdin written. */
export function containerRun(home = HOME): RunScript {
	return async (options: RunScriptOptions): Promise<RunScriptResult> => {
		const r = await dockerExec(
			dockerArgs(home, options.script, options.args ?? []),
			options.stdin,
			options.timeoutMs ?? 30_000,
		);
		return {
			code: r.code,
			stdout: r.stdout.toString("utf8"),
			stderr: r.stderr,
		};
	};
}

/** The driver the chat view needs: scripts, and the byte-exact transcript read of the real driver, through the container. */
export function containerDriver(
	home = HOME,
): Pick<TerminalDriver, "runScript" | "readClaudeTranscript"> {
	return {
		runScript: containerRun(home),
		async readClaudeTranscript(
			read: ClaudeReadOptions,
		): Promise<ClaudeReadResult | null> {
			checkClaudeRead(read);
			const r = await dockerExec(
				dockerArgs(home, CLAUDE_READ_SCRIPT, claudeReadArgs(read)),
				undefined,
				read.timeoutMs ?? 15_000,
			);
			return parseClaudeRead(r.code, r.stdout);
		},
	};
}

/** `sh -c <script>` as the login user, synchronous. */
export function asLogin(script: string): Result {
	return run(["env", `HOME=${HOME}`, "sh", "-c", script], LOGIN);
}

/** tmux as the login user on socket `neo`; the first call starts the server with install/tmux.conf. */
export function tmuxAs(...args: string[]): Result {
	return run(
		[
			"env",
			`HOME=${HOME}`,
			"tmux",
			"-u",
			"-L",
			"neo",
			"-f",
			`${WORK}/tmux.conf`,
			...args,
		],
		LOGIN,
	);
}

/** The pane and tmux server of the one pane of a neo session, as the probe reports them (`#{pane_id}` and `#{pid}`). */
export function paneRefOf(id: string): { paneId: string; serverPid: number } {
	const r = tmuxAs(
		"display-message",
		"-p",
		"-t",
		`=neo-${id}:`,
		"#{pane_id} #{pid}",
	);
	const [paneId = "", pid = ""] = r.out.trim().split(" ");
	if (r.status !== 0 || !/^%\d+$/.test(paneId) || !/^\d+$/.test(pid))
		throw new Error(`no pane for neo-${id}: ${r.err}`);
	return { paneId, serverPid: Number(pid) };
}

export function newId(): string {
	const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
	let id = "cvm2";
	for (let i = 0; i < 6; i++)
		id += chars[Math.floor(Math.random() * chars.length)];
	return id;
}

const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/** Harness keystrokes: the test playing the owner at the terminal, never the code under test. */
export function keys(id: string, ...k: string[]): void {
	const r = tmuxAs("send-keys", "-t", `=neo-${id}:`, ...k);
	if (r.status !== 0) throw new Error(`send-keys failed: ${r.err}`);
}

/** The visible screen as plain text. */
export function screenOf(id: string): string {
	return tmuxAs("capture-pane", "-p", "-t", `=neo-${id}:`).out;
}

export async function untilScreen(
	id: string,
	text: string,
	ms = 10_000,
): Promise<void> {
	const end = Date.now() + ms;
	for (;;) {
		if (screenOf(id).includes(text)) return;
		if (Date.now() > end)
			throw new Error(`the fake TUI never showed ${text}:\n${screenOf(id)}`);
		await sleep(100);
	}
}

export interface Fake {
	id: string;
	/** The pid of the fake (the registry's) and its session id. */
	pid: number;
	sessionId: string;
	/** What the fake wrote to its log so far. */
	log(): FakeEvent[];
	/** One control line for the fake (`open-dialog`, `busy <ms>`). */
	ctl(line: string): void;
	/** The registry entry as it is now. */
	registry(): Record<string, unknown> | null;
}

const logFile = (id: string) => `${WORK}/fake-${id}.log`;
const ctlFile = (id: string) => `${WORK}/fake-${id}.ctl`;
const projectOf = (id: string) => `${WORK}/proj-${id}`;

/** `tmux new-session -d -s neo-<id> -x 100 -y 30 -c <project>` running the fake; waits for its registry file. */
export async function startFake(
	id: string,
	fakeEnv: Record<string, string> = {},
	/** The pane runs an interactive shell with job control and the fake is started from it (as a person starts Claude), not as the pane's own program. */
	viaShell = false,
): Promise<Fake> {
	const project = projectOf(id);
	const made = asLogin(
		`mkdir -p ${q(project)} && : >${q(logFile(id))} && : >${q(ctlFile(id))}`,
	);
	if (made.status !== 0) throw new Error(`scratch folder: ${made.err}`);
	const assignments = Object.entries({
		FAKE_TUI_LOG: logFile(id),
		FAKE_TUI_CTL: ctlFile(id),
		...fakeEnv,
	})
		.map(([k, v]) => `${k}=${q(v)}`)
		.join(" ");
	const started = tmuxAs(
		"new-session",
		"-d",
		"-s",
		`neo-${id}`,
		"-x",
		"100",
		"-y",
		"30",
		"-c",
		project,
		viaShell
			? "bash --norc --noprofile -i"
			: `env ${assignments} ${WORK}/node ${WORK}/fake-tui.mjs`,
	);
	if (started.status !== 0) throw new Error(`new-session: ${started.err}`);
	if (viaShell) {
		const typed = tmuxAs(
			"send-keys",
			"-t",
			`=neo-${id}:`,
			"-l",
			`env ${assignments} ${WORK}/node ${WORK}/fake-tui.mjs`,
		);
		const entered = tmuxAs("send-keys", "-t", `=neo-${id}:`, "Enter");
		if (typed.status !== 0 || entered.status !== 0)
			throw new Error(`typing the start into the shell: ${typed.err}`);
	}
	const registry = () => {
		const r = asLogin(
			`grep -l -F ${q(`"cwd":"${project}"`)} "$HOME"/.claude/sessions/*.json 2>/dev/null | head -n 1 | xargs -r cat`,
		);
		if (r.out.trim() === "") return null;
		try {
			return JSON.parse(r.out) as Record<string, unknown>;
		} catch {
			return null;
		}
	};
	const end = Date.now() + 15_000;
	let entry = registry();
	while (entry === null) {
		if (Date.now() > end)
			throw new Error(
				`the fake never wrote its registry file:\n${screenOf(id)}`,
			);
		await sleep(100);
		entry = registry();
	}
	return {
		id,
		pid: Number(entry.pid),
		sessionId: String(entry.sessionId),
		log() {
			const r = asLogin(`cat ${q(logFile(id))}`);
			return r.out
				.split("\n")
				.filter((line) => line.trim() !== "")
				.map((line) => JSON.parse(line) as FakeEvent);
		},
		ctl(line) {
			const r = asLogin(`printf '%s\\n' ${q(line)} >>${q(ctlFile(id))}`);
			if (r.status !== 0) throw new Error(`control file: ${r.err}`);
		},
		registry,
	};
}

/** Kills the session and removes the fake's registry file, transcripts and log. */
export function stopFake(id: string): void {
	const project = projectOf(id);
	const entry = asLogin(
		`grep -l -F ${q(`"cwd":"${project}"`)} "$HOME"/.claude/sessions/*.json 2>/dev/null`,
	);
	tmuxAs("kill-session", "-t", `=neo-${id}:`);
	const dir = project.replace(/[^A-Za-z0-9]/g, "-");
	asLogin(
		[
			...entry.out
				.split("\n")
				.filter((f) => f.trim() !== "")
				.map((f) => `rm -f ${q(f.trim())}`),
			`rm -rf "$HOME/.claude/projects/${dir}" ${q(project)} ${q(logFile(id))} ${q(ctlFile(id))}`,
		].join("\n"),
	);
}

/** The transcript lines of the fake's current session (parsed), or [] when there is none. */
export function transcriptOf(fake: Fake): Record<string, unknown>[] {
	const dir = projectOf(fake.id).replace(/[^A-Za-z0-9]/g, "-");
	const r = asLogin(
		`cat "$HOME/.claude/projects/${dir}/${fake.registry()?.sessionId ?? fake.sessionId}.jsonl" 2>/dev/null`,
	);
	return r.out
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ---- the real Claude Code (opt-in: NEO_REAL_CLAUDE=1, in a throw-away container) --------------------------------
// Rules, as in the other real-Claude files: the login user's API settings are never read, printed or copied; Claude runs only in
// tmux on neo's socket, in a scratch folder, on the haiku model, with prompts of a few words; screens go to files, never to the log;
// of a transcript only the user's own test words, the command tags and the record types are looked at.

export const skipRealClaude =
	skipRealHost || process.env.NEO_REAL_CLAUDE !== "1";

const CLAUDE_BIN = `${HOME}/.local/bin/claude`;
let claudeVersion = "unknown";

export interface RealClaude {
	id: string;
	pid: number;
	sessionId: string;
	scratch: string;
	/** Relative to the login user's home. */
	transcript: string;
}

const scratchOf = (id: string) => `${HOME}/cv-scratch-${id}`;
const projectDirOf = (cwd: string) => cwd.replace(/[^A-Za-z0-9]/g, "-");

function registryOf(scratch: string): Record<string, unknown> | null {
	const r = asLogin(
		`grep -l -F ${q(`"cwd":"${scratch}"`)} "$HOME"/.claude/sessions/*.json 2>/dev/null | head -n 1 | xargs -r cat`,
	);
	if (r.out.trim() === "") return null;
	try {
		return JSON.parse(r.out) as Record<string, unknown>;
	} catch {
		return null;
	}
}

/** The registry entry of a started Claude as it is now (status, waitingFor, sessionId ...), or null. */
export function realRegistry(c: RealClaude): Record<string, unknown> | null {
	return registryOf(c.scratch);
}

/**
 * Starts the real Claude Code in tmux on neo's socket in a scratch folder: pre-trusted in `~/.claude.json` (one key set), project
 * settings that allow `sleep` and `echo`, `--permission-mode default` (2.1.353 starts in auto mode otherwise) and `--model haiku`.
 * Its own first-start questions are answered by keystrokes (auto mode: Esc). Waits up to 60 s for the registry entry and an idle prompt.
 */
export interface StartOptions {
	/** Extra command line flags, after `--permission-mode default --model haiku`. */
	args?: string[];
	/** Extra environment of this run (names are [A-Z_]+, values plain words). */
	env?: Record<string, string>;
	/** Permission rules (Claude Code `permissions.allow`) of the scratch project, besides `sleep` and `echo`. */
	allow?: string[];
	/** More keys of the scratch project's `.claude/settings.json` (for example `hooks`), built from the scratch folder. */
	settings?: (scratch: string) => Record<string, unknown>;
}

export async function startRealClaude(
	id: string,
	options: StartOptions = {},
): Promise<RealClaude> {
	const version = asLogin(`${q(CLAUDE_BIN)} --version 2>/dev/null`);
	if (version.status !== 0 || version.out.trim() === "")
		throw new Error("Claude Code is not prepared in this container");
	claudeVersion = version.out.trim().split(/\s+/)[0] ?? "unknown";
	const scratch = scratchOf(id);
	const made = asLogin(
		`mkdir -p ${q(`${scratch}/.claude`)} && printf '%s' ${q(JSON.stringify({ permissions: { allow: ["Bash(sleep:*)", "Bash(echo:*)", ...(options.allow ?? [])] }, ...(options.settings?.(scratch) ?? {}) }))} >${q(`${scratch}/.claude/settings.json`)}`,
	);
	if (made.status !== 0) throw new Error(`scratch folder: ${made.err}`);
	const trusted = asLogin(
		`cd "$HOME" && f=.claude.json && { [ -f $f ] || echo '{}' >$f; } && jq --arg d ${q(scratch)} '.projects[$d].hasTrustDialogAccepted = true' $f >$f.new && mv $f.new $f && chmod 600 $f`,
	);
	if (trusted.status !== 0)
		throw new Error("could not pre-trust the scratch folder");
	const started = tmuxAs(
		"new-session",
		"-d",
		"-s",
		`neo-${id}`,
		"-x",
		"120",
		"-y",
		"40",
		"-c",
		scratch,
		`${Object.entries(options.env ?? {})
			.map(([k, v]) => `env ${k}=${q(v)} `)
			.join(
				"",
			)}${CLAUDE_BIN} --permission-mode default --model haiku${(options.args ?? []).map((a) => ` ${q(a)}`).join("")}`,
	);
	if (started.status !== 0) throw new Error(`new-session: ${started.err}`);
	const end = Date.now() + 60_000;
	for (;;) {
		const text = screenOf(id);
		const entry = registryOf(scratch);
		if (/Trust this folder/i.test(text)) {
			keys(id, "Down");
			keys(id, "Enter");
			await sleep(1_000);
		} else if (/default permission mode\?/i.test(text)) {
			keys(id, "Escape");
			await sleep(1_000);
		} else if (
			entry &&
			/\? for shortcuts|-- INSERT --/.test(text) &&
			/❯/.test(text)
		) {
			const sessionId = String(entry.sessionId);
			return {
				id,
				pid: Number(entry.pid),
				sessionId,
				scratch,
				transcript: `.claude/projects/${projectDirOf(scratch)}/${sessionId}.jsonl`,
			};
		} else await sleep(500);
		if (Date.now() > end) {
			saveScreen(`start-failed-${id}`, text);
			tmuxAs("kill-session", "-t", `=neo-${id}:`);
			throw new Error(
				`Claude Code never showed an idle prompt (screen saved as start-failed-${id})`,
			);
		}
	}
}

/** Kills the session, removes the scratch folder, the registry file and the transcripts of it. */
export function stopRealClaude(c: RealClaude): void {
	tmuxAs("kill-session", "-t", `=neo-${c.id}:`);
	asLogin(
		[
			`grep -l -F ${q(`"cwd":"${c.scratch}"`)} "$HOME"/.claude/sessions/*.json 2>/dev/null | xargs -r rm -f`,
			`rm -rf "$HOME/.claude/projects/${projectDirOf(c.scratch)}" ${q(c.scratch)}`,
		].join("\n"),
	);
}

/**
 * Writes a screen to `install/dev-target/.state/claude-screens/<claude version>/<name>.txt` (git-ignored) and returns the path.
 * A screen can hold account or path text: it is never printed, and an assertion message names the file instead.
 */
export function saveScreen(name: string, screen: string): string {
	const dir = join(
		root,
		"install/dev-target/.state/claude-screens",
		claudeVersion,
	);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${name.replace(/[^A-Za-z0-9_.-]/g, "-")}.txt`);
	writeFileSync(file, screen);
	return file;
}

/** The records of the Claude's transcript as parsed JSON; empty before the file exists. Callers never print them. */
export function realRecords(c: RealClaude): Record<string, unknown>[] {
	const r = asLogin(`cat "$HOME/${c.transcript}" 2>/dev/null`);
	const out: Record<string, unknown>[] = [];
	for (const line of r.out.split("\n")) {
		if (line.trim() === "") continue;
		try {
			out.push(JSON.parse(line) as Record<string, unknown>);
		} catch {
			// a half-written last line
		}
	}
	return out;
}

/** The records of another session of the same Claude (after /clear the registry names a new session id). */
export function realRecordsOfSession(
	c: RealClaude,
	sessionId: string,
): Record<string, unknown>[] {
	return realRecords({
		...c,
		transcript: `.claude/projects/${projectDirOf(c.scratch)}/${sessionId}.jsonl`,
	});
}

/** Sets or removes `editorMode` in the login user's `~/.claude.json` (Claude Code's vim mode; neo's LOOK reads the same key). */
export function setEditorMode(mode: "vim" | null): void {
	const r = asLogin(
		mode === null
			? `cd "$HOME" && [ -f .claude.json ] && jq 'del(.editorMode)' .claude.json >.claude.json.new && mv .claude.json.new .claude.json && chmod 600 .claude.json || true`
			: `cd "$HOME" && { [ -f .claude.json ] || echo '{}' >.claude.json; } && jq '.editorMode = "vim"' .claude.json >.claude.json.new && mv .claude.json.new .claude.json && chmod 600 .claude.json`,
	);
	if (r.status !== 0) throw new Error(`editorMode: ${r.err}`);
}

/** The text of every plain user message (the test's own words); a tool result or a command tag is not one. */
export function userTexts(records: Record<string, unknown>[]): string[] {
	const texts: string[] = [];
	for (const rec of records) {
		if (rec.type !== "user" || rec.isMeta === true) continue;
		const message = rec.message as { content?: unknown } | undefined;
		const content = message?.content;
		if (typeof content === "string") texts.push(content);
		else if (Array.isArray(content)) {
			const parts = content
				.filter(
					(p): p is { type: string; text: string } =>
						typeof p === "object" &&
						p !== null &&
						(p as { type?: unknown }).type === "text" &&
						typeof (p as { text?: unknown }).text === "string",
				)
				.map((p) => p.text);
			if (parts.length > 0) texts.push(parts.join("\n"));
		}
	}
	return texts;
}

/** Does any record carry this command tag (`<command-name>/cost</command-name>`)? Only the tag is looked at. */
export function hasCommandTag(
	records: Record<string, unknown>[],
	name: string,
): boolean {
	const tag = `<command-name>/${name}</command-name>`;
	return records.some((rec) => JSON.stringify(rec).includes(tag));
}

/** The throw-away HOME of the login user in the container. */
export const claudeHome = HOME;

/** `sh -c <script> neo-script <args...>` as the login user, with HOME = claudeHome (what a machine-side script of neo gets over ssh). */
export function asLoginUser(
	script: string,
	args: string[] = [],
	input?: Buffer,
): { code: number; stdout: Buffer } {
	const r = spawnSync(
		"docker",
		[
			"exec",
			"-i",
			"-u",
			LOGIN,
			"-e",
			`HOME=${HOME}`,
			container,
			"sh",
			"-c",
			script,
			"neo-script",
			...args,
		],
		{
			timeout: 60_000,
			maxBuffer: 64 * 1024 * 1024,
			...(input ? { input } : {}),
		},
	);
	return { code: r.status ?? -1, stdout: r.stdout };
}

/** A file under the login user's home as text; null when it does not exist. Callers never print it. */
export function readHomeFile(homeRelative: string): string | null {
	const r = asLoginUser('[ -f "$HOME/$1" ] && cat "$HOME/$1"', [homeRelative]);
	return r.code === 0 ? r.stdout.toString("utf8") : null;
}

/** The names in a directory under the login user's home (one level, dot files included); empty when it does not exist. */
export function listHomeDir(homeRelativeDir: string): string[] {
	const r = asLoginUser(
		'[ -d "$HOME/$1" ] && ls -A "$HOME/$1" 2>/dev/null || true',
		[homeRelativeDir],
	);
	return r.stdout
		.toString("utf8")
		.split("\n")
		.filter((n) => n !== "");
}
