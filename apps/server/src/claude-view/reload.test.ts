import { spawn } from "node:child_process";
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
import type { RunScriptOptions } from "@neo/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HookLiveState } from "./plugin/spool.js";
import { PROBE_SCRIPT, type RunScript } from "./probe.js";
import {
	MAX_RELOAD_SESSIONS,
	RELOAD_TEXT,
	reloadMachine,
	reloadSession,
} from "./reload.js";
import {
	ENTER_SCRIPT,
	LOOK_SCRIPT,
	PASTE_SCRIPT,
	RECORD_SCRIPT,
} from "./tmux-scripts.js";

// Load runs the real programs of tmux-scripts.ts under /bin/sh with the stub `tmux` of fixtures/stub-tmux.sh on PATH (it logs what
// is typed and answers from files; a paste lands in the prompt line). No tmux and no Claude Code runs. The probe is a canned answer,
// and the Claude process of the registry is this very test process, so that `kill -0` finds it alive.

const HERE = dirname(fileURLToPath(import.meta.url));
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PID = process.pid;
const ID = "abcdefghij";
const RULE = "-".repeat(30);
const IDLE = ["fake", RULE, "❯ ", RULE].join("\n");
const DRAFT = ["fake", RULE, "❯ hello", RULE].join("\n");
const DIALOG = [
	"Bash command",
	"  echo hi",
	"Do you want to proceed?",
	"❯ 1. Yes",
	"  2. No",
	"Esc to cancel",
].join("\n");

let home: string;
let stub: string;
let env: Record<string, string>;
let registry: "busy" | "idle" | "waiting" | "none";
let calls: RunScriptOptions[];

const setScreen = (text: string) => writeFileSync(join(stub, "screen"), text);
const setMode = (mode: string) => writeFileSync(join(stub, "mode"), mode);
const writeRegistry = () => {
	const dir = join(home, ".claude", "sessions");
	mkdirSync(dir, { recursive: true });
	if (registry === "none") rmSync(join(dir, `${PID}.json`), { force: true });
	else
		writeFileSync(
			join(dir, `${PID}.json`),
			JSON.stringify({
				pid: PID,
				sessionId: A,
				cwd: "/work/demo",
				startedAt: 1,
				status: registry,
				...(registry === "waiting" ? { waitingFor: "permission prompt" } : {}),
			}),
		);
};

beforeEach(() => {
	home = mkdtempSync("/tmp/cv-");
	const bin = join(home, "bin");
	stub = join(home, "stub");
	mkdirSync(bin);
	mkdirSync(stub);
	copyFileSync(join(HERE, "fixtures", "stub-tmux.sh"), join(bin, "tmux"));
	copyFileSync(join(HERE, "fixtures", "stub-ps.sh"), join(bin, "ps"));
	chmodSync(join(bin, "ps"), 0o755);
	chmodSync(join(bin, "tmux"), 0o755);
	writeFileSync(join(stub, "log"), "");
	env = {
		PATH: `${bin}:/usr/bin:/bin`,
		HOME: home,
		STUB_DIR: stub,
		STUB_ID: ID,
		STUB_PANE_PID: String(PID),
	};
	setMode("0");
	setScreen(IDLE);
	registry = "idle";
	calls = [];
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

const probeAnswer = () =>
	[
		"pane 100 %3 777",
		...(registry === "none"
			? []
			: [
					`reg ${JSON.stringify({ pid: PID, sessionId: A, cwd: "/work/demo", startedAt: 1, status: registry })}`,
				]),
		"ps 100 1",
		`ps ${PID} 100`,
		"end",
		"",
	].join("\n");

function sh(
	script: string,
	args: string[] = [],
	stdin = "",
): Promise<{ code: number | null; stdout: string }> {
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", ["-c", script, "neo-script", ...args], {
			env,
		});
		let stdout = "";
		child.stdout.on("data", (d) => {
			stdout += d;
		});
		child.on("close", (code) => resolve({ code, stdout }));
		child.stdin.end(stdin);
	});
}

const run: RunScript = async (options) => {
	calls.push(options);
	if (options.script === PROBE_SCRIPT)
		return { code: 0, stdout: probeAnswer(), stderr: "" };
	writeRegistry();
	const r = await sh(options.script, options.args, options.stdin);
	return { code: r.code ?? 0, stdout: r.stdout, stderr: "" };
};
const quick = { sleep: async () => {} };
const load = (opts: Parameters<typeof reloadSession>[3] = {}) =>
	reloadSession(run, undefined, ID, { ...quick, ...opts });

/** What was typed or pasted: the writing calls of the stub tmux only. */
const stubLog = () =>
	readFileSync(join(stub, "log"), "utf8")
		.split("\n")
		.filter((l) => /load-buffer|paste-buffer|send-keys|^<</.test(l));

describe("Load into running sessions", () => {
	it("pastes /reload-plugins into an idle pane with an empty prompt and records the session", async () => {
		expect(await load()).toEqual({ id: ID, outcome: "sent" });
		const lines = stubLog();
		expect(lines).toHaveLength(4);
		expect(lines[0]).toMatch(
			/^-u -L neo load-buffer -b neo-cv-[a-z0-9]{12} -$/,
		);
		expect(lines[1]).toBe(`<<${RELOAD_TEXT}`);
		expect(lines[2]).toMatch(
			/^-u -L neo paste-buffer -p -d -b neo-cv-[a-z0-9]{12} -t %3$/,
		);
		expect(lines[3]).toBe(`-u -L neo send-keys -t %3 Enter`);
		expect(
			readFileSync(join(home, ".local/state/neo/claude/reloaded"), "utf8"),
		).toBe(`${A}\n`);
		expect(RELOAD_TEXT).toBe("/reload-plugins");
		// the fixed text is on stdin, never an argument
		const paste = calls.find((c) => c.stdin !== undefined);
		expect(paste?.stdin).toBe("/reload-plugins");
		expect(JSON.stringify(calls.map((c) => c.args))).not.toContain("reload");
		expect(calls.at(-1)?.script).toBe(RECORD_SCRIPT);
		expect(calls.at(-1)?.args).toEqual([A]);
	});

	it("types nothing when the pane named by the probe no longer holds the Claude (a teammate's pane, a shell) or the probe named no pane", async () => {
		writeFileSync(join(stub, "pane-pid"), "99999");
		expect((await load()).outcome).toBe("no-claude");
		expect(stubLog()).toEqual([]);
		rmSync(join(stub, "pane-pid"));
		// a probe line without the tmux server's pid is the old form: the machine did not say which server
		const old = probeAnswer;
		const plain: RunScript = async (options) =>
			options.script === PROBE_SCRIPT
				? {
						code: 0,
						stdout: old().replace("pane 100 %3 777", "pane 100 %3"),
						stderr: "",
					}
				: run(options);
		expect((await reloadSession(plain, undefined, ID, quick)).outcome).toBe(
			"no-claude",
		);
		expect(stubLog()).toEqual([]);
	});

	it("never types into a busy pane, a draft, a dialog, copy mode or an unreadable screen", async () => {
		const outcome = async () => (await load()).outcome;
		registry = "busy";
		expect(await outcome()).toBe("busy");
		registry = "waiting";
		expect(await outcome()).toBe("waiting");
		registry = "idle";
		setScreen(DRAFT);
		expect(await outcome()).toBe("draft");
		setScreen(DIALOG);
		expect(await outcome()).toBe("waiting");
		setScreen(IDLE);
		setMode("1");
		expect(await outcome()).toBe("copy-mode");
		setMode("0");
		setScreen("garbage");
		expect(await outcome()).toBe("unreadable");
		setScreen("");
		expect(await outcome()).toBe("unreadable");
		setScreen(["fake", "esc to interrupt", RULE, "❯ ", RULE].join("\n"));
		expect(await outcome()).toBe("busy");
		registry = "none";
		setScreen(IDLE);
		expect(await outcome()).toBe("no-claude");
		expect(stubLog()).toEqual([]);
		expect(existsSync(join(home, ".local/state/neo/claude/reloaded"))).toBe(
			false,
		);
	});

	it("the real Claude Code 2.1.353 idle screen: the prompt is a ❯ and a no-break space, the cursor a reversed blank, a status line under the box", async () => {
		const rule = "─".repeat(100);
		setScreen(
			[
				" ▐▛███▛█   Claude Code v2.1.353",
				"▝▜██████▀  Haiku 5.5 · API Usage Billing",
				rule,
				"\x1b[39m❯ \x1b[7m \x1b[0m",
				rule,
				"  ⏸ manual mode on · ? for shortcuts",
			].join("\n"),
		);
		expect((await load()).outcome).toBe("sent");
		// the same screen with a draft in it is not idle
		setScreen(
			[rule, "\x1b[39m❯ hello\x1b[7m \x1b[0m", rule, "  status"].join("\n"),
		);
		expect((await load()).outcome).toBe("draft");
	});

	it("a fresh hook state decides with the registry: a hook that says waiting or busy blocks the paste", async () => {
		const hook = (status: HookLiveState["status"]): HookLiveState => ({
			session: A,
			status,
			...(status === "waiting" ? { waitingFor: "permission prompt" } : {}),
			pausedForBackground: false,
			agents: [],
			lastEvent: "Notification",
			updatedAt: Date.now() / 1000,
		});
		registry = "idle";
		const out = async (state: HookLiveState | undefined) =>
			(await load({ hook: (id) => (id === A ? state : undefined) })).outcome;
		expect(await out(hook("waiting"))).toBe("waiting");
		expect(await out(hook("busy"))).toBe("busy");
		expect(stubLog()).toEqual([]);
		expect(await out(hook("idle"))).toBe("sent");
		expect(await out(undefined)).toBe("sent");
	});

	it("the hook state is read again at the second look: a permission request that arrived during the paste stops the Enter", async () => {
		let reads = 0;
		const hook = (id: string): HookLiveState | undefined => {
			reads += 1;
			return id === A && reads >= 2
				? {
						session: A,
						status: "waiting",
						waitingFor: "permission prompt",
						pausedForBackground: false,
						agents: [],
						lastEvent: "PermissionRequest",
						updatedAt: Date.now() / 1000,
					}
				: undefined;
		};
		expect(await load({ hook })).toEqual({
			id: ID,
			outcome: "waiting",
			pasted: true,
		});
		expect(stubLog().some((l) => l.includes("send-keys"))).toBe(false);
	});

	it("a dialog that opens during the paste or right before Enter is not answered", async () => {
		writeFileSync(join(stub, "dialog-on-paste"), DIALOG);
		expect((await load()).outcome).toBe("waiting");
		expect(stubLog().some((l) => l.includes("send-keys"))).toBe(false);
		rmSync(join(stub, "dialog-on-paste"));
		setScreen(IDLE);
		// the registry turns to waiting between the second look and the key: the program's own veto
		const racing: RunScript = async (o) => {
			if (o.script === ENTER_SCRIPT) registry = "waiting";
			return run(o);
		};
		const r = await reloadSession(racing, undefined, ID, quick);
		expect(r.outcome).toBe("waiting");
		expect(stubLog().some((l) => l.includes("send-keys"))).toBe(false);
	});

	it("says unreachable when the machine does not answer, at the probe or later", async () => {
		const down: RunScript = async () => {
			throw new Error("ssh: no route");
		};
		expect(await reloadSession(down, undefined, ID, quick)).toEqual({
			id: ID,
			outcome: "unreachable",
		});
		const half: RunScript = async (o) => {
			if (o.script === PROBE_SCRIPT) return run(o);
			throw new Error("ssh: dropped");
		};
		expect((await reloadSession(half, undefined, ID, quick)).outcome).toBe(
			"unreachable",
		);
		expect(stubLog()).toEqual([]);
	});

	it("is sent even when only the record fails", async () => {
		const noRecord: RunScript = async (o) => {
			if (o.script === RECORD_SCRIPT) throw new Error("ssh: dropped");
			return run(o);
		};
		expect((await reloadSession(noRecord, undefined, ID, quick)).outcome).toBe(
			"sent",
		);
	});

	it("loads several sessions one after the other and refuses more than 32", async () => {
		const results = await reloadMachine(run, undefined, [ID, ID], quick);
		expect(results).toEqual([
			{ id: ID, outcome: "sent" },
			{ id: ID, outcome: "sent" },
		]);
		const before = calls.length;
		const many = Array.from(
			{ length: MAX_RELOAD_SESSIONS + 1 },
			(_, i) => `${"abcdefghi"}${String.fromCharCode(97 + (i % 26))}`,
		);
		await expect(reloadMachine(run, undefined, many)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls.length).toBe(before);
		await expect(reloadMachine(run, undefined, ["../x"])).rejects.toMatchObject(
			{
				code: "INVALID",
			},
		);
		await expect(reloadSession(run, undefined, "../x")).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	it("runs the pane's steps inside the lock it is given, so a chat message never interleaves with them", async () => {
		const order: string[] = [];
		const label = (script: string) =>
			script === PROBE_SCRIPT
				? "probe"
				: script === LOOK_SCRIPT
					? "look"
					: script === PASTE_SCRIPT
						? "paste"
						: script === ENTER_SCRIPT
							? "enter"
							: "record";
		const tracking: RunScript = async (o) => {
			order.push(label(o.script));
			return run(o);
		};
		const lock = async <T>(id: string, fn: () => Promise<T>) => {
			order.push(`lock ${id}`);
			try {
				return await fn();
			} finally {
				order.push("unlock");
			}
		};
		const r = await reloadSession(tracking, undefined, ID, { ...quick, lock });
		expect(r.outcome).toBe("sent");
		expect(order).toEqual([
			"probe",
			`lock ${ID}`,
			"look",
			"paste",
			"look",
			"enter",
			"unlock",
			"record",
		]);
	});

	it("says pasted when the text was typed but Enter was not pressed, and not when nothing was typed", async () => {
		writeFileSync(join(stub, "dialog-on-paste"), DIALOG);
		expect(await load()).toEqual({ id: ID, outcome: "waiting", pasted: true });
		rmSync(join(stub, "dialog-on-paste"));
		setScreen(IDLE);
		registry = "busy";
		expect(await load()).toEqual({ id: ID, outcome: "busy" });
	});

	it("passes the machine as the driver target and nothing for the host", async () => {
		await reloadSession(run, "dev-box", ID, quick);
		expect(calls.every((c) => c.target === "dev-box")).toBe(true);
		calls = [];
		await load();
		expect(calls.every((c) => !("target" in c))).toBe(true);
	});
});
