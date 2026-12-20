import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createRealHostShell,
	HOST_SHELL_MAX_TIMEOUT_MS,
	type HostShellConnection,
	KILL_SCRIPT,
	printable,
	type RealHostShellOptions,
	RUN_SCRIPT,
} from "./host-exec.js";

// The host shell's runner. The transport is replaced by a local `sh -c <remote string>`, which reads the string exactly as sshd's shell
// would; everything else is the real code: the wrapper script, the process group, the signals. Every command is a harmless `sleep`,
// `echo` or `seq` in a temporary folder, and every test ends the processes it started.

const HOST = { loginUser: "tester", identity: undefined as never };
const PATH = process.env.PATH ?? "/usr/bin:/bin";

let dir: string;
let remotes: string[];
let disposed: number;
const started: number[] = [];

/** Starts the remote string in a local shell. The environment holds a "secret" the command must not see. */
function local(extraEnv: Record<string, string> = {}) {
	return async (remote: string): Promise<HostShellConnection> => {
		remotes.push(remote);
		const child = spawn("/bin/sh", ["-c", remote], {
			stdio: ["ignore", "pipe", "pipe"],
			env: { PATH, NEO_TEST_SECRET: "hunter2", HOME: dir, ...extraEnv },
		});
		return {
			child,
			async done() {
				disposed++;
			},
		};
	};
}

function shell(options: Partial<RealHostShellOptions> = {}) {
	return createRealHostShell({
		...HOST,
		connect: local(),
		pidDir: dir,
		retryMs: 20,
		...options,
	});
}

let counter = 0;
const uuid = () =>
	`00000000-0000-4000-8000-${String(++counter).padStart(12, "0")}`;

function call(
	command: string,
	extra: Partial<Parameters<ReturnType<typeof shell>["run"]>[0]> = {},
) {
	return {
		id: uuid(),
		command,
		timeoutMs: 20_000,
		maxOutputBytes: 64 * 1024,
		signal: new AbortController().signal,
		...extra,
	};
}

const alive = (pid: number) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};
async function until(check: () => boolean, ms = 5000) {
	const end = Date.now() + ms;
	while (Date.now() < end) {
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	throw new Error("timed out");
}
/** The pids a test command wrote, one per line. */
const pidsOf = (file: string) =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map(Number)
				.filter((pid) => Number.isInteger(pid) && pid > 1)
		: [];

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "neo-host-exec-")));
	remotes = [];
	disposed = 0;
	started.length = 0;
});
afterEach(() => {
	// Whatever a test left running (a failing assertion must not leave sleepers behind).
	for (const pid of [...started, ...pidsOf(join(dir, "pids"))]) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	rmSync(dir, { recursive: true, force: true });
});

describe("running a command", () => {
	test("echo ok: exit code 0 and the output", async () => {
		const result = await shell().run(call("echo ok"));
		expect(result).toMatchObject({
			status: "exited",
			exitCode: 0,
			output: "ok\n",
			truncated: false,
			ended: true,
		});
		expect(disposed).toBe(remotes.length);
	});

	test("the exit code is reported, and standard error comes with the output", async () => {
		const result = await shell().run(call("echo out; echo err >&2; exit 7"));
		expect(result.status).toBe("exited");
		expect(result.exitCode).toBe(7);
		expect(result.output).toContain("out\n");
		expect(result.output).toContain("err\n");
	});

	test("the command keeps the default SIGPIPE: the left side of `yes | head -n 1` ends by it (141) and nothing hangs", async () => {
		// The wrapper ignores PIPE for itself and its watchdog, but only after the command was forked: an ignored signal is inherited,
		// so moving the trap above the fork would hand `yes` an ignored PIPE: its write to the closed pipe would fail with EPIPE and it
		// would exit 1 ("Broken pipe") instead of dying by the signal. 141 is 128 + 13 (SIGPIPE), so only a default PIPE gives it.
		const result = await shell().run(
			call('yes | head -n 1 >/dev/null; echo "${PIPESTATUS[0]}"', {
				timeoutMs: 20_000,
			}),
		);
		expect(result).toMatchObject({ status: "exited", exitCode: 0 });
		expect(result.output).toBe("141\n");
	});

	test("a command that is not found says so with exit 127", async () => {
		const result = await shell().run(call("neo-no-such-command-xyz"));
		expect(result.exitCode).toBe(127);
		expect(result.output).toContain("neo-no-such-command-xyz");
	});

	test("the command is one argument: quotes, substitutions and newlines are its own text", async () => {
		const hostile =
			"printf '%s|' 'a b' \"$(echo X)\" `echo Y` $HOME; echo; echo 'it'\\''s'";
		const result = await shell().run(call(hostile));
		expect(result.output).toContain("a b|X|Y|");
		expect(result.output).toContain("it's");
		// Nothing of the command is in the fixed script: the last word of the remote string carries it, quoted.
		const remote = remotes[0] ?? "";
		const scriptEnd = remote.indexOf("neo-host-shell");
		expect(remote.slice(0, scriptEnd)).not.toContain("printf '%s|'");
		expect(remote.slice(0, scriptEnd)).toContain(RUN_SCRIPT.slice(0, 40));
		expect(remote.startsWith("'bash' '-c' '")).toBe(true);
	});

	test("the same wrapper runs every command; only the arguments differ", async () => {
		const shellRunner = shell();
		await shellRunner.run(call("echo one"));
		await shellRunner.run(call("echo two; rm -rf /nonexistent-neo-test"));
		const [a, b] = remotes;
		const script = (remote: string) =>
			remote.slice(0, remote.indexOf("'neo-host-shell'"));
		expect(script(a ?? "")).toBe(script(b ?? ""));
	});

	test("the command has no input: a program that reads stdin sees the end at once", async () => {
		const result = await shell().run(call("cat; echo after"));
		expect(result).toMatchObject({ status: "exited", exitCode: 0 });
		expect(result.output).toBe("after\n");
	});

	test("the environment is clean: no variable of the server reaches the command", async () => {
		const result = await shell().run(
			call('env | sort; echo "secret=[$NEO_TEST_SECRET]"'),
		);
		expect(result.output).toContain("secret=[]");
		expect(result.output).not.toContain("hunter2");
		expect(result.output).not.toContain("NEO_TEST_SECRET");
		expect(result.output).toContain("PATH=/usr/local/sbin:/usr/local/bin");
		expect(result.output).toContain(`HOME=${dir}`);
		expect(result.output).toContain("TERM=dumb");
	});

	test("the folder: a command runs in it; a missing one is told", async () => {
		const work = join(dir, "work");
		mkdirSync(work);
		const inside = await shell().run(call("pwd", { cwd: work }));
		expect(inside.output).toBe(`${work}\n`);
		const missing = await shell().run(
			call("echo no", { cwd: join(dir, "nope") }),
		);
		expect(missing.exitCode).toBe(125);
		expect(missing.output).toContain("cannot be opened");
		expect(missing.output).not.toContain("no\n");
	});

	test("a folder that is not an absolute plain path is refused before anything runs", async () => {
		for (const cwd of [
			"relative",
			"~/x",
			"/tmp/a\nb",
			"/tmp/a\0b",
			`/${"x".repeat(5000)}`,
		]) {
			await expect(shell().run(call("echo x", { cwd }))).rejects.toThrow(
				NeoError,
			);
		}
		expect(remotes).toEqual([]);
	});

	test("input out of range is refused before anything runs", async () => {
		const bad = [
			call("echo x", { id: "not-a-uuid" }),
			call(""),
			call("   "),
			call("echo \0"),
			call("x".repeat(100_001)),
			call("echo x", { timeoutMs: 0 }),
			call("echo x", { timeoutMs: HOST_SHELL_MAX_TIMEOUT_MS + 1 }),
			call("echo x", { timeoutMs: 1.5 }),
			call("echo x", { maxOutputBytes: 0 }),
			call("echo x", { maxOutputBytes: 2 * 1024 * 1024 }),
		];
		for (const input of bad)
			await expect(shell().run(input)).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(remotes).toEqual([]);
	});

	test("an already stopped call never starts", async () => {
		const controller = new AbortController();
		controller.abort();
		const result = await shell().run(
			call("echo x", { signal: controller.signal }),
		);
		expect(result).toMatchObject({
			status: "stopped",
			exitCode: null,
			output: "",
		});
		expect(remotes).toEqual([]);
	});
});

describe("the output", () => {
	test("the cap keeps the tail and says how much there was", async () => {
		const result = await shell().run(
			call("seq 1 100000", { maxOutputBytes: 1000 }),
		);
		expect(result.status).toBe("exited");
		expect(result.truncated).toBe(true);
		expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(1000);
		expect(result.output.endsWith("99999\n100000\n")).toBe(true);
		expect(result.outputBytes).toBe(588_895);
	});

	test("output within the cap is whole", async () => {
		const result = await shell().run(
			call("seq 1 10", { maxOutputBytes: 1000 }),
		);
		expect(result.truncated).toBe(false);
		expect(result.output.split("\n").filter(Boolean)).toHaveLength(10);
	});

	test("more than the hard limit ends the command (flooded) and its group is gone", async () => {
		const pids = join(dir, "pids");
		const result = await shell({ maxTotalBytes: 200_000 }).run(
			call(`echo $$ > '${pids}'; yes`),
		);
		expect(result.status).toBe("flooded");
		expect(result.ended).toBe(true);
		for (const pid of pidsOf(pids)) await until(() => !alive(pid));
	});

	test("terminal control codes and non-printing characters are removed", () => {
		expect(
			printable(
				Buffer.from("\u001b[31mred\u001b[0m\r\nnext\rlast\u0000\u0007x"),
				false,
			),
		).toBe("red\nnext\nlastx");
		expect(printable(Buffer.from("tab\there\n"), false)).toBe("tab\there\n");
		// a cut in the middle of a character drops the broken start
		const euro = Buffer.from("€€");
		expect(printable(euro.subarray(1), true)).toBe("€");
	});
});

describe("the time limit", () => {
	test("a command over the limit is ended with its group and reported", async () => {
		const pids = join(dir, "pids");
		const began = Date.now();
		const result = await shell().run(
			call(
				`sleep 300 & echo $! >> '${pids}'; echo $$ >> '${pids}'; sleep 301`,
				{
					timeoutMs: 400,
				},
			),
		);
		expect(result.status).toBe("timeout");
		expect(result.ended).toBe(true);
		expect(Date.now() - began).toBeLessThan(7000);
		const group = pidsOf(pids);
		expect(group).toHaveLength(2);
		for (const pid of group) await until(() => !alive(pid));
	});

	test("output printed before the limit is kept", async () => {
		const result = await shell().run(
			call("echo before; sleep 300", { timeoutMs: 600 }),
		);
		expect(result.status).toBe("timeout");
		expect(result.output).toBe("before\n");
	});
});

describe("Stop", () => {
	/** A command that starts a child in its group and records both pids. */
	const twoSleepers = (pids: string, prefix = "") =>
		`${prefix}sleep 300 & echo $! >> '${pids}'; echo $$ >> '${pids}'; wait`;

	test("the whole process group dies and the call returns promptly", async () => {
		const pids = join(dir, "pids");
		const controller = new AbortController();
		const running = shell().run(
			call(twoSleepers(pids), { signal: controller.signal }),
		);
		await until(() => pidsOf(pids).length === 2);
		const group = pidsOf(pids);
		expect(group.every(alive)).toBe(true);
		const began = Date.now();
		controller.abort();
		const result = await running;
		expect(Date.now() - began).toBeLessThan(5000);
		expect(result.status).toBe("stopped");
		expect(result.ended).toBe(true);
		for (const pid of group) expect(alive(pid)).toBe(false);
	});

	// Debian's `sh` is dash: the kill script (run by `sh`) must work there, not only under bash.
	test.skipIf(!existsSync("/bin/dash"))(
		"the group is ended when `sh` is dash",
		async () => {
			const bin = join(dir, "bin");
			mkdirSync(bin);
			symlinkSync("/bin/dash", join(bin, "sh"));
			const pids = join(dir, "pids");
			const controller = new AbortController();
			const connect = async (remote: string): Promise<HostShellConnection> => ({
				child: spawn("/bin/dash", ["-c", remote], {
					stdio: ["ignore", "pipe", "pipe"],
					env: { PATH: `${bin}:${PATH}`, HOME: dir },
				}),
				async done() {},
			});
			const running = shell({ connect }).run(
				call(twoSleepers(pids), { signal: controller.signal }),
			);
			await until(() => pidsOf(pids).length === 2);
			const group = pidsOf(pids);
			controller.abort();
			const result = await running;
			expect(result).toMatchObject({ status: "stopped", ended: true });
			for (const pid of group) await until(() => !alive(pid));
		},
	);

	test("a command that ignores TERM is killed after the grace period", async () => {
		const pids = join(dir, "pids");
		const controller = new AbortController();
		const running = shell({ graceMs: 400 }).run(
			call(twoSleepers(pids, "trap '' TERM; "), { signal: controller.signal }),
		);
		await until(() => pidsOf(pids).length === 2);
		const group = pidsOf(pids);
		const began = Date.now();
		controller.abort();
		const result = await running;
		expect(result.status).toBe("stopped");
		expect(result.ended).toBe(true);
		// TERM was ignored: the grace period passed, then KILL
		expect(Date.now() - began).toBeGreaterThanOrEqual(350);
		expect(Date.now() - began).toBeLessThan(5000);
		for (const pid of group) await until(() => !alive(pid));
	});

	test("a Stop that comes before the group's pid is written still ends the command", async () => {
		const pids = join(dir, "pids");
		const controller = new AbortController();
		const running = shell().run(
			call(`echo $$ >> '${pids}'; sleep 300`, { signal: controller.signal }),
		);
		// at once: the wrapper may not have written its pid file yet
		setTimeout(() => controller.abort(), 1);
		const result = await running;
		expect(result.status).toBe("stopped");
		expect(result.ended).toBe(true);
		for (const pid of pidsOf(pids)) await until(() => !alive(pid));
	});

	test("the call returns after the wait limit even when the group cannot be reached", async () => {
		// The signalling calls fail (the connection for them is refused), so only the local cut is left.
		let first = true;
		const connect = async (remote: string) => {
			if (first) {
				first = false;
				return local()(remote);
			}
			throw new Error("no connection");
		};
		const pids = join(dir, "pids");
		const controller = new AbortController();
		const running = createRealHostShell({
			...HOST,
			connect,
			pidDir: dir,
			retryMs: 20,
			graceMs: 150,
			killMs: 150,
			exitWaitMs: 600,
		}).run(call(twoSleepers(pids), { signal: controller.signal }));
		await until(() => pidsOf(pids).length === 2);
		const began = Date.now();
		controller.abort();
		const result = await running;
		expect(Date.now() - began).toBeLessThan(3000);
		expect(result.status).toBe("stopped");
		// the connection was cut by us, so the group is not confirmed gone
		expect(result.ended).toBe(false);
		// clean up what we deliberately left
		for (const pid of pidsOf(pids)) {
			try {
				process.kill(pid, "SIGKILL");
			} catch {
				// gone
			}
		}
	});
});

describe("what the command left behind", () => {
	test("a background job ends with the command; the call does not wait for it", async () => {
		const pids = join(dir, "pids");
		const began = Date.now();
		const result = await shell().run(
			call(`sleep 300 & echo $! > '${pids}'; echo done`),
		);
		expect(result).toMatchObject({
			status: "exited",
			exitCode: 0,
			output: "done\n",
		});
		expect(Date.now() - began).toBeLessThan(6000);
		for (const pid of pidsOf(pids)) await until(() => !alive(pid), 4000);
	});

	test("no pid file is left after the command, finished or stopped", async () => {
		const controller = new AbortController();
		await shell().run(call("echo x"));
		const running = shell().run(
			call("sleep 300", { signal: controller.signal }),
		);
		await until(() => remotes.length === 2);
		await new Promise((resolve) => setTimeout(resolve, 300));
		controller.abort();
		await running;
		expect(readdirSync(dir).filter((name) => name.endsWith(".pid"))).toEqual(
			[],
		);
	});
});

describe("ssh failing", () => {
	test("ssh's own failure is an unavailable error with a fit message", async () => {
		const connect = async (): Promise<HostShellConnection> => ({
			child: spawn(
				"/bin/sh",
				[
					"-c",
					"printf 'Permission denied (publickey).\\n\\033[31m' >&2; exit 255",
				],
				{ stdio: ["ignore", "pipe", "pipe"] },
			),
			async done() {},
		});
		const error = await createRealHostShell({ ...HOST, connect, pidDir: dir })
			.run(call("echo x"))
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error).toMatchObject({ code: "UNAVAILABLE" });
		expect((error as Error).message).toContain("Permission denied");
		expect((error as Error).message).not.toContain("\u001b");
	});

	test("a connection that cannot be opened is passed on, and nothing runs", async () => {
		const connect = async () => {
			throw new Error("the vault is locked");
		};
		await expect(
			createRealHostShell({ ...HOST, connect, pidDir: dir }).run(
				call("echo x"),
			),
		).rejects.toThrow("the vault is locked");
	});

	test("an exit code of 255 from the command itself, when we ended it, is not ssh failing", async () => {
		const controller = new AbortController();
		const running = shell().run(
			call("trap 'exit 255' TERM; sleep 300 & wait", {
				signal: controller.signal,
			}),
		);
		await until(() => remotes.length === 1);
		await new Promise((resolve) => setTimeout(resolve, 300));
		controller.abort();
		const result = await running;
		expect(result.status).toBe("stopped");
	});
});

describe("the scripts", () => {
	test("the kill script refuses a pid file with anything but a pid in it", async () => {
		const file = join(dir, "bad.pid");
		for (const text of ["", "abc\n", "1\n", "0\n", "12 34\n", "-1\n"]) {
			writeFileSync(file, text);
			const code = await new Promise<number | null>((resolve) => {
				const child = spawn("/bin/sh", [
					"-c",
					KILL_SCRIPT,
					"kill",
					file,
					"TERM",
				]);
				child.once("close", resolve);
			});
			expect(code).toBe(3);
		}
	});

	test("the kill script says 3 when there is no pid file", async () => {
		const code = await new Promise<number | null>((resolve) => {
			const child = spawn("/bin/sh", [
				"-c",
				KILL_SCRIPT,
				"kill",
				join(dir, "none.pid"),
				"TERM",
			]);
			child.once("close", resolve);
		});
		expect(code).toBe(3);
	});
});

describe("a command that exits 255 itself (R2 M1)", () => {
	test("its exit code and output come back, not an ssh failure", async () => {
		const result = await shell().run(
			call(
				"echo 'ssh: connect to host nas port 22: No route to host' >&2; exit 255",
			),
		);
		expect(result.status).toBe("exited");
		expect(result.exitCode).toBe(255);
		expect(result.output).toContain("No route to host");
	});

	test("a plain exit 255 is an exit, too", async () => {
		const result = await shell().run(call("exit 255"));
		expect(result).toMatchObject({ status: "exited", exitCode: 255 });
	});

	test("ssh failing before the wrapper started (no marker) is still an unavailable error", async () => {
		const connect = async (): Promise<HostShellConnection> => ({
			child: spawn(
				"/bin/sh",
				["-c", "printf 'Connection refused\\n' >&2; exit 255"],
				{ stdio: ["ignore", "pipe", "pipe"] },
			),
			async done() {},
		});
		await expect(
			createRealHostShell({ ...HOST, connect, pidDir: dir }).run(
				call("echo x"),
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("the pid file's private folder (R2 M2)", () => {
	/** The wrapper's own output when it refused to start: exit 125 and the command never ran. */
	async function refused(pidDir: string, ranFile: string, id = uuid()) {
		const result = await shell({ pidDir }).run(
			call(`touch '${ranFile}'; echo ran`, { id }),
		);
		expect(result.exitCode).toBe(125);
		expect(result.output).not.toContain("ran\n");
		expect(existsSync(ranFile)).toBe(false);
		return result;
	}

	test("by default the file is in a private folder under the home, made on the way", async () => {
		const result = await createRealHostShell({
			...HOST,
			connect: local(),
			retryMs: 20,
		}).run(call('ls "$HOME/.cache/neo-assistant"'));
		expect(result.exitCode).toBe(0);
		expect(result.output).toMatch(/neo-assistant-[0-9a-f-]{36}\.pid/);
		const folder = join(dir, ".cache", "neo-assistant");
		expect(statSync(folder).mode & 0o777).toBe(0o700);
		expect(readdirSync(folder)).toEqual([]);
	});

	test("a folder that is open to others is not used", async () => {
		const open = join(dir, "open");
		mkdirSync(open);
		chmodSync(open, 0o755);
		const result = await refused(open, join(dir, "ran-open"));
		expect(result.output).toContain("private");
	});

	test("a folder that is a symlink is not followed", async () => {
		const real = join(dir, "real");
		mkdirSync(real, { mode: 0o700 });
		chmodSync(real, 0o700);
		const link = join(dir, "link");
		symlinkSync(real, link);
		const result = await refused(link, join(dir, "ran-link"));
		expect(result.output).toContain("private");
		expect(readdirSync(real)).toEqual([]);
	});

	test("a folder that cannot be made ends the call with a clear error", async () => {
		const file = join(dir, "afile");
		writeFileSync(file, "x");
		const result = await refused(join(file, "sub"), join(dir, "ran-sub"));
		expect(result.output).toContain("neod:");
	});

	test("a pid file that cannot be created ends the call; it is never silenced", async () => {
		const id = uuid();
		writeFileSync(join(dir, `neo-assistant-${id}.pid`), "999999\n");
		const result = await refused(dir, join(dir, "ran-exists"), id);
		expect(result.output).toContain("cannot be created");
	});
});

// Debian's `sh` is dash, which the kill script runs under on the host: use it where the machine has it (macOS does).
const DASH = existsSync("/bin/dash") ? "/bin/dash" : "/bin/sh";

describe("the kill script checks what it signals (R2 M2)", () => {
	const killWith = (
		file: string,
		signal = "TERM",
		env: Record<string, string> = { PATH },
	) =>
		new Promise<number | null>((resolve) => {
			const child = spawn(DASH, ["-c", KILL_SCRIPT, "kill", file, signal], {
				env,
				stdio: "ignore",
			});
			child.once("close", resolve);
		});
	/** A sleeper that is the leader of a group of its own (as the wrapper's job is), or one that is not. */
	function sleeper(leader: boolean) {
		const child = spawn("sleep", ["300"], {
			detached: leader,
			stdio: "ignore",
		});
		child.unref();
		const pid = child.pid ?? 0;
		started.push(pid);
		return pid;
	}

	test("a pid that leads a group of its own is signalled", async () => {
		const pid = sleeper(true);
		const file = join(dir, "lead.pid");
		writeFileSync(file, `${pid}\n`, { mode: 0o600 });
		expect(await killWith(file)).toBe(0);
		await until(() => !alive(pid));
	});

	test("a pid that is not the leader of its group is left alone (a reused pid), and the file goes", async () => {
		const pid = sleeper(false);
		const file = join(dir, "member.pid");
		writeFileSync(file, `${pid}\n`, { mode: 0o600 });
		expect(await killWith(file)).toBe(4);
		expect(alive(pid)).toBe(true);
		expect(existsSync(file)).toBe(false);
	});

	test("a pid file that is a symlink is not read", async () => {
		const pid = sleeper(true);
		const real = join(dir, "real.pid");
		writeFileSync(real, `${pid}\n`, { mode: 0o600 });
		const link = join(dir, "link.pid");
		symlinkSync(real, link);
		expect(await killWith(link)).toBe(3);
		expect(alive(pid)).toBe(true);
	});

	test.skipIf(process.getuid?.() === 0)(
		"a pid file that belongs to someone else is not trusted and not removed",
		async () => {
			// /etc/hosts is owned by root, whoever runs the test.
			expect(await killWith("/etc/hosts")).toBe(5);
			expect(existsSync("/etc/hosts")).toBe(true);
		},
	);

	test("without ps the group cannot be checked, so nothing is signalled", async () => {
		const bin = join(dir, "bin");
		mkdirSync(bin);
		for (const tool of ["cat", "tr", "rm"]) {
			const found = [`/bin/${tool}`, `/usr/bin/${tool}`].find((p) =>
				existsSync(p),
			);
			if (found) symlinkSync(found, join(bin, tool));
		}
		const pid = sleeper(true);
		const file = join(dir, "nops.pid");
		writeFileSync(file, `${pid}\n`, { mode: 0o600 });
		expect(await killWith(file, "TERM", { PATH: bin })).toBe(6);
		expect(alive(pid)).toBe(true);
	});
});

describe("a hard time limit on the host itself (R2 M3)", () => {
	test("the wrapper ends the command at its ceiling when nothing else does (neo-server gone)", async () => {
		const pids = join(dir, "pids");
		const began = Date.now();
		const out: Buffer[] = [];
		const child = spawn(
			"bash",
			[
				"-c",
				RUN_SCRIPT,
				"neo-host-shell",
				join(dir, "ceiling.pid"),
				"",
				`echo $$ >> '${pids}'; echo started; sleep 300`,
				"1",
			],
			{ env: { PATH, HOME: dir }, stdio: ["ignore", "pipe", "pipe"] },
		);
		child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		const code = await new Promise<number | null>((resolve) =>
			child.once("close", resolve),
		);
		expect(Date.now() - began).toBeLessThan(8000);
		expect(code).not.toBe(0);
		const text = Buffer.concat(out).toString("utf8");
		expect(text).toContain("started");
		expect(text).toContain("time limit");
		const group = pidsOf(pids);
		expect(group).toHaveLength(1);
		for (const pid of group) await until(() => !alive(pid));
		expect(existsSync(join(dir, "ceiling.pid"))).toBe(false);
	});

	test("the ceiling still ends the group when the output channel is already closed (R2 re-review: the watchdog's message gets SIGPIPE)", async () => {
		// neo-server is gone and sshd has closed the session's pipes: the watchdog's message has nowhere to go, and that must not stop it
		// from sending the signals. A silent command (`sleep`) never writes, so only the watchdog could notice the closed channel.
		const pids = join(dir, "pids");
		const child = spawn(
			"bash",
			[
				"-c",
				RUN_SCRIPT,
				"neo-host-shell",
				join(dir, "closed.pid"),
				"",
				`echo $$ >> '${pids}'; echo started; sleep 317`,
				"1",
			],
			{ env: { PATH, HOME: dir }, stdio: ["ignore", "pipe", "pipe"] },
		);
		const closed = new Promise<void>((resolve) => {
			child.stdout.once("data", () => {
				child.stdout.destroy();
				child.stderr.destroy();
				resolve();
			});
		});
		const over = new Promise<number | null>((resolve) =>
			child.once("close", resolve),
		);
		await closed;
		await until(() => pidsOf(pids).length === 1);
		const group = pidsOf(pids);
		// Ceiling 1 s, then TERM; the command is gone well before the 300 s of its sleep.
		for (const pid of group) await until(() => !alive(pid), 7000);
		await over;
		expect(existsSync(join(dir, "closed.pid"))).toBe(false);
		expect(
			spawnSync("pgrep", ["-f", "^sleep 317$"]).status,
			"no sleep 317 is left",
		).toBe(1);
	});

	test("the ceiling is the call's own limit plus a margin, passed as the wrapper's last argument", async () => {
		await shell().run(call("echo x", { timeoutMs: 801_000 }));
		expect(remotes[0]).toMatch(/'816'$/);
		await shell({ ceilingGraceSec: 2 }).run(
			call("echo x", { timeoutMs: 5_000 }),
		);
		expect(remotes[1]).toMatch(/'7'$/);
	});

	test("a command that ends in time leaves no watchdog sleeping behind", async () => {
		const result = await shell().run(call("echo fine", { timeoutMs: 800_123 }));
		expect(result).toMatchObject({ status: "exited", exitCode: 0 });
		expect(result.output).toBe("fine\n");
		// The watchdog sleeps ceil(800.123) + 15 = 816 s.
		await until(
			() => spawnSync("pgrep", ["-f", "sleep 816"]).status === 1,
			4000,
		);
	});
});
