import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createMockTerminal, type TerminalDriver } from "@neo/host";
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { EventHub } from "./events.js";
import { writeBigTranscript } from "./fixtures/generate.js";
import { installPlugin, pluginStatus } from "./install.js";
import { BUNDLE } from "./plugin/bundle.gen.js";
import { getentStub } from "./plugin/getent-stub.js";
import { PROBE_SCRIPT, type RunScript } from "./probe.js";
import { reloadMachine } from "./reload.js";
import { ClaudeViewService } from "./service.js";
import type { LiveStatus, ViewMessage } from "./wire.js";

// The automated end-to-end test of the plugin, over the mock driver: its scripts run for real under /bin/sh with a temp
// HOME, a stub `claude` installs the plugin, a stub `tmux` logs what "Load" types, the installed neo-event.sh really runs, and
// the reverse forward is the mock's relay between two unix sockets. The pane probe is a canned answer (as in exit.test.ts).
// No Claude Code and no tmux run. The real Claude Code part is tests/integration-real/claude-plugin.real-claude.test.ts.

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = dirname(fileURLToPath(import.meta.url));
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const ID = "abcdefghij";
const PATH_A = `.claude/projects/-work-demo/${A}.jsonl`;
const PATH_B = `.claude/projects/-work-demo/${B}.jsonl`;
const ready =
	spawnSync("jq", ["--version"]).status === 0 &&
	spawnSync("perl", ["-e", "1"]).status === 0;

const STUB_CLAUDE = `#!/bin/sh
# neo-cv stub
case "$*" in
"plugin marketplace add"*)
	if [ -f "$HOME/.claude-market-known" ]; then exit 1; fi
	: >"$HOME/.claude-market-known"; exit 0;;
"plugin marketplace update"*) exit 0;;
"plugin uninstall"*) rm -f "$HOME/.claude/plugins/installed_plugins.json"; exit 0;;
"plugin install neo@neo-os"*)
	d="$HOME/.claude/plugins/cache/neo-os/neo/${BUNDLE.version}"
	rm -rf "$d"; mkdir -p "$d" "$HOME/.claude/plugins"
	cp -R "$HOME/.config/neo/claude-marketplace/neo/." "$d/"
	printf '{"version":2,"plugins":{"neo@neo-os":[{"scope":"user","installPath":"%s","version":"${BUNDLE.version}"}]}}' "$d" >"$HOME/.claude/plugins/installed_plugins.json"
	printf '{"enabledPlugins":{"neo@neo-os":true}}' >"$HOME/.claude/settings.json"
	exit 0;;
esac
exit 0
`;

const IDLE_SCREEN = ["fake", "-".repeat(30), "❯ ", "-".repeat(30)].join("\n");

let home: string;
let env: Record<string, string>;
let mock: TerminalDriver;
let sleeper: ReturnType<typeof spawn> | undefined;
/** The options in front of neo's key on the pretend machine; `restrict,pty` refuses the forward. */
let keyOptions = "restrict,pty,port-forwarding";
const stopAfter: (() => void | Promise<void>)[] = [];

const hookPath = () =>
	join(home, ".config/neo/claude-marketplace/neo/hooks/neo-event.sh");
const spoolSocket = () => join(home, ".local/state/neo/claude/events.sock");
const tmuxLog = () => {
	const file = join(home, "stub", "log");
	return existsSync(file)
		? readFileSync(file, "utf8").split("\n").filter(Boolean)
		: [];
};

const probeAnswer = () =>
	[
		"pane 100 %3 777",
		`reg ${JSON.stringify({ pid: sleeper?.pid, sessionId: A, cwd: "/work/demo", startedAt: 1, status: "idle", version: "2.1.349" })}`,
		"ps 100 1",
		`ps ${sleeper?.pid} 100`,
		"end",
		"",
	].join("\n");

function mockRun(options: Parameters<RunScript>[0]) {
	if (options.script === PROBE_SCRIPT)
		return Promise.resolve({ code: 0, stdout: probeAnswer(), stderr: "" });
	if (!mock.runScript) throw new Error("the mock has no runScript");
	return mock.runScript(options);
}
const run: RunScript = (options) => mockRun(options);

beforeAll(() => {
	home = mkdtempSync("/tmp/cv-");
	const bin = join(home, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "claude"), STUB_CLAUDE);
	chmodSync(join(bin, "claude"), 0o755);
	// the stub tmux of the tmux programs' own tests: it logs what is typed and a paste lands in the prompt line
	copyFileSync(join(here, "fixtures/stub-tmux.sh"), join(bin, "tmux"));
	copyFileSync(join(here, "fixtures/stub-ps.sh"), join(bin, "ps"));
	chmodSync(join(bin, "ps"), 0o755);
	chmodSync(join(bin, "tmux"), 0o755);
	mkdirSync(join(home, "stub"));
	writeFileSync(join(home, "stub", "log"), "");
	writeFileSync(join(home, "stub", "mode"), "0");
	writeFileSync(join(home, "stub", "screen"), IDLE_SCREEN);
	env = {
		// the hook finds its state folder through the passwd entry: this test's home
		PATH: `${getentStub(home, home)}:${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
		HOME: home,
		STUB_DIR: join(home, "stub"),
		STUB_ID: ID,
	};
	mock = createMockTerminal(undefined, { env, keyOptions: () => keyOptions });
	// a "running Claude Code" the status script can see: a live process with a registry file that started before any install
	sleeper = spawn("sleep", ["60"], { stdio: "ignore" });
	writeFileSync(join(home, "stub", "pane-pid"), String(sleeper.pid));
	mkdirSync(join(home, ".claude/sessions"), { recursive: true });
	writeFileSync(
		join(home, ".claude/sessions", `${sleeper.pid}.json`),
		JSON.stringify({
			pid: sleeper.pid,
			sessionId: A,
			cwd: "/work/demo",
			startedAt: 1_000,
			status: "idle",
			kind: "interactive",
			version: "2.1.349",
		}),
	);
});

afterAll(() => {
	sleeper?.kill();
	rmSync(home, { recursive: true, force: true });
});

afterEach(async () => {
	keyOptions = "restrict,pty,port-forwarding";
	for (const stop of stopAfter.splice(0).reverse()) await stop();
});

async function ensureInstalled(): Promise<void> {
	if (!existsSync(hookPath())) await installPlugin(run, undefined, "This host");
}

/** A transcript for session A (the one the pane runs) and for B (the one /clear starts). */
async function writeTranscripts(): Promise<void> {
	mkdirSync(join(home, dirname(PATH_A)), { recursive: true });
	await writeBigTranscript(join(home, PATH_A), 20_000, { sessionId: A });
	copyFileSync(
		join(here, "fixtures/session-clear-b.jsonl"),
		join(home, PATH_B),
	);
}

function fresh(probeMs?: number) {
	const hub = new EventHub({
		driver: () => mock,
		socketDir: join(home, "sock"),
	});
	const svc = new ClaudeViewService({
		driver: () => ({
			runScript: (options) => mockRun(options),
			readClaudeTranscript: (options) => {
				if (!mock.readClaudeTranscript) throw new Error("no reader");
				return mock.readClaudeTranscript(options);
			},
		}),
		events: hub,
		...(probeMs !== undefined ? { limits: { probeMs } } : {}),
	});
	stopAfter.push(async () => {
		svc.stop();
		await hub.stop();
	});
	return { hub, svc };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(test: () => boolean, ms: number, what: string) {
	const end = Date.now() + ms;
	while (!test()) {
		if (Date.now() > end) throw new Error(`${what}: not within ${ms} ms`);
		await sleep(10);
	}
}

/** Everything a viewer receives, collected while it waits for something. */
function watch(handle: { drain(): ViewMessage[] }) {
	const all: ViewMessage[] = [];
	const take = () => {
		all.push(...handle.drain());
	};
	return {
		all,
		take,
		async until(
			test: (all: ViewMessage[]) => boolean,
			ms: number,
			what: string,
		) {
			await until(
				() => {
					take();
					return test(all);
				},
				ms,
				what,
			);
		},
	};
}

const statusOf = (m: ViewMessage): LiveStatus | undefined =>
	m.type === "status" || m.type === "snapshot" ? m.status : undefined;

/** The installed neo-event.sh, under /bin/sh, with this input. Resolves when it has exited. */
function runHook(
	event: string,
	session: string,
	extra: Record<string, unknown> = {},
	hookEnv: Record<string, string> = {},
): Promise<void> {
	return new Promise((resolve, reject) => {
		const child = spawn("/bin/sh", [hookPath()], {
			env: { ...env, ...hookEnv },
			stdio: ["pipe", "ignore", "ignore"],
		});
		child.on("error", reject);
		child.on("close", () => resolve());
		child.stdin.end(
			JSON.stringify({
				hook_event_name: event,
				session_id: session,
				cwd: "/work/demo",
				transcript_path: `/home/x/${PATH_A}`,
				...extra,
			}),
		);
	});
}

describe("plugin end to end (fakes)", () => {
	it("a running session gets the plugin without restart: install, then Load types /reload-plugins into its pane", async () => {
		await installPlugin(run, undefined, "This host");
		expect(await pluginStatus(run, undefined, new Set())).toMatchObject({
			state: "installed",
			running: 1,
			notLoaded: 1,
		});
		expect(await reloadMachine(run, undefined, [ID])).toEqual([
			{ id: ID, outcome: "sent" },
		]);
		expect(tmuxLog()).toEqual(
			expect.arrayContaining([
				expect.stringContaining("paste-buffer -p -d"),
				expect.stringContaining(`send-keys -t %3 Enter`),
				expect.stringContaining("<</reload-plugins"),
			]),
		);
		expect((await pluginStatus(run, undefined, new Set())).notLoaded).toBe(0);
	});

	it.skipIf(!ready)("waiting for you shows within a second", async () => {
		await ensureInstalled();
		await writeTranscripts();
		const { hub, svc } = fresh();
		const handle = await svc.open("host", ID);
		const view = watch(handle);
		view.take();
		await until(
			() => hub.transport("host") === "socket",
			15_000,
			"the socket link",
		);
		const started = performance.now();
		await runHook("PermissionRequest", A);
		await view.until(
			(all) => all.some((m) => statusOf(m)?.state === "waiting"),
			3_000,
			"the waiting status",
		);
		const ms = performance.now() - started;
		console.info(
			`exit-plugin: waiting shown ${ms.toFixed(0)} ms after the hook ran`,
		);
		expect(ms).toBeLessThan(1_000);
		const status = view.all.map(statusOf).find((s) => s?.state === "waiting");
		expect(status?.waitingFor).toBe("permission prompt");
		handle.close();
	});

	it.skipIf(!ready)(
		"/clear switches threads by event, not by polling",
		async () => {
			await ensureInstalled();
			await writeTranscripts();
			// probeMs 60 s: no probe runs during the test, and the canned probe keeps naming A
			const { hub, svc } = fresh(60_000);
			const handle = await svc.open("host", ID);
			const view = watch(handle);
			view.take();
			expect(handle.sessionId).toBe(A);
			await until(
				() => hub.transport("host") === "socket",
				15_000,
				"the socket link",
			);
			const started = performance.now();
			await runHook("SessionEnd", A, { reason: "clear" });
			await runHook(
				"SessionStart",
				B,
				{ source: "clear", transcript_path: `/home/x/${PATH_B}` },
				{ TMUX_PANE: "%3", TMUX: "/tmp/tmux-501/neo,777,0" },
			);
			await view.until(
				(all) => all.some((m) => m.type === "snapshot" && m.sessionId === B),
				3_000,
				"the snapshot of the new session",
			);
			const ms = performance.now() - started;
			console.info(
				`exit-plugin: /clear followed ${ms.toFixed(0)} ms after the hooks started`,
			);
			expect(ms).toBeLessThan(1_000);
			expect(handle.sessionId).toBe(B);
			handle.close();
		},
	);

	it.skipIf(!ready)(
		"without the socket the spool carries the events within its drain interval",
		async () => {
			await ensureInstalled();
			await writeTranscripts();
			// the key refuses forwarding (the mock answers like sshd does for a key without port-forwarding)
			keyOptions = "restrict,pty";
			// a file an earlier test's relay left behind is not what this one is about
			rmSync(spoolSocket(), { force: true });
			const { hub, svc } = fresh();
			const handle = await svc.open("host", ID);
			const view = watch(handle);
			view.take();
			// like sshd, the mock makes no socket for a refused forward: the hook finds none
			await new Promise((r) => setTimeout(r, 300));
			expect(existsSync(spoolSocket())).toBe(false);
			const started = performance.now();
			await runHook("PermissionRequest", A);
			await view.until(
				(all) => all.some((m) => statusOf(m)?.state === "waiting"),
				2_500,
				"the waiting status through the spool",
			);
			console.info(
				`exit-plugin: spool delivered after ${(performance.now() - started).toFixed(0)} ms`,
			);
			expect(hub.transport("host")).toBe("spool");
			handle.close();
		},
	);

	it.skipIf(!ready)(
		"no event, hub state or status message carries a prompt, and no status a path",
		async () => {
			await ensureInstalled();
			await writeTranscripts();
			const { hub, svc } = fresh();
			const heard: unknown[] = [];
			hub.subscribe("host", (event) => heard.push(event));
			const handle = await svc.open("host", ID);
			const view = watch(handle);
			view.take();
			await until(
				() => hub.transport("host") === "socket",
				15_000,
				"the socket link",
			);
			await runHook("UserPromptSubmit", A, {
				prompt: "SECRET-PROMPT do the thing",
				cwd: "/work/SECRET",
			});
			await runHook("PermissionRequest", A, {
				cwd: "/work/SECRET",
				tool_name: "Bash",
				tool_input: { command: "echo SECRET-PROMPT" },
			});
			await view.until(
				(all) => all.some((m) => statusOf(m)?.state === "waiting"),
				3_000,
				"the waiting status",
			);
			expect(heard.length).toBeGreaterThanOrEqual(2);
			expect(JSON.stringify(heard)).not.toContain("SECRET-PROMPT");
			expect(JSON.stringify(hub.hookState("host", A))).not.toContain(
				"SECRET-PROMPT",
			);
			expect(JSON.stringify(view.all)).not.toContain("SECRET-PROMPT");
			const statuses = view.all.map(statusOf).filter((s) => s !== undefined);
			expect(statuses.length).toBeGreaterThan(0);
			expect(JSON.stringify(statuses)).not.toContain("/work");
			handle.close();
		},
	);
});
