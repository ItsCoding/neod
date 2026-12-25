import {
	type ChildProcess,
	execFileSync,
	spawn as spawn_,
} from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { IPty, spawn } from "@lydell/node-pty";
import { NeoError } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import { CLAUDE_READ_MAX_BYTES } from "../claude-read.js";
import { LIST_REPO_SCRIPT } from "../list-repo.js";
import {
	createRealTerminal,
	type ExecResult,
	TMUX_LIVE_SETTINGS,
} from "./terminal.js";

const ID = "abcdefghij";
const HOSTILE_CWD = '/tmp/it\'s a "dir" $(touch pwned) `x`; ../..\nnext';
const HOSTILE_COMMAND =
	"echo 'a b' && cat \"$HOME\"; $(id) `id` \\ # x\nsecond line";

/** The words the remote shell would hand to `tmux`, found by running the command string with a stand-in `tmux`. */
function remoteArgv(remote: string): string[] {
	const out = execFileSync(
		"sh",
		["-c", `tmux() { printf '%s\\0' "$@"; }; ${remote}`],
		{ encoding: "utf8" },
	);
	return out.split("\0").slice(0, -1);
}

/** The words a remote command gives to `sh`. */
function shArgv(remote: string): string[] {
	const out = execFileSync(
		"sh",
		["-c", `sh() { printf '%s\\0' "$@"; }; ${remote}`],
		{ encoding: "utf8" },
	);
	return out.split("\0").slice(0, -1);
}

const TMUX_PREFIX = ["-u", "-L", "neo", "-f", "/usr/share/neo/tmux.conf"];
/** How the live settings reach a running server: each line run by tmux as it reads its settings file. */
const SETTINGS_ARGV = TMUX_LIVE_SETTINGS.flatMap((line, i) => [
	...(i === 0 ? [] : [";"]),
	"if-shell",
	"-F",
	"1",
	line,
]);

function fixture(replies: Array<Partial<ExecResult> | Error> = []) {
	const calls: Array<{ file: string; args: string[] }> = [];
	const events: string[] = [];
	const queue = [...replies];
	const identity = {
		async open(target: { host: string; port: number; user: string }) {
			events.push(`open ${target.user}@${target.host}:${target.port}`);
			return {
				keyFile: "/run/neo/key",
				knownHostsFile: "/run/neo/known_hosts",
				async dispose() {
					events.push("dispose");
				},
			};
		},
	};
	const driver = createRealTerminal({
		loginUser: "user",
		identity,
		async exec(file, args) {
			calls.push({ file, args });
			const reply = queue.shift();
			if (reply instanceof Error) throw reply;
			return { code: 0, stdout: "", stderr: "", ...reply };
		},
	});
	return { driver, calls, events };
}

const remoteOf = (call: { args: string[] } | undefined) =>
	call?.args.at(-1) ?? "";

describe("real terminal driver: ssh invocation", () => {
	test("ensure runs tmux new-session through ssh with the vault key, and disposes the identity", async () => {
		const { driver, calls, events } = fixture();
		await driver.ensure({ id: ID, target: "host", cwd: "/home/user" });
		// The session, then the live tmux settings on the running server.
		expect(events).toEqual([
			"open user@localhost:22",
			"dispose",
			"open user@localhost:22",
			"dispose",
		]);
		expect(calls).toHaveLength(2);
		const [call, settings] = calls;
		expect(remoteArgv(remoteOf(settings))).toEqual([
			...TMUX_PREFIX,
			...SETTINGS_ARGV,
		]);
		expect(call?.file).toBe("ssh");
		expect(call?.args.slice(0, -1)).toEqual([
			"-F",
			"/dev/null",
			"-p",
			"22",
			"-o",
			"IdentitiesOnly=yes",
			"-o",
			"StrictHostKeyChecking=accept-new",
			"-o",
			"UserKnownHostsFile=/run/neo/known_hosts",
			"-o",
			"GlobalKnownHostsFile=/dev/null",
			"-o",
			"BatchMode=yes",
			"-o",
			"LogLevel=ERROR",
			"-o",
			"ConnectTimeout=10",
			"-i",
			"/run/neo/key",
			"user@localhost",
		]);
		expect(remoteArgv(remoteOf(call))).toEqual([
			...TMUX_PREFIX,
			"new-session",
			"-d",
			"-s",
			`neo-${ID}`,
			"-c",
			"/home/user",
		]);
	});

	test("the live settings are the ones in install/tmux.conf, in both directions", () => {
		const conf = readFileSync(
			new URL("../../../../install/tmux.conf", import.meta.url),
			"utf8",
		).split("\n");
		expect(TMUX_LIVE_SETTINGS.length).toBeGreaterThan(0);
		for (const line of TMUX_LIVE_SETTINGS) expect(conf).toContain(line);
		// a line added to the file only would not reach a server that is already up
		const copying = conf.filter((line) =>
			/^(if |bind |set -g @|set -g set-clipboard)/.test(line),
		);
		expect(copying).toEqual([...TMUX_LIVE_SETTINGS]);
	});

	test("copy bindings are only made on tmux 3.2 and newer, as one quoted command each", () => {
		const bindings = TMUX_LIVE_SETTINGS.filter((line) =>
			line.includes("bind "),
		);
		expect(bindings.length).toBeGreaterThan(0);
		for (const line of bindings) {
			// an older tmux (3.0, 3.1) takes the false branch and never reads what is inside the quotes
			expect(line).toMatch(/^if -F '#\{>=:#\{version\},3\.2\}' 'bind [^']+'$/);
		}
	});

	test("a drag's end goes through a user key: a `send -X` of a mouse binding would jump back to the pointer", () => {
		for (const table of ["copy-mode", "copy-mode-vi"]) {
			const of = (key: string) =>
				TMUX_LIVE_SETTINGS.find((line) =>
					line.includes(`bind -T ${table} ${key} {`),
				);
			expect(of("MouseDragEnd1Pane")).toContain("{ send-keys User990 }");
			expect(of("User990")).toContain("pipe-and-cancel");
		}
	});

	test("the key a drag ends through is bound before the drag's end is", () => {
		const at = (key: string) =>
			TMUX_LIVE_SETTINGS.findIndex((line) =>
				line.includes(`bind -T copy-mode ${key} {`),
			);
		expect(at("User990")).toBeGreaterThan(-1);
		expect(at("User990")).toBeLessThan(at("MouseDragEnd1Pane"));
	});

	test("the mark is only set where the copy leaves the mode: it paints its line red until then", () => {
		for (const line of TMUX_LIVE_SETTINGS.filter((l) => l.includes("set-mark")))
			expect(line).toMatch(
				/bind -T copy-mode(-vi)? User990 \{.*pipe-and-cancel/,
			);
	});

	test("taking `mode-keys vi` back also brings back a window's own emacs keys", () => {
		const unset = '"set -uw mode-keys"';
		const restore =
			'if -F "#{!=:#{mode-keys},#{@neo_keys}}" "set -w mode-keys emacs"';
		const lines = TMUX_LIVE_SETTINGS.filter((l) => l.includes(unset));
		expect(lines.length).toBeGreaterThan(0);
		// every time, not only once in a line
		for (const line of lines)
			expect(line.split(`${unset} ; ${restore}`).length).toBe(
				line.split(unset).length,
			);
	});

	test("a click's delayed copy is only made while the pane is still in the mode, or mode-keys would stay vi", () => {
		const clicks = TMUX_LIVE_SETTINGS.filter((line) => line.includes("run -d"));
		expect(clicks).toHaveLength(6);
		for (const line of clicks)
			expect(line).toContain(
				'run -d0.3 ; if -F "#{||:#{==:#{pane_mode},copy-mode},#{==:#{pane_mode},view-mode}}" {',
			);
	});

	test("the settings fit one tmux command (its client sends at most 16 KiB)", () => {
		expect(Buffer.byteLength(SETTINGS_ARGV.join("\0"))).toBeLessThan(15_000);
	});

	test("a failing settings call does not fail ensure (the session works without it)", async () => {
		const { driver } = fixture([
			{},
			{ code: 1, stderr: "no server running on /tmp/tmux-1000/neo\n" },
		]);
		await expect(
			driver.ensure({ id: ID, target: "host" }),
		).resolves.toBeUndefined();
		const throwing = fixture([{}, { code: 255, stderr: "ssh: boom\n" }]);
		await expect(
			throwing.driver.ensure({ id: ID, target: "host" }),
		).resolves.toBeUndefined();
	});

	test("attach settles a target once per process, not on every attach; a failed try is repeated after a minute, not on every attach", async () => {
		vi.useFakeTimers();
		const calls: string[][] = [];
		let failNext = true;
		const driver = createRealTerminal({
			loginUser: "user",
			identity: {
				async open() {
					return {
						keyFile: "/k",
						knownHostsFile: "/kh",
						async dispose() {},
					};
				},
			},
			async exec(_file, args) {
				calls.push(remoteArgv(args.at(-1) ?? ""));
				const code = failNext ? 1 : 0;
				failNext = false;
				return { code, stdout: "", stderr: "no server running" };
			},
			spawnPty: (() => ({
				onData() {},
				onExit() {},
				kill() {},
			})) as unknown as typeof spawn,
		});
		const settings = (c: string[][]) =>
			c.filter((argv) => argv.includes("if-shell"));
		try {
			await driver.attach(ID, { mode: "control", cols: 80, rows: 24 });
			expect(settings(calls)).toHaveLength(1);
			// Failed: the next attaches do not pay for another try...
			await driver.attach(ID, { mode: "mirror", cols: 80, rows: 24 });
			expect(settings(calls)).toHaveLength(1);
			// ...until a minute has passed.
			vi.advanceTimersByTime(61_000);
			await driver.attach(ID, { mode: "mirror", cols: 80, rows: 24 });
			expect(settings(calls)).toHaveLength(2);
			await driver.attach(ID, { mode: "control", cols: 80, rows: 24 });
			await driver.attach(ID, { mode: "mirror", cols: 80, rows: 24 });
			expect(settings(calls)).toHaveLength(2);
		} finally {
			vi.useRealTimers();
		}
	});

	test("an attach does not wait longer than a few seconds for slow settings", async () => {
		vi.useFakeTimers();
		const spawned: string[] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			identity: {
				async open() {
					return { keyFile: "/k", knownHostsFile: "/kh", async dispose() {} };
				},
			},
			// ssh to a machine that does not answer: the call never returns
			exec: () => new Promise<ExecResult>(() => {}),
			spawnPty: ((file: string) => {
				spawned.push(file);
				return { onData() {}, onExit() {}, kill() {} };
			}) as unknown as typeof spawn,
		});
		try {
			const attached = driver.attach(ID, {
				mode: "control",
				cols: 80,
				rows: 24,
			});
			await vi.advanceTimersByTimeAsync(3100);
			await attached;
			expect(spawned).toEqual(["ssh"]);
		} finally {
			vi.useRealTimers();
		}
	});

	test("ensure does not wait longer than a few seconds for slow settings either", async () => {
		vi.useFakeTimers();
		let n = 0;
		const driver = createRealTerminal({
			loginUser: "user",
			identity: {
				async open() {
					return { keyFile: "/k", knownHostsFile: "/kh", async dispose() {} };
				},
			},
			// new-session answers, the settings call never does
			exec: () =>
				++n === 1
					? Promise.resolve({ code: 0, stdout: "", stderr: "" })
					: new Promise<ExecResult>(() => {}),
			spawnPty: (() => ({
				onData() {},
				onExit() {},
				kill() {},
			})) as unknown as typeof spawn,
		});
		try {
			const ensured = driver.ensure({ id: ID, target: "host" });
			await vi.advanceTimersByTimeAsync(3100);
			await expect(ensured).resolves.toBeUndefined();
		} finally {
			vi.useRealTimers();
		}
	});

	test("attaches that arrive together share one settings run per target", async () => {
		const calls: string[][] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			identity: {
				async open() {
					return { keyFile: "/k", knownHostsFile: "/kh", async dispose() {} };
				},
			},
			async exec(_file, args) {
				calls.push(remoteArgv(args.at(-1) ?? ""));
				await new Promise((resolve) => setTimeout(resolve, 10));
				return { code: 0, stdout: "", stderr: "" };
			},
			spawnPty: (() => ({
				onData() {},
				onExit() {},
				kill() {},
			})) as unknown as typeof spawn,
		});
		await Promise.all([
			driver.attach(ID, { mode: "control", cols: 80, rows: 24 }),
			driver.attach(ID, { mode: "mirror", cols: 80, rows: 24 }),
			driver.attach(ID, { mode: "mirror", cols: 80, rows: 24 }),
		]);
		expect(calls.filter((argv) => argv.includes("if-shell"))).toHaveLength(1);
	});

	test("hostile cwd and command reach tmux as single, unchanged words", async () => {
		const { driver, calls } = fixture();
		await driver.ensure({
			id: ID,
			target: "host",
			cwd: HOSTILE_CWD,
			command: HOSTILE_COMMAND,
		});
		expect(remoteArgv(remoteOf(calls[0]))).toEqual([
			...TMUX_PREFIX,
			"new-session",
			"-d",
			"-s",
			`neo-${ID}`,
			"-c",
			HOSTILE_CWD,
			"--",
			HOSTILE_COMMAND,
		]);
	});

	test("ensure accepts an existing session, and fails on other tmux errors", async () => {
		const dup = fixture([{ code: 1, stderr: "duplicate session: neo-x\n" }]);
		await expect(
			dup.driver.ensure({ id: ID, target: "host" }),
		).resolves.toBeUndefined();
		const bad = fixture([{ code: 1, stderr: "bad option\n" }]);
		await expect(bad.driver.ensure({ id: ID, target: "host" })).rejects.toThrow(
			/bad option/,
		);
	});

	test("a failed ssh throws, and the identity is still disposed", async () => {
		const { driver, events } = fixture([
			{ code: 255, stderr: "Permission denied (publickey).\n" },
		]);
		await expect(driver.list()).rejects.toThrow(/Permission denied/);
		expect(events).toEqual(["open user@localhost:22", "dispose"]);
	});

	test("rejects ids, targets and users it must not pass on", async () => {
		const { driver, calls } = fixture();
		for (const id of [
			"short",
			"ABCDEFGHIJ",
			"abcdefghi;",
			"abcdefghij ",
			"../abcdefg",
			"neo-abcdefghij",
		]) {
			await expect(driver.ensure({ id, target: "host" }), id).rejects.toThrow();
			await expect(driver.kill(id), id).rejects.toThrow();
			await expect(driver.capture(id, 10), id).rejects.toThrow();
			await expect(
				driver.attach(id, { mode: "control", cols: 80, rows: 24 }),
				id,
			).rejects.toThrow();
		}
		await expect(driver.ensure({ id: ID, target: "vm1" })).rejects.toThrow(
			/target/,
		);
		await expect(
			driver.ensure({ id: ID, target: "host", user: "root" }),
		).rejects.toThrow(/user/);
		expect(calls).toEqual([]);
		for (const loginUser of ["", "-oProxyCommand=x", "a b", "Root", "a;b"]) {
			expect(
				() =>
					createRealTerminal({
						loginUser,
						identity: {
							open: async () => {
								throw new Error("unused");
							},
						},
					}),
				loginUser,
			).toThrow(/login user/);
		}
	});
});

describe("real terminal driver: list, kill, capture", () => {
	test("a line with a time that is no time or a name that cannot be shown is dropped; texts are cut and cleaned", async () => {
		const stdout = [
			"no-time:99999999999999999999:0:bash:/",
			`${"n".repeat(201)}:1700000000:0:bash:/`,
			"bell\u0007:1700000000:0:bash:/",
			"turned\u202eround:1700000000:0:bash:/",
			"clients:1700000000:99999999999999999999:bash:/",
			`ok:1700000000:0:${"c".repeat(300)}\u001b[2J:/${"d".repeat(5000)}`,
		].join("\n");
		const { driver } = fixture([{ stdout }]);
		const [only, ...rest] = await driver.list();
		expect(rest).toEqual([]);
		expect(only).toMatchObject({ name: "ok" });
		expect(only?.paneCommand).toBe("c".repeat(128));
		expect(only?.cwd).toBe(`/${"d".repeat(4095)}`);
	});

	test("at most 200 sessions of one answer, neod's own before the others", async () => {
		const stdout = [
			...Array.from({ length: 500 }, (_, i) => `other-${i}:1700000000:0::`),
			`neo-${ID}:1700000000:0::`,
		].join("\n");
		const { driver } = fixture([{ stdout }]);
		const sessions = await driver.list();
		expect(sessions).toHaveLength(200);
		expect(sessions[0]?.id).toBe(ID);
	});

	test("an answer of more than a mebibyte is not taken", async () => {
		const stdout = `neo-${ID}:1700000000:0::\n`.padEnd(1024 * 1024 + 1, "x");
		const { driver } = fixture([{ stdout }]);
		await expect(driver.list()).rejects.toThrow("answered too much");
	});

	test("list parses neod sessions and foreign ones, and skips lines it does not understand", async () => {
		const stdout = [
			`neo-${ID}:1700000000:2:vim:/home/user/my:project`,
			"scratch:1700000100:0:bash:/",
			"neo-short:1700000200:0::/tmp",
			"???",
			"",
		].join("\n");
		const { driver, calls } = fixture([{ stdout }]);
		expect(await driver.list()).toEqual([
			{
				id: ID,
				name: `neo-${ID}`,
				createdAt: 1_700_000_000_000,
				attachedClients: 2,
				paneCommand: "vim",
				cwd: "/home/user/my:project",
			},
			{
				id: null,
				name: "scratch",
				createdAt: 1_700_000_100_000,
				attachedClients: 0,
				paneCommand: "bash",
				cwd: "/",
			},
			{
				id: null,
				name: "neo-short",
				createdAt: 1_700_000_200_000,
				attachedClients: 0,
				paneCommand: null,
				cwd: "/tmp",
			},
		]);
		expect(shArgv(remoteOf(calls[0]))).toEqual([
			"-c",
			LIST_REPO_SCRIPT,
			"neo-list",
			"tmux",
			...TMUX_PREFIX,
			"list-sessions",
			"-F",
			"#{session_name}:#{session_created}:#{session_attached}:#{pane_current_command}:#{pane_current_path}",
		]);
	});

	test("list says which folder is in a repository, and which is in none", async () => {
		const stdout = [
			`neo-${ID}:1700000000:0:node:/home/user/site/web`,
			"scratch:1700000100:0:bash:/tmp",
			":repo-list",
			":repo:1:si\u001bte",
			":repo-done",
			"",
		].join("\n");
		const { driver } = fixture([{ stdout }]);
		expect((await driver.list()).map((s) => s.repo)).toEqual(["site", null]);
	});

	// a look that never ends (a dead mount) must not be started again every 30 s
	test("a look that did not finish says nothing, and the next listings go without it for a while", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			const line = `neo-${ID}:1700000000:0:node:/mnt/nas\n:repo-list\n`;
			const { driver, calls } = fixture([
				{ stdout: line },
				{ stdout: line },
				{ stdout: line },
			]);
			const [first] = await driver.list();
			expect(first).not.toHaveProperty("repo");
			await driver.list();
			expect(remoteArgv(remoteOf(calls[1]))).toContain("list-sessions");
			expect(remoteOf(calls[1])).not.toContain("neo-list");
			vi.advanceTimersByTime(10 * 60_000);
			await driver.list();
			expect(remoteOf(calls[2])).toContain("'neo-list'");
		} finally {
			vi.useRealTimers();
		}
	});

	test("the repository lines do not count against the listing's own limit", async () => {
		const line = `neo-${ID}:1700000000:0:bash:/`;
		const stdout = `${line.padEnd(1024 * 1024 - 1, "x")}\n:repo-list\n:repo-done\n`;
		const { driver } = fixture([{ stdout }]);
		expect(await driver.list()).toHaveLength(1);
	});

	// The look is decoration: whatever happens to the call it goes with, what tmux said stands, and the next one goes without.
	describe("a look that goes wrong", () => {
		const line = `neo-${ID}:1700000000:0:node:/mnt/nas`;
		const whole = `${line}\n:repo-list\n`;
		const looked = (call: { args: string[] }) =>
			remoteOf(call).includes("'neo-list'");

		test.each([
			[
				"the shell ends with its own status (no process left)",
				{ code: 2, stdout: whole, stderr: "sh: 0: Cannot fork\n" },
			],
			[
				"ssh is ended at the time limit and exits by itself",
				{ code: 255, stdout: whole, stopped: true },
			],
			[
				"a server's ssh is ended at the time limit",
				{ code: -1, stdout: whole },
			],
		])("%s: the listing stands, the next goes without", async (_, reply) => {
			const { driver, calls } = fixture([reply, { stdout: `${line}\n` }]);
			expect((await driver.list()).map((s) => s.id)).toEqual([ID]);
			await driver.list();
			expect(calls.map(looked)).toEqual([true, false]);
		});

		test.each([
			["is rejected", new Error("Command failed: ssh")],
			[
				"is ended before the listing was out",
				{ code: 255, stdout: "", stopped: true },
			],
		])("a call that %s fails, and the next goes without", async (_, reply) => {
			const { driver, calls } = fixture([reply, { stdout: `${line}\n` }]);
			await expect(driver.list()).rejects.toThrow();
			await driver.list();
			expect(calls.map(looked)).toEqual([true, false]);
		});

		test("counts nothing against a look that never began: no tmux server, ssh's own failure", async () => {
			const { driver, calls } = fixture([
				{ code: 1, stderr: "no server running on /tmp/tmux-1000/neo\n" },
				{ code: 255, stderr: "ssh: connect to host x port 22: refused\n" },
				{ stdout: `${whole}:repo-done\n` },
			]);
			expect(await driver.list()).toEqual([]);
			await expect(driver.list()).rejects.toThrow();
			await driver.list();
			expect(calls.map(looked)).toEqual([true, true, true]);
		});

		test("starts no second look beside one that is still out", async () => {
			const { driver, calls } = fixture([{ stdout: whole }, { stdout: whole }]);
			await Promise.all([driver.list(), driver.list()]);
			expect(calls.map(looked).sort()).toEqual([false, true]);
		});

		// a look at a dead mount stays on the target until the mount returns: fewer of them, the longer it lasts
		test("waits twice as long after each look that did not finish, up to a day; a finished one starts over", async () => {
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				const replies = Array.from({ length: 30 }, () => ({ stdout: whole }));
				const { driver, calls } = fixture(replies);
				const looksAfter = async (ms: number) => {
					vi.advanceTimersByTime(ms);
					await driver.list();
					return looked(calls.at(-1) as { args: string[] });
				};
				const DAY = 24 * 60 * 60_000;
				expect(await looksAfter(0)).toBe(true);
				const waits = [1, 2, 4, 8, 16, 32, 64, 128].map((n) => n * 10 * 60_000);
				for (const wait of [...waits, DAY, DAY]) {
					expect(await looksAfter(wait - 1)).toBe(false);
					expect(await looksAfter(1)).toBe(true);
				}
				const { driver: again, calls: made } = fixture([
					{ stdout: whole },
					{ stdout: `${whole}:repo-done\n` },
					{ stdout: whole },
					{ stdout: whole },
					{ stdout: whole },
				]);
				await again.list();
				vi.advanceTimersByTime(10 * 60_000);
				await again.list();
				await again.list();
				vi.advanceTimersByTime(10 * 60_000);
				await again.list();
				expect(made.map(looked)).toEqual([true, true, true, true]);
			} finally {
				vi.useRealTimers();
			}
		});

		// else a machine that is slow to answer for a while loses its repository names for up to a day
		test.each([
			["is rejected", new Error("Command failed: ssh")],
			[
				"is ended before the listing was out",
				{ code: 255, stdout: "", stopped: true },
			],
			[
				"finds tmux failing",
				{ code: 1, stderr: "error connecting to x (Permission denied)\n" },
			],
		])("a call that %s does not make the pause longer", async (_, reply) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			try {
				const { driver, calls } = fixture([
					reply,
					reply,
					{ stdout: whole },
					{ stdout: whole },
					reply,
					{ stdout: whole },
				]);
				for (let i = 0; i < 2; i++) {
					await expect(driver.list()).rejects.toThrow();
					vi.advanceTimersByTime(10 * 60_000);
				}
				// the first look that did not finish: 10 minutes
				await driver.list();
				vi.advanceTimersByTime(10 * 60_000);
				// the second: 20
				await driver.list();
				vi.advanceTimersByTime(20 * 60_000);
				await expect(driver.list()).rejects.toThrow();
				// the failed call keeps those 20
				vi.advanceTimersByTime(20 * 60_000);
				await driver.list();
				expect(calls.map(looked)).toEqual([true, true, true, true, true, true]);
			} finally {
				vi.useRealTimers();
			}
		});

		test("takes nothing out of a listing that went without a look", async () => {
			const two = `${line}\n:repo-list\nneo-bcdefghijk:1700000000:0:bash:/b\n`;
			const { driver } = fixture([{ stdout: whole }, { stdout: two }]);
			await driver.list();
			expect((await driver.list()).map((s) => s.id)).toEqual([
				ID,
				"bcdefghijk",
			]);
		});
	});

	test("list is empty when no tmux server runs", async () => {
		const { driver } = fixture([
			{ code: 1, stderr: "no server running on /tmp/tmux-1000/neo\n" },
		]);
		expect(await driver.list()).toEqual([]);
	});

	test("list is empty when the socket of tmux is not there", async () => {
		const { driver } = fixture([
			{
				code: 1,
				stderr:
					"error connecting to /tmp/tmux-1000/neo (No such file or directory)\n",
			},
		]);
		expect(await driver.list()).toEqual([]);
	});

	// tmux prints this for every errno but ECONNREFUSED: none of these says that there are no sessions
	test.each([
		"Cannot allocate memory",
		"Resource temporarily unavailable",
		"Too many open files",
		"Permission denied",
	])(
		"a connect error (%s) is a failed listing and a failed kill",
		async (why) => {
			const failed = {
				code: 1,
				stderr: `error connecting to /tmp/tmux-1000/neo (${why})\n`,
			};
			const { driver } = fixture([failed, failed, failed]);
			await expect(driver.list()).rejects.toThrow(why);
			await expect(driver.has(ID)).rejects.toThrow(why);
			await expect(driver.kill(ID)).rejects.toThrow(why);
		},
	);

	test("has asks for exactly neo-<id> and says what tmux said", async () => {
		const { driver, calls } = fixture([
			{},
			{ code: 1, stderr: "can't find session: neo-x\n" },
			{ code: 1, stderr: "no current target\n" },
			{ code: 1, stderr: "no server running on /tmp/tmux-1000/neo\n" },
			{ code: 1, stderr: "server exited unexpectedly\n" },
			{ code: 255, stderr: "Connection timed out\n" },
		]);
		expect(await driver.has(ID)).toBe("running");
		expect(remoteArgv(remoteOf(calls[0]))).toEqual([
			...TMUX_PREFIX,
			"has-session",
			"-t",
			`=neo-${ID}`,
		]);
		expect(await driver.has(ID)).toBe("no-session");
		expect(await driver.has(ID)).toBe("no-session");
		expect(await driver.has(ID)).toBe("no-server");
		await expect(driver.has(ID)).rejects.toThrow(/unexpectedly/);
		await expect(driver.has(ID)).rejects.toThrow(/ssh to localhost failed/);
	});

	test("kill targets exactly neo-<id> and ignores a session that is already gone", async () => {
		const { driver, calls } = fixture([
			{ code: 1, stderr: "can't find session: neo-x\n" },
		]);
		await driver.kill(ID);
		expect(remoteArgv(remoteOf(calls[0]))).toEqual([
			...TMUX_PREFIX,
			"kill-session",
			"-t",
			`=neo-${ID}`,
		]);
		const other = fixture([
			{ code: 1, stderr: "server exited unexpectedly\n" },
		]);
		await expect(other.driver.kill(ID)).rejects.toThrow(/unexpectedly/);
	});

	test("adopt renames the foreign session, however it is named", async () => {
		const { driver, calls } = fixture();
		await driver.adopt("it's $(x) my session", ID);
		expect(remoteArgv(remoteOf(calls[0]))).toEqual([
			...TMUX_PREFIX,
			"rename-session",
			"-t",
			"=it's $(x) my session",
			`neo-${ID}`,
		]);
	});

	test("capture asks for the scrollback with ANSI and drops the padding of empty lines", async () => {
		const { driver, calls } = fixture([
			{ stdout: "\u001b[31mred\u001b[0m\nplain\n\n\n\n" },
		]);
		expect(await driver.capture(ID, 5000)).toBe(
			"\u001b[31mred\u001b[0m\nplain\n",
		);
		expect(remoteArgv(remoteOf(calls[0]))).toEqual([
			...TMUX_PREFIX,
			"capture-pane",
			"-p",
			"-e",
			"-S",
			"-5000",
			"-t",
			`=neo-${ID}:`,
		]);
		await expect(driver.capture(ID, 0)).rejects.toThrow();
		await expect(driver.capture(ID, 1.5)).rejects.toThrow();
	});
});

describe("real terminal driver: attach", () => {
	function fakePty() {
		const dataCbs: Array<(d: string | Buffer) => void> = [];
		const exitCbs: Array<(e: { exitCode: number; signal?: number }) => void> =
			[];
		const log: string[] = [];
		const pty = {
			onData: (cb: (d: string | Buffer) => void) => void dataCbs.push(cb),
			onExit: (cb: (e: { exitCode: number; signal?: number }) => void) =>
				void exitCbs.push(cb),
			write: (d: string | Buffer) => void log.push(`write ${d.toString()}`),
			resize: (c: number, r: number) => void log.push(`resize ${c}x${r}`),
			kill: () => void log.push("kill"),
		};
		return {
			pty: pty as unknown as IPty,
			log,
			emit: (d: Buffer) => {
				for (const cb of dataCbs) cb(d);
			},
			exit: (e: { exitCode: number; signal?: number }) => {
				for (const cb of exitCbs) cb(e);
			},
		};
	}

	function attachFixture() {
		const fake = fakePty();
		const spawned: Array<{ file: string; args: string[]; options: unknown }> =
			[];
		const events: string[] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			async exec() {
				return { code: 0, stdout: "", stderr: "" };
			},
			identity: {
				async open() {
					events.push("open");
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/kh",
						async dispose() {
							events.push("dispose");
						},
					};
				},
			},
			spawnPty: ((file: string, args: string[], options: unknown) => {
				spawned.push({ file, args: args as string[], options });
				return fake.pty;
			}) as typeof spawn,
		});
		return { driver, fake, spawned, events };
	}

	test("control: ssh -tt with attach-session on the exact session (never new-session), sized to the client", async () => {
		const { driver, spawned } = attachFixture();
		await driver.attach(ID, { mode: "control", cols: 120, rows: 40 });
		const [call] = spawned;
		expect(call?.file).toBe("ssh");
		// a line that is gone is noticed after 15 to 20 seconds; the first value given wins
		expect(call?.args.slice(0, 5)).toEqual([
			"-o",
			"ServerAliveInterval=5",
			"-o",
			"ServerAliveCountMax=3",
			"-tt",
		]);
		expect(call?.args).toContain("user@localhost");
		expect(remoteArgv(remoteOf(call))).toEqual([
			...TMUX_PREFIX,
			"attach-session",
			"-t",
			`=neo-${ID}`,
		]);
		expect(call?.options).toMatchObject({
			cols: 120,
			rows: 40,
			name: "xterm-256color",
			encoding: null,
		});
	});

	test("mirror: attach-session -r on the exact session; writes and resizes go nowhere", async () => {
		const { driver, spawned, fake } = attachFixture();
		const attachment = await driver.attach(ID, {
			mode: "mirror",
			cols: 80,
			rows: 24,
		});
		expect(remoteArgv(remoteOf(spawned[0]))).toEqual([
			...TMUX_PREFIX,
			"attach-session",
			"-r",
			"-t",
			`=neo-${ID}`,
		]);
		attachment.write("rm -rf /\n");
		attachment.resize(10, 10);
		expect(fake.log).toEqual([]);
	});

	test("a controller writes and resizes; output before onData is not lost; exit disposes the identity", async () => {
		const { driver, fake, events } = attachFixture();
		const attachment = await driver.attach(ID, {
			mode: "control",
			cols: 80,
			rows: 24,
		});
		fake.emit(Buffer.from("early"));
		const chunks: string[] = [];
		const codes: Array<number | null> = [];
		attachment.onData((c) => chunks.push(Buffer.from(c).toString()));
		attachment.onExit((c) => codes.push(c));
		fake.emit(Buffer.from(" late"));
		expect(chunks).toEqual(["early", " late"]);
		attachment.write("ls\n");
		attachment.write(new Uint8Array([0x03]));
		attachment.resize(100, 30);
		attachment.close();
		expect(fake.log).toEqual([
			"write ls\n",
			"write \u0003",
			"resize 100x30",
			"kill",
		]);
		// The first attach to a target settles its tmux server first (open, dispose), then attaches.
		expect(events).toEqual(["open", "dispose", "open"]);
		fake.exit({ exitCode: 255 });
		expect(codes).toEqual([255]);
		await Promise.resolve();
		expect(events).toEqual(["open", "dispose", "open", "dispose"]);
	});

	test("drain kills the attached ssh programs and resolves once their identities are disposed", async () => {
		const { driver, fake, events } = attachFixture();
		await driver.attach(ID, { mode: "control", cols: 80, rows: 24 });
		// ssh dies a moment after it is killed, as a real child does.
		const kill = fake.pty.kill.bind(fake.pty);
		fake.pty.kill = () => {
			kill();
			setTimeout(() => fake.exit({ exitCode: 0 }), 10);
		};
		expect(events).toEqual(["open", "dispose", "open"]);
		await driver.drain?.();
		expect(fake.log).toContain("kill");
		expect(events).toEqual(["open", "dispose", "open", "dispose"]);
		// Nothing left to wait for.
		await driver.drain?.();
	});
});

describe("real terminal driver: machine targets (2b.6)", () => {
	const resolved = {
		host: "192.168.122.41",
		port: 22,
		user: "devuser",
		hostKeyAlias: "neo-vm-6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
	};
	function vmFixture(replies: Array<Partial<ExecResult>> = []) {
		const resolves: string[] = [];
		const missing: string[] = [];
		const base = fixtureWith(replies, {
			tmuxMissing(target: string) {
				missing.push(target);
			},
			async resolve(target: string) {
				resolves.push(target);
				return resolved;
			},
			async targets() {
				return [
					{
						id: "dev-box",
						label: "dev-box",
						kind: "vm" as const,
						state: "available" as const,
					},
				];
			},
		});
		return { ...base, resolves, missing };
	}

	function fixtureWith(
		replies: Array<Partial<ExecResult>>,
		resolver: Parameters<typeof createRealTerminal>[0]["resolver"],
	) {
		const calls: Array<{ file: string; args: string[] }> = [];
		const events: string[] = [];
		const queue = [...replies];
		const driver = createRealTerminal({
			loginUser: "user",
			resolver,
			identity: {
				async open(target) {
					events.push(`open ${target.user}@${target.host}:${target.port}`);
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/known_hosts",
						async dispose() {
							events.push("dispose");
						},
					};
				},
			},
			async exec(file, args) {
				calls.push({ file, args });
				return { code: 0, stdout: "", stderr: "", ...queue.shift() };
			},
		});
		return { driver, calls, events };
	}

	test("a machine is reached at the resolved address, port, user and host key alias; its tmux settings are the enrolled ones", async () => {
		const { driver, calls, events, resolves } = vmFixture();
		await driver.ensure({ id: ID, target: "dev-box" });
		expect(resolves).toEqual(["dev-box"]);
		// Host keys are kept under the alias, not under the address.
		expect(events[0]).toBe(`open devuser@${resolved.hostKeyAlias}:22`);
		const args = calls[0]?.args ?? [];
		expect(args).toContain(`HostKeyAlias=${resolved.hostKeyAlias}`);
		expect(args).toContain("devuser@192.168.122.41");
		expect(args[args.indexOf("-p") + 1]).toBe("22");
		expect(remoteArgv(remoteOf(calls[0])).slice(0, 5)).toEqual([
			"-u",
			"-L",
			"neo",
			"-f",
			".config/neo/tmux.conf",
		]);
	});

	test("a machine gets the live settings on its running tmux server and in its own copy of the settings file, idempotently", async () => {
		const { driver, calls } = vmFixture();
		await driver.ensure({ id: ID, target: "dev-box" });
		expect(calls).toHaveLength(3);
		expect(remoteArgv(remoteOf(calls[1]))).toEqual([
			"-u",
			"-L",
			"neo",
			"-f",
			".config/neo/tmux.conf",
			...SETTINGS_ARGV,
		]);
		// `sh -c <script> neo-conf <file> <lines…>`: the file and the lines travel as parameters, never inside the script.
		const remote = remoteOf(calls[2]);
		const words = shArgv(remote);
		expect(words.slice(0, 1)).toEqual(["-c"]);
		expect(words.slice(2)).toEqual([
			"neo-conf",
			".config/neo/tmux.conf",
			...TMUX_LIVE_SETTINGS,
		]);
		expect(words[1]).not.toContain("set-clipboard");
		// The script, run as the machine would: a missing line is appended as it is, one that is there is not.
		const home = mkdtempSync(join(tmpdir(), "neo-conf-"));
		try {
			mkdirSync(join(home, ".config/neo"), { recursive: true });
			const file = join(home, ".config/neo/tmux.conf");
			writeFileSync(file, `set -g mouse on\n${TMUX_LIVE_SETTINGS[0]}\n`);
			execFileSync("sh", ["-c", remote], { cwd: home });
			execFileSync("sh", ["-c", remote], { cwd: home });
			expect(readFileSync(file, "utf8")).toBe(
				["set -g mouse on", ...TMUX_LIVE_SETTINGS, ""].join("\n"),
			);
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
		// Every new session does it again: it may have started a fresh tmux server.
		const before = calls.length;
		await driver.ensure({ id: ID, target: "dev-box" });
		expect(calls.length).toBe(before + 3);
	});

	test("the host keeps working without a resolver, and an unknown target is refused", async () => {
		const { driver } = fixture();
		await expect(driver.ensure({ id: ID, target: "dev-box" })).rejects.toThrow(
			/unknown terminal target/,
		);
		expect(await driver.targets?.()).toEqual([
			{ id: "host", label: "This host", kind: "host" },
		]);
	});

	test("targets are the host and the resolver's machines; useResolver adds a resolver later", async () => {
		const { driver } = vmFixture();
		expect((await driver.targets?.())?.map((t) => t.id)).toEqual([
			"host",
			"dev-box",
		]);
		const { driver: late } = fixture();
		late.useResolver?.({
			resolve: async () => resolved,
			targets: async () => [],
		});
		await expect(late.ensure({ id: ID, target: "x" })).resolves.toBeUndefined();
	});

	test("list, kill and capture go to the target they are given", async () => {
		const { driver, resolves } = vmFixture([
			{ stdout: "" },
			{},
			{ stdout: "text\n" },
		]);
		await driver.list("dev-box");
		await driver.kill(ID, "dev-box");
		await driver.capture(ID, 5, "dev-box");
		expect(resolves).toEqual(["dev-box", "dev-box", "dev-box"]);
	});

	test("a session cannot run as another user than the machine's account", async () => {
		const { driver, calls } = vmFixture();
		await expect(
			driver.ensure({ id: ID, target: "dev-box", user: "root" }),
		).rejects.toThrow(/run as devuser/);
		expect(calls).toHaveLength(0);
	});

	test("a tmux in a machine that cannot be loaded is not reported as missing", async () => {
		const { driver, missing } = vmFixture([
			{ code: 127, stderr: "tmux: error while loading shared libraries: x" },
			{ stdout: "neo-tmux:there\n" },
		]);
		await expect(driver.list("dev-box")).rejects.toThrow(/shared libraries/);
		expect(missing).toEqual([]);
	});

	test("a machine without tmux is CONFLICT with the install hint and the resolver is told, once per command; other failures are not reported as tmux missing", async () => {
		const { driver, missing } = vmFixture([
			{ code: 127, stderr: "sh: 1: tmux: not found" },
			{ stdout: "neo-tmux:missing\n" },
			{ code: 255, stderr: "ssh: connect to host: Connection refused" },
			{ code: 1, stderr: "no server running" },
		]);
		await expect(
			driver.ensure({ id: ID, target: "dev-box" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(missing).toEqual(["dev-box"]);
		await expect(driver.list("dev-box")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await driver.list("dev-box");
		expect(missing).toEqual(["dev-box"]);
	});

	test("a machine without tmux is CONFLICT with the install hint; a failed ssh says the machine, not localhost", async () => {
		const { driver } = vmFixture([
			{ code: 127, stderr: "sh: 1: tmux: not found" },
			{ stdout: "neo-tmux:missing\n" },
			{ code: 255, stderr: "ssh: connect to host: Connection refused" },
			{
				code: 255,
				stderr: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@",
			},
		]);
		await expect(
			driver.ensure({ id: ID, target: "dev-box" }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("install it from the machine's page"),
		});
		await expect(driver.list("dev-box")).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("ssh to the machine failed"),
		});
		await expect(driver.list("dev-box")).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("host key changed"),
		});
	});

	test("an attach to a machine uses its address too", async () => {
		const spawned: string[][] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			resolver: {
				resolve: async () => resolved,
				targets: async () => [],
			},
			identity: {
				async open() {
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/known_hosts",
						async dispose() {},
					};
				},
			},
			spawnPty: ((_file: string, args: string[]) => {
				spawned.push(args);
				return {
					onData() {},
					onExit() {},
					kill() {},
					pause() {},
					resume() {},
					resize() {},
					write() {},
				} as unknown as IPty;
			}) as unknown as typeof spawn,
		});
		await driver.attach(ID, {
			target: "dev-box",
			mode: "control",
			cols: 80,
			rows: 24,
		});
		expect(spawned[0]).toContain("devuser@192.168.122.41");
		expect(spawned[0]).toContain(`HostKeyAlias=${resolved.hostKeyAlias}`);
	});
});

describe("real terminal driver: pasted files", () => {
	const NAME = "paste-20260101120000-0123456789abcdef.png";
	const vm = {
		host: "192.168.122.41",
		port: 22,
		user: "devuser",
		hostKeyAlias: "neo-vm-abc",
	};

	function paste(
		spawnProcess: (file: string, args: string[]) => ChildProcess,
		exec?: (file: string, args: string[]) => Promise<ExecResult>,
	) {
		const events: string[] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			resolver: { resolve: async () => vm, targets: async () => [] },
			identity: {
				async open(target) {
					events.push(`open ${target.user}@${target.host}`);
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/known_hosts",
						async dispose() {
							events.push("dispose");
						},
					};
				},
			},
			exec: exec ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
			spawnProcess,
		});
		return { driver, events };
	}

	/** Runs the remote command string with the local sh, as ssh would on the other machine. */
	function runLocally(cache: string, calls: string[][] = []) {
		return (file: string, args: string[]) => {
			calls.push([file, ...args]);
			return spawn_("/bin/sh", ["-c", args.at(-1) ?? ""], {
				stdio: ["pipe", "pipe", "pipe"],
				env: { PATH: process.env.PATH, HOME: cache, XDG_CACHE_HOME: cache },
			});
		};
	}

	test("a stored file goes through ssh to the target's account, running the script with quoted words", async () => {
		const cache = mkdtempSync(join(tmpdir(), "neo-paste-real-"));
		try {
			const calls: string[][] = [];
			const { driver, events } = paste(runLocally(cache, calls));
			const stored = await driver.storePaste?.({
				target: "dev-box",
				name: NAME,
				size: 5,
				stream: Readable.from([Buffer.from("hello")]),
			});
			expect(stored?.path).toBe(join(cache, ".neo", "uploads", NAME));
			expect(readFileSync(stored?.path ?? "", "utf8")).toBe("hello");
			expect(events).toEqual(["open devuser@neo-vm-abc", "dispose"]);
			const [file, ...args] = calls[0] ?? [];
			expect(file).toBe("ssh");
			expect(args).toContain("devuser@192.168.122.41");
			expect(args).toContain("HostKeyAlias=neo-vm-abc");
			expect(args).not.toContain("-tt");
			// Every word is one quoted word: the script is a single argument, then the mode, the name and the size.
			expect(args.at(-1)?.startsWith("'sh' '-c' '")).toBe(true);
			expect(args.at(-1)?.endsWith(` 'neo-paste' 'store' '${NAME}' '5'`)).toBe(
				true,
			);
		} finally {
			rmSync(cache, { recursive: true, force: true });
		}
	});

	test("the host is reached as the login user over ssh to localhost", async () => {
		const cache = mkdtempSync(join(tmpdir(), "neo-paste-real-"));
		try {
			const calls: string[][] = [];
			const { driver, events } = paste(runLocally(cache, calls));
			await driver.storePaste?.({
				name: NAME,
				size: 1,
				stream: Readable.from([Buffer.from("x")]),
			});
			expect(events[0]).toBe("open user@localhost");
			expect(calls[0]).toContain("user@localhost");
		} finally {
			rmSync(cache, { recursive: true, force: true });
		}
	});

	test("ssh failing is an error that says so, and a changed host key is never trusted", async () => {
		const failing = (stderr: string) => () => {
			const child = spawn_(
				"/bin/sh",
				["-c", `echo '${stderr}' >&2; exit 255`],
				{
					stdio: ["pipe", "pipe", "pipe"],
				},
			);
			return child;
		};
		const refused = paste(failing("Connection timed out"));
		await expect(
			refused.driver.storePaste?.({
				target: "dev-box",
				name: NAME,
				size: 1,
				stream: Readable.from([Buffer.from("x")]),
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Connection timed out"),
		});
		expect(refused.events.at(-1)).toBe("dispose");
		const changed = paste(
			failing("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!"),
		);
		await expect(
			changed.driver.storePaste?.({
				target: "dev-box",
				name: NAME,
				size: 1,
				stream: Readable.from([Buffer.from("x")]),
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a target that cannot be resolved is refused before anything is sent", async () => {
		const spawned = vi.fn();
		const driver = createRealTerminal({
			loginUser: "user",
			identity: { open: vi.fn() },
			spawnProcess: spawned,
		});
		await expect(
			driver.storePaste?.({
				target: "nowhere",
				name: NAME,
				size: 1,
				stream: Readable.from([Buffer.from("x")]),
			}),
		).rejects.toThrow("unknown terminal target");
		expect(spawned).not.toHaveBeenCalled();
	});

	test("remove and sweep run the script through exec and report a refusal", async () => {
		const calls: string[][] = [];
		const { driver } = paste(
			() => {
				throw new Error("not used");
			},
			async (file, args) => {
				calls.push([file, ...args]);
				return {
					code: 0,
					stdout: "OK /home/devuser/.cache/neo/paste\n",
					stderr: "",
				};
			},
		);
		await driver.removePaste?.("dev-box", NAME);
		await driver.sweepPaste?.("dev-box");
		expect(calls[0]?.at(-1)).toContain(` 'remove' '${NAME}' '0'`);
		expect(calls[1]?.at(-1)).toContain(" 'sweep' '' '0'");
		const refused = paste(
			() => {
				throw new Error("not used");
			},
			async () => ({
				code: 1,
				stdout: "ERR FOREIGN /x belongs to another user\n",
				stderr: "",
			}),
		);
		await expect(refused.driver.sweepPaste?.("dev-box")).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});

describe("real terminal driver: scripts, tunnels and the pane directory (VS Code)", () => {
	const vm = {
		host: "192.168.122.41",
		port: 22,
		user: "devuser",
		hostKeyAlias: "neo-vm-abc",
	};

	function build(
		spawnProcess: (file: string, args: string[]) => ChildProcess,
		exec?: (file: string, args: string[]) => Promise<ExecResult>,
	) {
		const events: string[] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			resolver: { resolve: async () => vm, targets: async () => [] },
			identity: {
				async open(target) {
					events.push(`open ${target.user}@${target.host}`);
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/known_hosts",
						async dispose() {
							events.push("dispose");
						},
					};
				},
			},
			exec: exec ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
			spawnProcess,
		});
		return { driver, events };
	}

	/** Runs the remote command string with the local sh, as ssh would on the other machine. */
	const locally =
		(calls: string[][] = []) =>
		(file: string, args: string[]) => {
			calls.push([file, ...args]);
			return spawn_("/bin/sh", ["-c", args.at(-1) ?? ""], {
				stdio: ["pipe", "pipe", "pipe"],
				env: { PATH: process.env.PATH },
			});
		};

	test("runScript sends the script and its words as quoted words to the target's account, and answers what it printed", async () => {
		const calls: string[][] = [];
		const { driver, events } = build(locally(calls));
		const lines: string[] = [];
		const result = await driver.runScript?.({
			target: "dev-box",
			script:
				'echo "first $1"; echo "second $2" >&2; read x; echo "got $x"; exit 3',
			args: ["a b", "it's"],
			stdin: "typed\n",
			onLine: (line) => lines.push(line),
		});
		expect(result).toEqual({
			code: 3,
			stdout: "first a b\ngot typed\n",
			stderr: "second it's\n",
		});
		expect(lines).toEqual(["first a b", "got typed"]);
		const [file, ...args] = calls[0] ?? [];
		expect(file).toBe("ssh");
		expect(args).toContain("devuser@192.168.122.41");
		expect(args).toContain("HostKeyAlias=neo-vm-abc");
		expect(args).not.toContain("-tt");
		expect(args.at(-1)?.startsWith("'sh' '-c' '")).toBe(true);
		expect(args.at(-1)?.endsWith(" 'neo-script' 'a b' 'it'\\''s'")).toBe(true);
		expect(events).toEqual(["open devuser@neo-vm-abc", "dispose"]);
	});

	test("the host is reached as the login user over ssh to localhost", async () => {
		const calls: string[][] = [];
		const { driver, events } = build(locally(calls));
		await driver.runScript?.({ script: "true" });
		expect(events[0]).toBe("open user@localhost");
		expect(calls[0]).toContain("user@localhost");
	});

	test("a script that runs too long, or is aborted, is killed and reported", async () => {
		const { driver } = build(locally());
		await expect(
			driver.runScript?.({ script: "sleep 5", timeoutMs: 100 }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("did not answer in time"),
		});
		const stop = new AbortController();
		const pending = driver.runScript?.({
			script: "sleep 5",
			signal: stop.signal,
		});
		setTimeout(() => stop.abort(), 50);
		await expect(pending).rejects.toMatchObject({ code: "UNAVAILABLE" });
		const early = new AbortController();
		early.abort();
		await expect(
			driver.runScript?.({ script: "sleep 5", signal: early.signal }),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("ssh failing is an error that says so, and a changed host key is never trusted", async () => {
		const failing = (stderr: string) => () =>
			spawn_("/bin/sh", ["-c", `echo '${stderr}' >&2; exit 255`], {
				stdio: ["pipe", "pipe", "pipe"],
			});
		const refused = build(failing("Connection timed out"));
		await expect(
			refused.driver.runScript?.({ target: "dev-box", script: "true" }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Connection timed out"),
		});
		expect(refused.events.at(-1)).toBe("dispose");
		const changed = build(
			failing("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!"),
		);
		await expect(
			changed.driver.runScript?.({ target: "dev-box", script: "true" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a target that cannot be resolved is refused before anything is sent", async () => {
		const spawned = vi.fn();
		const driver = createRealTerminal({
			loginUser: "user",
			identity: { open: vi.fn() },
			spawnProcess: spawned,
		});
		await expect(
			driver.runScript?.({ target: "nowhere", script: "true" }),
		).rejects.toThrow("unknown terminal target");
		await expect(
			driver.openTunnel?.({
				target: "nowhere",
				localSocket: "/run/neo/a.sock",
				remoteSocket: "/home/a/s",
			}),
		).rejects.toThrow("unknown terminal target");
		expect(spawned).not.toHaveBeenCalled();
	});

	test("a tunnel is an ssh -N -L from a unix socket here to a unix socket there, with the machine's pinned host key; closing it ends ssh and removes the key files", async () => {
		const calls: string[][] = [];
		let child: ChildProcess | undefined;
		const { driver, events } = build((file, args) => {
			calls.push([file, ...args]);
			// `exec`: the stand-in for ssh must be the process that gets the kill. dash (the sh of Debian and Ubuntu) keeps a
			// shell around a plain `sleep 30`, and that sleep holds the pipes open, so the child does not "close" for 30 seconds.
			child = spawn_("/bin/sh", ["-c", "exec sleep 30"], {
				stdio: ["pipe", "pipe", "pipe"],
			});
			return child;
		});
		const tunnel = await driver.openTunnel?.({
			target: "dev-box",
			localSocket: "/var/lib/neo-gateway/vscode/dev.sock",
			remoteSocket: "/home/devuser/.local/share/neo/code-server-run/s",
		});
		const args = calls[0] ?? [];
		expect(args).toContain("-N");
		expect(args).toContain(
			"/var/lib/neo-gateway/vscode/dev.sock:/home/devuser/.local/share/neo/code-server-run/s",
		);
		// no TCP listener anywhere: a forward of a port would be reachable by any local process
		expect(args.join(" ")).not.toContain("127.0.0.1:");
		// an old socket is replaced, and the new one is owner and group only (the directory's group opens it)
		expect(args).toContain("StreamLocalBindUnlink=yes");
		expect(args).toContain("StreamLocalBindMask=0117");
		expect(args).toContain("ExitOnForwardFailure=yes");
		expect(args).toContain("ServerAliveInterval=15");
		expect(args).toContain("HostKeyAlias=neo-vm-abc");
		expect(args).toContain("BatchMode=yes");
		expect(args).toContain("devuser@192.168.122.41");
		// no command is run on the machine
		expect(args.at(-1)).toBe("devuser@192.168.122.41");
		expect(args).not.toContain("-tt");
		expect(events).toEqual(["open devuser@neo-vm-abc"]);
		const exited = new Promise<[number | null, string]>((resolve) =>
			tunnel?.onExit((code, stderr) => resolve([code, stderr])),
		);
		tunnel?.close();
		const [code] = await exited;
		expect(code).toBeNull();
		expect(events).toEqual(["open devuser@neo-vm-abc", "dispose"]);
		// idempotent, and a late onExit is called at once
		tunnel?.close();
		const late = await new Promise<number | null>((resolve) =>
			tunnel?.onExit((c) => resolve(c)),
		);
		expect(late).toBeNull();
		child?.kill();
	});

	test("openReverseTunnel runs ssh -N -R remote:local with the forward-failure exit", async () => {
		const calls: string[][] = [];
		let child: ChildProcess | undefined;
		const { driver, events } = build((file, args) => {
			calls.push([file, ...args]);
			child = spawn_("/bin/sh", ["-c", "exec sleep 30"], {
				stdio: ["pipe", "pipe", "pipe"],
			});
			return child;
		});
		const tunnel = await driver.openReverseTunnel?.({
			target: "dev-box",
			remoteSocket: "/home/user/.local/state/neo/claude/events.sock",
			localSocket: "/tmp/cv-x/1.sock",
		});
		const args = calls[0] ?? [];
		expect(args[0]).toBe("ssh");
		expect(args).toContain("-N");
		expect(args).toContain("-R");
		expect(args).toContain(
			"/home/user/.local/state/neo/claude/events.sock:/tmp/cv-x/1.sock",
		);
		expect(args).toContain("ExitOnForwardFailure=yes");
		expect(args).toContain("ServerAliveInterval=15");
		expect(args).toContain("ServerAliveCountMax=3");
		// the StreamLocalBind options belong to the client's own binds, which a reverse forward does not make
		expect(args).not.toContain("StreamLocalBindUnlink=yes");
		expect(args).not.toContain("-L");
		expect(args.join(" ")).not.toContain("127.0.0.1:");
		expect(args.at(-1)).toBe("devuser@192.168.122.41");
		const exited = new Promise<number | null>((resolve) =>
			tunnel?.onExit((code) => resolve(code)),
		);
		tunnel?.close();
		expect(await exited).toBeNull();
		expect(events.at(-1)).toBe("dispose");
		child?.kill();
	});

	test("openReverseTunnel refuses paths that are not plain absolute socket paths, before ssh starts", async () => {
		const calls: string[][] = [];
		const { driver } = build((file, args) => {
			calls.push([file, ...args]);
			return spawn_("/bin/sh", ["-c", "true"], {
				stdio: ["pipe", "pipe", "pipe"],
			});
		});
		const ok = "/tmp/cv-x/1.sock";
		const remote = "/home/user/.local/state/neo/claude/events.sock";
		const bad: Array<[string, string]> = [
			["relative.sock", ok],
			["/a/../b.sock", ok],
			["/a b.sock", ok],
			[`/${"a".repeat(120)}`, ok],
			[remote, "relative.sock"],
			[remote, "/tmp/x y"],
			[remote, remote],
		];
		for (const [remoteSocket, localSocket] of bad)
			await expect(
				driver.openReverseTunnel?.({
					target: "dev-box",
					remoteSocket,
					localSocket,
				}),
			).rejects.toThrow("not a socket path");
		expect(calls).toHaveLength(0);
	});

	test("a tunnel that ssh ends by itself says what ssh said", async () => {
		const { driver } = build(() =>
			spawn_(
				"/bin/sh",
				["-c", "echo 'bind: Address already in use' >&2; exit 255"],
				{ stdio: ["pipe", "pipe", "pipe"] },
			),
		);
		const tunnel = await driver.openTunnel?.({
			target: "dev-box",
			localSocket: "/var/lib/neo-gateway/vscode/dev.sock",
			remoteSocket: "/home/devuser/s",
		});
		const [code, stderr] = await new Promise<[number | null, string]>(
			(resolve) => tunnel?.onExit((c, s) => resolve([c, s])),
		);
		expect(code).toBe(255);
		expect(stderr).toContain("Address already in use");
	});

	test("a forward that sshd refuses keeps ssh running; what ssh says about it is readable while it runs", async () => {
		const { driver } = build(() =>
			spawn_(
				"/bin/sh",
				[
					"-c",
					"echo 'channel 2: open failed: connect failed: open failed' >&2; exec sleep 30",
				],
				{ stdio: ["pipe", "pipe", "pipe"] },
			),
		);
		const tunnel = await driver.openTunnel?.({
			target: "dev-box",
			localSocket: "/var/lib/neo-gateway/vscode/dev.sock",
			remoteSocket: "/home/devuser/s",
		});
		await vi.waitFor(() => expect(tunnel?.stderr()).toContain("open failed"));
		tunnel?.close();
	});

	test("the host is reached by the same forward (ssh to the login user), and only plain socket paths are accepted", async () => {
		const calls: string[][] = [];
		const { driver } = build((file, args) => {
			calls.push([file, ...args]);
			return spawn_("/bin/sh", ["-c", "exec sleep 30"], {
				stdio: ["pipe", "pipe", "pipe"],
			});
		});
		const tunnel = await driver.openTunnel?.({
			target: "host",
			localSocket: "/var/lib/neo-gateway/vscode/host.sock",
			remoteSocket: "/home/user/.local/share/neo/code-server-run/s",
		});
		expect(calls[0]).toContain("user@localhost");
		expect(calls[0]).toContain(
			"/var/lib/neo-gateway/vscode/host.sock:/home/user/.local/share/neo/code-server-run/s",
		);
		tunnel?.close();
		const options = (localSocket: string, remoteSocket: string) => ({
			target: "dev-box",
			localSocket,
			remoteSocket,
		});
		for (const [local, remote] of [
			["relative.sock", "/home/a/s"],
			["/run/neo/a.sock", "/home/a/s:/etc/shadow"],
			["/run/neo/a b.sock", "/home/a/s"],
			["/run/neo/../x.sock", "/home/a/s"],
			["/run/neo/.", "/home/a/s"],
			["/run/neo/..", "/home/a/s"],
			["/run//neo/a.sock", "/home/a/s"],
			["/run/neo/a.sock", "/home/a/$HOME/s"],
			["/run/neo/a.sock", "/run/neo/a.sock"],
			["/run/neo/a.sock", `/home/${"a".repeat(120)}/s`],
		] as const) {
			await expect(
				driver.openTunnel?.(options(local, remote)),
				`${local} ${remote}`,
			).rejects.toThrow("not a socket path");
		}
	});

	test("the pane directory comes from tmux display-message for exactly that session, or null", async () => {
		const calls: Array<{ file: string; args: string[] }> = [];
		const reply = vi.fn();
		reply.mockResolvedValueOnce({
			code: 0,
			stdout: "/home/user/my project\n",
			stderr: "",
		});
		reply.mockResolvedValueOnce({
			code: 1,
			stdout: "",
			stderr: "can't find session",
		});
		reply.mockResolvedValueOnce({ code: 0, stdout: "relative\n", stderr: "" });
		const driver = createRealTerminal({
			loginUser: "user",
			identity: {
				async open() {
					return { keyFile: "/k", knownHostsFile: "/h", async dispose() {} };
				},
			},
			async exec(file, args) {
				calls.push({ file, args });
				return reply();
			},
		});
		expect(await driver.paneCwd?.(ID)).toBe("/home/user/my project");
		const remote = calls[0]?.args.at(-1) ?? "";
		expect(remoteArgv(remote)).toEqual([
			...TMUX_PREFIX,
			"display-message",
			"-p",
			"-t",
			`=neo-${ID}:`,
			"#{pane_current_path}",
		]);
		expect(await driver.paneCwd?.(ID)).toBeNull();
		expect(await driver.paneCwd?.(ID)).toBeNull();
	});

	test("the VS Code server's own tmux session is left out of the list of sessions", async () => {
		const f = fixture([
			{
				stdout:
					`neo-${ID}:1700000000:0:bash:/home/user\n` +
					"neo-code-server:1700000001:0:code-server:/home/user\n",
			},
		]);
		const sessions = await f.driver.list();
		expect(sessions.map((s) => s.name)).toEqual([`neo-${ID}`]);
	});
});

describe("real terminal driver: commands in a machine (spawnRemote)", () => {
	const vm = {
		host: "192.168.122.41",
		port: 22,
		user: "devuser",
		hostKeyAlias: "neo-vm-abc",
	};

	function remote(
		spawnProcess: (file: string, args: string[]) => ChildProcess,
	) {
		const events: string[] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			resolver: { resolve: async () => vm, targets: async () => [] },
			identity: {
				async open(target) {
					events.push(`open ${target.user}@${target.host}`);
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/known_hosts",
						async dispose() {
							events.push("dispose");
						},
					};
				},
			},
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
			spawnProcess,
		});
		return { driver, events };
	}

	const runLocally =
		(calls: string[][] = []) =>
		(file: string, args: string[]) => {
			calls.push([file, ...args]);
			return spawn_("/bin/sh", ["-c", args.at(-1) ?? ""], {
				stdio: ["pipe", "pipe", "pipe"],
			});
		};

	async function run(
		process_: { stdin: NodeJS.WritableStream; stdout: NodeJS.ReadableStream },
		input: string,
	) {
		const chunks: Buffer[] = [];
		process_.stdout.on("data", (c: Buffer) => chunks.push(c));
		process_.stdin.end(input);
		return chunks;
	}

	test("runs the words as one quoted command over the target's ssh account, with the key and pinned host key, and disposes the key files after the exit", async () => {
		const calls: string[][] = [];
		const { driver, events } = remote(runLocally(calls));
		const proc = await driver.spawnRemote?.({
			target: "dev-box",
			command: ["cat", "-"],
		});
		if (!proc) throw new Error("spawnRemote expected");
		const chunks = await run(proc, "hello through cat");
		const exit = await proc.exited;
		expect(exit).toMatchObject({ code: 0, stderr: "" });
		expect(exit.failure).toBeUndefined();
		expect(Buffer.concat(chunks).toString()).toBe("hello through cat");
		expect(events).toEqual(["open devuser@neo-vm-abc", "dispose"]);
		const [file, ...args] = calls[0] ?? [];
		expect(file).toBe("ssh");
		expect(args).toContain("devuser@192.168.122.41");
		expect(args).toContain("HostKeyAlias=neo-vm-abc");
		expect(args).toContain("StrictHostKeyChecking=accept-new");
		expect(args).toContain("UserKnownHostsFile=/run/neo/known_hosts");
		expect(args).toContain("BatchMode=yes");
		// a long transfer notices a dead connection
		expect(args).toContain("ServerAliveInterval=15");
		expect(args).not.toContain("-tt");
		expect(args.at(-1)).toBe("'cat' '-'");
	});

	test("hostile words are single quoted words, never a second command", async () => {
		const calls: string[][] = [];
		const { driver } = remote(runLocally(calls));
		const proc = await driver.spawnRemote?.({
			target: "dev-box",
			command: ["printf", "%s", "it's; touch /tmp/pwned $(id)"],
		});
		if (!proc) throw new Error("spawnRemote expected");
		const chunks = await run(proc, "");
		await proc.exited;
		expect(Buffer.concat(chunks).toString()).toBe(
			"it's; touch /tmp/pwned $(id)",
		);
	});

	test("killing a command that keeps running ends it and disposes the key files", async () => {
		const { driver, events } = remote(() =>
			spawn_("/bin/sh", ["-c", "exec sleep 30"], {
				stdio: ["pipe", "pipe", "pipe"],
			}),
		);
		const proc = await driver.spawnRemote?.({
			target: "dev-box",
			command: ["sleep", "30"],
		});
		if (!proc) throw new Error("spawnRemote expected");
		expect(events).toEqual(["open devuser@neo-vm-abc"]);
		proc.kill();
		const exit = await proc.exited;
		expect(exit.code).not.toBe(0);
		expect(events).toEqual(["open devuser@neo-vm-abc", "dispose"]);
	});

	test("ssh failing (exit 255) is the exit's failure, with the reason; a changed host key is a conflict", async () => {
		const failing = (stderr: string) => () =>
			spawn_("/bin/sh", ["-c", `echo '${stderr}' >&2; exit 255`], {
				stdio: ["pipe", "pipe", "pipe"],
			});
		const refused = remote(failing("Connection timed out"));
		const proc = await refused.driver.spawnRemote?.({
			target: "dev-box",
			command: ["true"],
		});
		const exit = await proc?.exited;
		expect(exit?.code).toBe(255);
		expect(exit?.failure).toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Connection timed out"),
		});
		expect(refused.events.at(-1)).toBe("dispose");
		const changed = remote(
			failing("WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!"),
		);
		const exitChanged = await (
			await changed.driver.spawnRemote?.({
				target: "dev-box",
				command: ["true"],
			})
		)?.exited;
		expect(exitChanged?.failure).toMatchObject({ code: "CONFLICT" });
	});

	test("a command that fails by itself is not an ssh failure", async () => {
		const { driver } = remote(() =>
			spawn_("/bin/sh", ["-c", "echo boom >&2; exit 3"], {
				stdio: ["pipe", "pipe", "pipe"],
			}),
		);
		const exit = await (
			await driver.spawnRemote?.({ target: "dev-box", command: ["false"] })
		)?.exited;
		expect(exit).toMatchObject({ code: 3, stderr: "boom\n" });
		expect(exit?.failure).toBeUndefined();
	});

	test("kill stops the connection and still disposes the key files", async () => {
		const { driver, events } = remote(() =>
			spawn_("/bin/sh", ["-c", "exec sleep 30"], {
				stdio: ["pipe", "pipe", "pipe"],
			}),
		);
		const proc = await driver.spawnRemote?.({
			target: "dev-box",
			command: ["sleep", "30"],
		});
		proc?.kill();
		const exit = await proc?.exited;
		expect(exit?.code).toBeNull();
		expect(events.at(-1)).toBe("dispose");
	});

	test("the host is not a place for it, and an unknown target is refused before ssh starts", async () => {
		const spawned = vi.fn();
		const driver = createRealTerminal({
			loginUser: "user",
			identity: { open: vi.fn() },
			spawnProcess: spawned,
		});
		await expect(
			driver.spawnRemote?.({ target: "host", command: ["true"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			driver.spawnRemote?.({ target: "nowhere", command: ["true"] }),
		).rejects.toThrow("unknown terminal target");
		expect(spawned).not.toHaveBeenCalled();
	});

	test("a target that is stopped is refused with the resolver's reason", async () => {
		const spawned = vi.fn();
		const driver = createRealTerminal({
			loginUser: "user",
			resolver: {
				resolve: async () => {
					throw new NeoError("CONFLICT", "dev-box is not running");
				},
				targets: async () => [],
			},
			identity: { open: vi.fn() },
			spawnProcess: spawned,
		});
		await expect(
			driver.spawnRemote?.({ target: "dev-box", command: ["true"] }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "dev-box is not running",
		});
		expect(spawned).not.toHaveBeenCalled();
	});

	test("the key files are disposed when ssh cannot even start", async () => {
		const { driver, events } = remote(() => {
			throw new Error("spawn ssh ENOENT");
		});
		await expect(
			driver.spawnRemote?.({ target: "dev-box", command: ["true"] }),
		).rejects.toThrow("ENOENT");
		expect(events.at(-1)).toBe("dispose");
	});
});

describe("real terminal driver: what a machine can say in ssh's name", () => {
	const vm = {
		host: "192.168.122.41",
		port: 22,
		user: "devuser",
		hostKeyAlias: "neo-vm-abc",
	};
	const driverWith = (
		spawnProcess: (file: string, args: string[]) => ChildProcess,
		dispose: () => Promise<void> = async () => {},
	) =>
		createRealTerminal({
			loginUser: "user",
			resolver: { resolve: async () => vm, targets: async () => [] },
			identity: {
				async open() {
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/known_hosts",
						dispose,
					};
				},
			},
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
			spawnProcess,
		});

	test("an exit 255 with text from the machine is shown as one short printable line", async () => {
		const hostile = `${"x".repeat(500)}\u001b[31mred\u0007\nsecond line`;
		const driver = driverWith(() =>
			spawn_("/bin/sh", ["-c", `printf '%s' '${hostile}' >&2; exit 255`], {
				stdio: ["pipe", "pipe", "pipe"],
			}),
		);
		const proc = await driver.spawnRemote?.({
			target: "dev-box",
			command: ["x"],
		});
		const message = (await proc?.exited)?.failure?.message ?? "";
		expect(message.startsWith("ssh to the machine failed: xxx")).toBe(true);
		expect(message.length).toBeLessThanOrEqual(240);
		expect(message).not.toContain("\u001b");
		expect(message).not.toContain("\n");
		expect(message).not.toContain("second line");
	});

	test("a key file that cannot be removed does not make `exited` reject", async () => {
		const driver = driverWith(
			() =>
				spawn_("/bin/sh", ["-c", "exit 0"], {
					stdio: ["pipe", "pipe", "pipe"],
				}),
			async () => {
				throw new Error("EBUSY");
			},
		);
		const proc = await driver.spawnRemote?.({
			target: "dev-box",
			command: ["x"],
		});
		await expect(proc?.exited).resolves.toMatchObject({ code: 0 });
	});
});

describe("real terminal driver: reading a Claude Code transcript", () => {
	const UUID = "11111111-1111-4111-8111-111111111111";
	const PATH = `.claude/projects/-work-demo/${UUID}.jsonl`;
	const vm = {
		host: "192.168.122.41",
		port: 22,
		user: "devuser",
		hostKeyAlias: "neo-vm-abc",
	};

	function setup() {
		const home = mkdtempSync(join(tmpdir(), "neo-claude-read-"));
		const calls: string[][] = [];
		const driver = createRealTerminal({
			loginUser: "user",
			resolver: { resolve: async () => vm, targets: async () => [] },
			identity: {
				async open() {
					return {
						keyFile: "/run/neo/key",
						knownHostsFile: "/run/neo/known_hosts",
						async dispose() {},
					};
				},
			},
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
			// ssh would run the remote command string on the other machine: here, with the local sh and a temp HOME
			spawnProcess: (file: string, args: string[]) => {
				calls.push([file, ...args]);
				return spawn_("/bin/sh", ["-c", args.at(-1) ?? ""], {
					stdio: ["pipe", "pipe", "pipe"],
					env: { PATH: process.env.PATH, HOME: home },
				});
			},
		});
		const put = (path: string, data: Buffer | string) => {
			mkdirSync(dirname(join(home, path)), { recursive: true });
			writeFileSync(join(home, path), data);
		};
		return { driver, calls, put, home };
	}

	test("readClaudeTranscript reads a byte range of a transcript as raw bytes, over the target's ssh", async () => {
		const { driver, calls, put } = setup();
		const content = "a\nb\u20ac\n";
		put(PATH, content);
		const result = await driver.readClaudeTranscript?.({
			target: "dev-box",
			path: PATH,
			from: 2,
			maxBytes: 100,
		});
		expect(result?.size).toBe(Buffer.byteLength(content));
		expect(result?.start).toBe(2);
		expect(result?.bytes.toString("utf8")).toBe("b\u20ac\n");
		expect(result?.ino).toMatch(/^\d+$/);
		expect(calls[0]?.[0]).toBe("ssh");
		expect(calls[0]).toContain("devuser@192.168.122.41");
		expect(calls[0]?.at(-1)?.endsWith(` '${PATH}' '2' '100' 'from'`)).toBe(
			true,
		);
	});

	test("readClaudeTranscript fromEnd reads the last maxBytes and says where it started", async () => {
		const { driver, put } = setup();
		put(PATH, "0123456789");
		const result = await driver.readClaudeTranscript?.({
			path: PATH,
			from: 99,
			maxBytes: 4,
			fromEnd: true,
		});
		expect(result).toMatchObject({ size: 10, start: 6 });
		expect(result?.bytes.toString()).toBe("6789");
		const whole = await driver.readClaudeTranscript?.({
			path: PATH,
			from: 0,
			maxBytes: 100,
			fromEnd: true,
		});
		expect(whole).toMatchObject({ size: 10, start: 0 });
	});

	test("readClaudeTranscript answers nothing past the end of the file", async () => {
		const { driver, put } = setup();
		put(PATH, "abc");
		const result = await driver.readClaudeTranscript?.({
			path: PATH,
			from: 3,
			maxBytes: 10,
		});
		expect(result).toMatchObject({ size: 3, start: 3 });
		expect(result?.bytes.length).toBe(0);
	});

	test("readClaudeTranscript answers null for a missing file", async () => {
		const { driver } = setup();
		await expect(
			driver.readClaudeTranscript?.({ path: PATH, from: 0, maxBytes: 10 }),
		).resolves.toBeNull();
	});

	test("readClaudeTranscript refuses any path outside the transcript pattern before ssh starts", async () => {
		const { driver, calls } = setup();
		for (const path of [
			"/etc/passwd",
			".claude/projects/x/../../.ssh/id_ed25519",
			".claude/sessions/1.json",
			".claude/projects/-w/not-a-uuid.jsonl",
			`.claude/projects/-w/${UUID}.jsonl;id`,
			`.claude/projects/-w/${UUID}.jsonl\n`,
			`../.claude/projects/-w/${UUID}.jsonl`,
		])
			await expect(
				driver.readClaudeTranscript?.({ path, from: 0, maxBytes: 10 }),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(0);
	});

	const SUB = `.claude/projects/-work-demo/${UUID}/subagents`;

	test("readClaudeTranscript reads a subagent transcript under the session folder", async () => {
		const { driver, put } = setup();
		put(`${SUB}/agent-scout1.jsonl`, "a\n");
		const result = await driver.readClaudeTranscript?.({
			path: `${SUB}/agent-scout1.jsonl`,
			from: 0,
			maxBytes: 10,
		});
		expect(result?.bytes.toString()).toBe("a\n");
	});

	test("readClaudeTranscript refuses every path outside the three patterns before ssh starts", async () => {
		const { driver, calls } = setup();
		for (const path of [
			`${SUB}/agent-x/../../../.ssh/id_ed25519.jsonl`,
			`${SUB}/agent-.jsonl`,
			`${SUB}/agent-a.meta.json`,
			`${SUB}/agent-a b.jsonl`,
			`${SUB}/agent-a;id.jsonl`,
			`${SUB}/agent-$(id).jsonl`,
			`${SUB}/agent-a@b.jsonl`,
			`${SUB}/agent-${"a".repeat(129)}.jsonl`,
			".claude/projects/-w/not-a-uuid/subagents/agent-a.jsonl",
			`.claude/projects/-w/${UUID}/tool-results/.x`,
			`.claude/projects/-w/${UUID}/tool-results/../x`,
			`.claude/projects/-w/${UUID}/tool-results/a/b`,
			`.claude/projects/-w/${UUID}/subagents/x/agent-a.jsonl`,
			".claude/teams/m3t/config.json",
		])
			await expect(
				driver.readClaudeTranscript?.({ path, from: 0, maxBytes: 10 }),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(0);
	});

	test("readClaudeTranscript answers null for a symlinked transcript", async () => {
		const { driver, put, home } = setup();
		put("secret.jsonl", "SECRET\n");
		mkdirSync(join(home, SUB), { recursive: true });
		symlinkSync(join(home, "secret.jsonl"), join(home, `${SUB}/agent-a.jsonl`));
		await expect(
			driver.readClaudeTranscript?.({
				path: `${SUB}/agent-a.jsonl`,
				from: 0,
				maxBytes: 10,
			}),
		).resolves.toBeNull();
	});

	test("readClaudeTranscript refuses a negative or fractional offset and a size outside 1 byte to 4 MiB", async () => {
		const { driver, calls } = setup();
		for (const bad of [
			{ from: -1, maxBytes: 10 },
			{ from: 1.5, maxBytes: 10 },
			{ from: 0, maxBytes: 0 },
			{ from: 0, maxBytes: CLAUDE_READ_MAX_BYTES + 1 },
			{ from: Number.NaN, maxBytes: 10 },
		])
			await expect(
				driver.readClaudeTranscript?.({ path: PATH, ...bad }),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(0);
	});

	test("readClaudeTranscript returns a 3 MiB range intact (no text cap, no UTF-8 decoding)", async () => {
		const { driver, put } = setup();
		const data = Buffer.alloc(3 * 1024 * 1024 + 5000);
		for (let i = 0; i < data.length; i++) data[i] = (i * 31 + (i >> 8)) & 0xff;
		put(PATH, data);
		const result = await driver.readClaudeTranscript?.({
			path: PATH,
			from: 1000,
			maxBytes: 3 * 1024 * 1024,
		});
		expect(
			result?.bytes.equals(data.subarray(1000, 1000 + 3 * 1024 * 1024)),
		).toBe(true);
		expect(result?.size).toBe(data.length);
	});

	test("ssh failing is an error that says so", async () => {
		const driver = createRealTerminal({
			loginUser: "user",
			resolver: { resolve: async () => vm, targets: async () => [] },
			identity: {
				async open() {
					return {
						keyFile: "/k",
						knownHostsFile: "/h",
						async dispose() {},
					};
				},
			},
			exec: async () => ({ code: 0, stdout: "", stderr: "" }),
			spawnProcess: () =>
				spawn_("/bin/sh", ["-c", "echo 'Connection timed out' >&2; exit 255"], {
					stdio: ["pipe", "pipe", "pipe"],
				}),
		});
		await expect(
			driver.readClaudeTranscript?.({
				target: "dev-box",
				path: PATH,
				from: 0,
				maxBytes: 10,
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Connection timed out"),
		});
	});
});
