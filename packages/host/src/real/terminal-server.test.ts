import { type ChildProcess, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import type { IPty } from "@lydell/node-pty";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
	PtyAttachment,
	ResolvedTerminalTarget,
	TerminalDriver,
} from "../ports.js";
import type { ServerEndpoint } from "../remote/server-ssh.js";
import { createRealTerminal, type ExecResult } from "./terminal.js";

// The terminal driver on a saved server: its generated ssh config, sessions in tmux or kept in neod, sftp, and the calls that are
// not offered. ssh itself is a fake: the tests read what it was given (arguments, environment, the config and key files).

const ID = "abcdefghij";
const TARGET = "srv-0a1b2c3d";
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const PRIVATE_KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-server-key-material\n-----END OPENSSH PRIVATE KEY-----\n";
const JUMP_KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-jump-key-material\n-----END OPENSSH PRIVATE KEY-----\n";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-server-terminal-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const endpoint = (over: Partial<ServerEndpoint> = {}): ServerEndpoint => ({
	address: "192.168.1.50",
	port: 22,
	user: "user",
	signIn: { kind: "key", privateKey: PRIVATE_KEY },
	hostKey: HOST_KEY,
	...over,
});

interface Seen {
	file: string;
	args: string[];
	env?: Record<string, string>;
	config: string;
	files: string[];
	keyMode: number;
	dirMode: number;
	key: string;
}

/** What was on disk and on the command line when ssh would have started. */
function inspect(
	file: string,
	args: string[],
	env?: Record<string, string>,
): Seen {
	const config = args[args.indexOf("-F") + 1] ?? "";
	const folder = join(config, "..");
	return {
		file,
		args,
		env,
		config: existsSync(config) ? readFileSync(config, "utf8") : "",
		files: existsSync(folder) ? readdirSync(folder).sort() : [],
		keyMode: existsSync(join(folder, "key"))
			? statSync(join(folder, "key")).mode & 0o777
			: 0,
		dirMode: existsSync(folder) ? statSync(folder).mode & 0o777 : 0,
		key: existsSync(join(folder, "key"))
			? readFileSync(join(folder, "key"), "utf8")
			: "",
	};
}

function fakePty() {
	const dataCbs: Array<(d: string | Buffer) => void> = [];
	const exitCbs: Array<(e: { exitCode: number; signal?: number }) => void> = [];
	const log: string[] = [];
	const pty = {
		onData: (cb: (d: string | Buffer) => void) => {
			dataCbs.push(cb);
			return { dispose: () => void dataCbs.splice(dataCbs.indexOf(cb), 1) };
		},
		onExit: (cb: (e: { exitCode: number; signal?: number }) => void) =>
			void exitCbs.push(cb),
		write: (d: string | Buffer) => void log.push(`write ${d.toString()}`),
		resize: (c: number, r: number) => void log.push(`resize ${c}x${r}`),
		pause: () => void log.push("pause"),
		resume: () => void log.push("resume"),
		kill: () => void log.push("kill"),
	};
	return {
		pty: pty as unknown as IPty,
		log,
		listeners: () => dataCbs.length,
		emit: (text: string) => {
			for (const cb of dataCbs) cb(Buffer.from(text));
		},
		exit: (exitCode: number) => {
			for (const cb of exitCbs) cb({ exitCode });
		},
	};
}

function fixture(
	server: Partial<{
		endpoint: ServerEndpoint;
		keep: "tmux" | "neod";
		noTmux: boolean;
		label: string;
		jumpLabel: string;
	}> = {},
) {
	const execs: Seen[] = [];
	const ptys: Array<Seen & { fake: ReturnType<typeof fakePty> }> = [];
	const processes: Array<Seen & { child: ReturnType<typeof fakeChild> }> = [];
	// `jumpSaid`: what the jump host's own ssh writes to its file in the call's folder
	const replies: Array<Partial<ExecResult> & { jumpSaid?: string }> = [];
	const missing: string[] = [];
	const state = { keep: server.keep ?? ("tmux" as "tmux" | "neod") };
	const resolved = (): ResolvedTerminalTarget => ({
		host: "192.168.1.50",
		port: 22,
		user: "user",
		hostKeyAlias: null,
		server: {
			endpoint: server.endpoint ?? endpoint(),
			keep: state.keep,
			...(server.noTmux ? { noTmux: true } : {}),
			label: server.label ?? "web-02",
			jumpLabel: server.jumpLabel,
		},
	});
	const vault: string[] = [];
	const driver: TerminalDriver = createRealTerminal({
		loginUser: "user",
		identity: {
			async open(t) {
				vault.push(`${t.user}@${t.host}`);
				return {
					keyFile: "/run/neo/key",
					knownHostsFile: "/run/neo/known_hosts",
					async dispose() {},
				};
			},
		},
		resolver: {
			resolve: async () => resolved(),
			targets: async () => [],
			tmuxMissing(target) {
				missing.push(target);
				state.keep = "neod";
			},
		},
		pinnedKeyDir: dir,
		tmuxConf: async () => "set -g mouse on\n",
		async exec(file, args) {
			execs.push(inspect(file, args));
			const { jumpSaid, ...reply } = replies.shift() ?? {};
			if (jumpSaid) {
				const config = args[args.indexOf("-F") + 1] as string;
				writeFileSync(join(dirname(config), "jump.log"), jumpSaid);
			}
			return {
				code: 0,
				stdout: "OK /home/user/.neo\n",
				stderr: "",
				...reply,
			};
		},
		spawnPty: ((
			file: string,
			args: string[],
			options: { env: Record<string, string> },
		) => {
			const fake = fakePty();
			ptys.push({ ...inspect(file, args, options.env), fake });
			return fake.pty;
		}) as never,
		spawnProcess: (file: string, args: string[]) => {
			const child = fakeChild();
			processes.push({ ...inspect(file, args), child });
			return child as unknown as ChildProcess;
		},
	});
	return { driver, execs, ptys, processes, replies, missing, vault, state };
}

function fakeChild() {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		killed: false,
		kill() {
			child.killed = true;
			child.emit("close", null);
			return true;
		},
	});
	return child;
}

const tmuxRemote = (seen: Seen | undefined): string => seen?.args.at(-1) ?? "";

describe("a saved server in tmux: ssh", () => {
	test("every call is the generated config and the alias, nothing else", async () => {
		const { driver, execs } = fixture();
		await driver.ensure({ id: ID, target: TARGET });
		// the first call puts the tmux settings on the server, the second creates the session
		expect(execs.slice(0, 2).map((e) => e.args.slice(2, 5))).toEqual([
			["-T", "--", "neo-dest"],
			["-T", "--", "neo-dest"],
		]);
		const create = execs[1];
		expect(create?.file).toBe("ssh");
		expect(create?.args[0]).toBe("-F");
		expect(create?.args).not.toContain("-o");
		expect(create?.args).not.toContain("-i");
		expect(create?.args).not.toContain("-l");
		// the script names the settings file only when it is there (see below)
		expect(tmuxRemote(create)).toContain(
			"'neo-tmux' '.config/neo/tmux.conf' 'new-session' '-d' '-s' 'neo-abcdefghij'",
		);
		expect(tmuxRemote(create)).toContain('exec tmux -u -L neo -f "$f" "$@"');
		// the key and the pin are files of a private folder
		expect(create?.files).toEqual(["config", "key", "known_hosts"]);
		expect(create?.keyMode).toBe(0o600);
		expect(create?.dirMode).toBe(0o700);
		expect(create?.key).toBe(PRIVATE_KEY);
		expect(create?.config).toContain("  StrictHostKeyChecking yes\n");
		expect(create?.config).toContain("  HostKeyAlgorithms ssh-ed25519\n");
		expect(create?.config).toContain("  ProxyJump none\n");
	});

	test("the tmux settings go onto the server once, as a file in the account's home", async () => {
		const { driver, execs } = fixture();
		await driver.ensure({ id: ID, target: TARGET });
		await driver.ensure({ id: "bbbbbbbbbb", target: TARGET });
		const writes = execs.filter((e) =>
			tmuxRemote(e).includes(
				"'neo-conf' '.config/neo/tmux.conf' 'set -g mouse on",
			),
		);
		expect(writes).toHaveLength(1);
		expect(tmuxRemote(writes[0])).toContain(
			"'neo-conf' '.config/neo/tmux.conf' 'set -g mouse on\n'",
		);
	});

	test("tmux settings that could not be written are written at the next create", async () => {
		const { driver, execs, replies } = fixture();
		replies.push({ code: 255, stdout: "", stderr: "connection refused\r\n" });
		await driver.ensure({ id: ID, target: TARGET });
		await driver.ensure({ id: "bbbbbbbbbb", target: TARGET });
		await driver.ensure({ id: "cccccccccc", target: TARGET });
		// the write that failed and the one that worked; none after that
		expect(
			execs.filter((e) =>
				tmuxRemote(e).includes(
					"'neo-conf' '.config/neo/tmux.conf' 'set -g mouse on",
				),
			),
		).toHaveLength(2);
	});

	test("the vault's key and trusted hosts are not involved, and no secret is on a command line or in the environment", async () => {
		const { driver, execs, ptys, processes, vault } = fixture({
			endpoint: endpoint({
				jump: {
					address: "bastion.example.com",
					port: 22,
					user: "jumper",
					signIn: { kind: "key", privateKey: JUMP_KEY },
					hostKey: HOST_KEY,
				},
			}),
		});
		await driver.ensure({ id: ID, target: TARGET });
		await driver.attach(ID, {
			target: TARGET,
			mode: "control",
			cols: 80,
			rows: 24,
		});
		await driver.sweepPaste?.(TARGET);
		await driver.openSftp?.(TARGET);
		const all = [...execs, ...ptys, ...processes];
		expect(all.length).toBeGreaterThanOrEqual(4);
		expect(vault).toEqual([]);
		for (const seen of all) {
			const visible = [
				...seen.args,
				...Object.entries(seen.env ?? {}).flat(),
			].join("\n");
			expect(visible).not.toContain("planted-server-key");
			expect(visible).not.toContain("planted-jump-key");
			expect(visible).not.toContain("PRIVATE KEY");
			expect(seen.config).toContain("  ProxyCommand ssh -E ");
			expect(seen.config).not.toContain("planted");
		}
	});

	// tmux reports a `-f` file that is not there on the first attach, in a view that takes what the owner types
	test("tmux is started with the settings file only when it is there, else with none", async () => {
		const { driver, execs } = fixture();
		await driver.ensure({ id: ID, target: TARGET, cwd: "/home/user/a b" });
		const home = join(dir, "home");
		const bin = join(dir, "bin");
		mkdirSync(join(home, ".config/neo"), { recursive: true });
		mkdirSync(bin);
		writeFileSync(join(bin, "tmux"), '#!/bin/sh\nprintf "<%s>" "$@"\n', {
			mode: 0o755,
		});
		/** The remote command as the account's shell runs it, in its home, with a tmux that says its arguments. */
		const run = (path: string) =>
			spawnSync("/bin/sh", ["-c", tmuxRemote(execs[1])], {
				cwd: home,
				env: { PATH: path, HOME: home },
				encoding: "utf8",
			});
		const words = (conf: string) =>
			`<-u><-L><neo><-f><${conf}><new-session><-d><-s><neo-${ID}><-c></home/user/a b>`;
		expect(run(`${bin}:/usr/bin:/bin`).stdout).toBe(words("/dev/null"));
		writeFileSync(join(home, ".config/neo/tmux.conf"), "set -g mouse on\n");
		expect(run(`${bin}:/usr/bin:/bin`).stdout).toBe(
			words(".config/neo/tmux.conf"),
		);
		// no tmux there: the status that sends the session into neod
		expect(run(join(dir, "nothing")).status).toBe(127);
	});

	test("the files are gone after each call, also after a failing one", async () => {
		const { driver, execs, replies } = fixture();
		replies.push(
			{},
			{
				code: 255,
				stderr: "user@192.168.1.50: Permission denied (publickey).",
			},
		);
		await expect(
			driver.ensure({ id: ID, target: TARGET }),
		).rejects.toBeInstanceOf(NeoError);
		expect(execs.length).toBe(2);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("what ssh says is told in the words of the design", async () => {
		const cases: Array<[string, RegExp]> = [
			[
				"user@192.168.1.50: Permission denied (publickey).",
				/^web-02 refused neod's key for user\./,
			],
			[
				"Host key verification failed.",
				/^web-02 answered with a different host key than the one you trusted/,
			],
			[
				"ssh: connect to host 192.168.1.50 port 22: Connection timed out",
				/^web-02 \(192\.168\.1\.50:22\) cannot be reached: connection timed out\. Check that it is on and that no firewall drops the connection\.$/,
			],
		];
		for (const [stderr, message] of cases) {
			const { driver, replies } = fixture();
			replies.push({}, { code: 255, stderr });
			await expect(driver.ensure({ id: ID, target: TARGET })).rejects.toThrow(
				message,
			);
		}
	});

	test("a jump host that refuses neod's key is named with its account", async () => {
		const { driver, replies } = fixture({
			endpoint: endpoint({
				jump: {
					address: "bastion.example.com",
					port: 22,
					user: "jumper",
					signIn: { kind: "key", privateKey: JUMP_KEY },
					hostKey: HOST_KEY,
				},
			}),
			jumpLabel: "bastion",
		});
		const refused = {
			code: 255,
			stdout: "",
			stderr: "Connection closed by UNKNOWN port 65535\r\n",
			jumpSaid:
				"jumper@bastion.example.com: Permission denied (publickey).\r\n",
		};
		// the tmux settings, then the session
		replies.push(refused, refused);
		await expect(driver.ensure({ id: ID, target: TARGET })).rejects.toThrow(
			/^bastion refused neod's key for jumper\./,
		);
	});

	test("a changed host key of the jump host names the jump host", async () => {
		const { driver, replies } = fixture({
			endpoint: endpoint({
				jump: {
					address: "bastion.example.com",
					port: 22,
					user: "jumper",
					signIn: { kind: "key", privateKey: JUMP_KEY },
					hostKey: HOST_KEY,
				},
			}),
			jumpLabel: "bastion",
		});
		replies.push(
			{},
			{
				code: 255,
				stderr: "Connection closed by UNKNOWN port 65535\r\n",
				jumpSaid:
					"Offending ED25519 key in /run/neo/neo-srv-x/jump.known_hosts:1\r\nHost key verification failed.\r\n",
			},
		);
		await expect(driver.ensure({ id: ID, target: TARGET })).rejects.toThrow(
			/^bastion answered with a different host key/,
		);
	});

	test("values ssh must not be given are refused before a file exists", async () => {
		for (const bad of [
			endpoint({ address: "-oProxyCommand=touch" }),
			endpoint({ user: "a b" }),
			endpoint({ port: 70000 }),
			endpoint({ hostKey: "ssh-ed25519 nonsense" }),
			endpoint({ signIn: { kind: "key", privateKey: "" } }),
		]) {
			const { driver, execs } = fixture({ endpoint: bad });
			await expect(driver.ensure({ id: ID, target: TARGET })).rejects.toThrow(
				"The server has settings ssh cannot use",
			);
			expect(execs).toHaveLength(0);
		}
		expect(readdirSync(dir)).toEqual([]);
	});

	test("an attach runs ssh under a terminal with the tmux command, in a clean environment", async () => {
		const { driver, ptys } = fixture();
		await driver.attach(ID, {
			target: TARGET,
			mode: "mirror",
			cols: 100,
			rows: 30,
		});
		const call = ptys[0];
		// the shorter limits of an attached terminal stand before the config, so they win over it
		expect(call?.args.slice(0, 4)).toEqual([
			"-o",
			"ServerAliveInterval=5",
			"-o",
			"ServerAliveCountMax=3",
		]);
		expect(call?.args.slice(6, 9)).toEqual(["-tt", "--", "neo-dest"]);
		expect(tmuxRemote(call)).toContain(
			"'attach-session' '-r' '-t' '=neo-abcdefghij'",
		);
		expect(Object.keys(call?.env ?? {}).sort()).toEqual(["PATH", "TERM"]);
		// the key files go when ssh is over
		expect(readdirSync(dir)).toHaveLength(1);
		call?.fake.exit(0);
		await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
	});

	test("listing asks the server's tmux", async () => {
		const { driver, execs, replies } = fixture();
		replies.push({
			stdout: "neo-abcdefghij:1700000000:0:bash:/home/user\n",
		});
		const sessions = await driver.list(TARGET);
		expect(sessions.map((s) => s.id)).toEqual([ID]);
		expect(tmuxRemote(execs[0])).toContain("'list-sessions'");
	});
});

describe("a saved server: what is not offered", () => {
	test("scripts, transcripts, forwards and commands are refused before ssh runs", async () => {
		const { driver, execs, ptys, processes } = fixture();
		const refused = (call: Promise<unknown> | undefined) =>
			expect(call).rejects.toMatchObject({
				code: "UNAVAILABLE",
				message: "Not available on saved servers",
			});
		await refused(
			driver.runScript?.({ target: TARGET, script: "true", timeoutMs: 1000 }),
		);
		await refused(
			driver.readClaudeTranscript?.({
				target: TARGET,
				path: ".claude/projects/-work-demo/0f8fad5b-d9cb-469f-a165-70867728950e.jsonl",
				from: 0,
				maxBytes: 10,
			} as never),
		);
		await refused(
			driver.openTunnel?.({
				target: TARGET,
				localSocket: "/run/neo/a.sock",
				remoteSocket: "/tmp/b.sock",
			}),
		);
		await refused(
			driver.openReverseTunnel?.({
				target: TARGET,
				localSocket: "/run/neo/a.sock",
				remoteSocket: "/tmp/b.sock",
			}),
		);
		await refused(driver.spawnRemote?.({ target: TARGET, command: ["ls"] }));
		expect([...execs, ...ptys, ...processes]).toHaveLength(0);
		expect(readdirSync(dir)).toEqual([]);
	});

	test("sftp is for saved servers only", async () => {
		const { driver } = fixture();
		await expect(driver.openSftp?.("host")).rejects.toBeInstanceOf(NeoError);
		await expect(driver.openSftp?.("vm-1")).rejects.toBeInstanceOf(NeoError);
	});
});

describe("openSftp", () => {
	test("the subsystem over the generated config, with pipes, and the files go with the process", async () => {
		const { driver, processes } = fixture();
		const process = await driver.openSftp?.(TARGET);
		const call = processes[0];
		expect(call?.args).toEqual([
			"-F",
			expect.stringMatching(/\/config$/),
			"-s",
			"--",
			"neo-dest",
			"sftp",
		]);
		expect(call?.files).toEqual(["config", "key", "known_hosts"]);
		// bytes go through untouched in both directions
		process?.stdin.write(Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3]));
		call?.child.stdout.write(Buffer.from([0, 0, 0, 5, 2, 0, 0, 0, 3]));
		expect(call?.child.stdout.read()).toEqual(
			Buffer.from([0, 0, 0, 5, 2, 0, 0, 0, 3]),
		);
		call?.child.emit("close", 0);
		await expect(process?.exited).resolves.toMatchObject({ code: 0 });
		expect(readdirSync(dir)).toEqual([]);
	});

	test("ssh failing is the exit's failure, told in the words of the server", async () => {
		const { driver, processes } = fixture();
		const process = await driver.openSftp?.(TARGET);
		processes[0]?.child.stderr.write(
			"user@192.168.1.50: Permission denied (publickey).\n",
		);
		await new Promise((resolve) => setImmediate(resolve));
		processes[0]?.child.emit("close", 255);
		const exit = await process?.exited;
		expect(exit?.code).toBe(255);
		expect(exit?.failure?.message).toMatch(/^web-02 refused neod's key/);
		expect(readdirSync(dir)).toEqual([]);
	});

	test.each([
		[255, "subsystem request failed on channel 0\n"],
		[127, "sh: sftp-server: not found\n"],
	])("a server without SFTP is told as that (exit %i)", async (code, said) => {
		const { driver, processes } = fixture();
		const process = await driver.openSftp?.(TARGET);
		processes[0]?.child.stderr.write(said);
		await new Promise((resolve) => setImmediate(resolve));
		processes[0]?.child.emit("close", code);
		await expect(process?.exited).resolves.toMatchObject({
			failure: {
				code: "UNAVAILABLE",
				message:
					"web-02 has no SFTP service, so its files cannot be browsed. The terminal works.",
			},
		});
		expect(readdirSync(dir)).toEqual([]);
	});

	test("an exit after the far side has spoken is not a missing service", async () => {
		const { driver, processes } = fixture();
		const process = await driver.openSftp?.(TARGET);
		const child = processes[0]?.child;
		// what a socket counts, which the fake's stream does not
		Object.assign(child?.stdout ?? {}, { bytesRead: 9 });
		child?.emit("close", 127);
		const exit = await process?.exited;
		expect(exit?.failure?.message ?? "").not.toContain("no SFTP service");
	});

	test("kill ends the process", async () => {
		const { driver, processes } = fixture();
		const process = await driver.openSftp?.(TARGET);
		process?.kill();
		expect(processes[0]?.child.killed).toBe(true);
		await process?.exited;
		expect(readdirSync(dir)).toEqual([]);
	});
});

describe("a saved server without tmux: sessions kept in neod", () => {
	const create = async (
		driver: TerminalDriver,
		ptys: ReturnType<typeof fixture>["ptys"],
		over: { cwd?: string; command?: string } = {},
	) => {
		const started = driver.ensure({ id: ID, target: TARGET, ...over });
		await vi.waitFor(() => expect(ptys).toHaveLength(1));
		// the prompt shows: the connection works
		ptys[0]?.fake.emit("user@web-02:~$ ");
		await started;
	};

	test("ensure starts an ssh -tt login shell in neod, with no tmux call", async () => {
		const { driver, execs, ptys } = fixture({ keep: "neod" });
		await create(driver, ptys);
		expect(execs).toHaveLength(0);
		const call = ptys[0];
		expect(call?.file).toBe("ssh");
		// no remote command: the account's login shell
		expect(call?.args).toEqual([
			"-F",
			expect.stringMatching(/\/config$/),
			"-tt",
			"--",
			"neo-dest",
		]);
		expect(Object.keys(call?.env ?? {}).sort()).toEqual(["PATH", "TERM"]);
	});

	test("a folder and a command are quoted words of one remote command", async () => {
		const { driver, ptys } = fixture({ keep: "neod" });
		await create(driver, ptys, { cwd: "/srv/it's", command: "htop -d 5" });
		expect(ptys[0]?.args.at(-1)).toBe(
			"cd '/srv/it'\\''s' && exec sh -c 'htop -d 5'",
		);
	});

	test("it is listed without ssh, replays its output, and a mirror cannot write", async () => {
		const { driver, execs, ptys } = fixture({ keep: "neod" });
		await create(driver, ptys);
		ptys[0]?.fake.emit("hello\r\n");
		const sessions = await driver.list(TARGET);
		expect(sessions).toHaveLength(1);
		expect(sessions[0]).toMatchObject({
			id: ID,
			name: `neo-${ID}`,
			paneCommand: "ssh",
		});
		expect(execs).toHaveLength(0);

		const control = await driver.attach(ID, {
			target: TARGET,
			mode: "control",
			cols: 90,
			rows: 40,
		});
		const seen: string[] = [];
		control.onData((chunk) => seen.push(Buffer.from(chunk).toString()));
		await new Promise((resolve) => setImmediate(resolve));
		expect(seen.join("")).toContain("hello");
		control.write("ls\n");
		const mirror: PtyAttachment = await driver.attach(ID, {
			target: TARGET,
			mode: "mirror",
			cols: 10,
			rows: 10,
		});
		mirror.write("rm -rf /\n");
		mirror.resize(1, 1);
		expect(ptys[0]?.fake.log).toContain("write ls\n");
		expect(ptys[0]?.fake.log).not.toContain("write rm -rf /\n");
		expect(ptys[0]?.fake.log).toContain("resize 90x40");
		expect(ptys[0]?.fake.log).not.toContain("resize 1x1");
		// detaching keeps the shell
		control.close();
		mirror.close();
		expect(await driver.list(TARGET)).toHaveLength(1);
		expect(ptys[0]?.fake.log).not.toContain("kill");
		// the last lines are readable
		await expect(driver.capture(ID, 5, TARGET)).resolves.toContain("hello");
	});

	test("it ends when ssh exits: not listed, not attachable, the key files removed", async () => {
		const { driver, ptys } = fixture({ keep: "neod" });
		await create(driver, ptys);
		expect(readdirSync(dir)).toHaveLength(1);
		ptys[0]?.fake.exit(0);
		await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
		expect(await driver.list(TARGET)).toEqual([]);
		await expect(
			driver.attach(ID, {
				target: TARGET,
				mode: "control",
				cols: 80,
				rows: 24,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(driver.capture(ID, 5, TARGET)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("nothing watches the start any more once the session is up", async () => {
		const { driver, ptys } = fixture({ keep: "neod" });
		await create(driver, ptys);
		// the one listener left is the store's, which keeps the output for replay
		expect(ptys[0]?.fake.listeners()).toBe(1);
	});

	test("kill ends the process; a session that is not there is not an error", async () => {
		const { driver, ptys, execs } = fixture({ keep: "neod" });
		await create(driver, ptys);
		await driver.kill(ID, TARGET);
		expect(ptys[0]?.fake.log).toContain("kill");
		await driver.kill(ID, TARGET);
		expect(execs).toHaveLength(0);
		expect(await driver.paneCwd?.(ID, TARGET)).toBeNull();
	});

	test("ssh failing at the start is the create's failure, in the server's words", async () => {
		const { driver, ptys } = fixture({ keep: "neod" });
		const started = driver.ensure({ id: ID, target: TARGET });
		const assertion = expect(started).rejects.toThrow(
			/^web-02 refused neod's key for user\./,
		);
		await vi.waitFor(() => expect(ptys).toHaveLength(1));
		ptys[0]?.fake.emit("user@192.168.1.50: Permission denied (publickey).\r\n");
		ptys[0]?.fake.exit(255);
		await assertion;
		expect(await driver.list(TARGET)).toEqual([]);
		await vi.waitFor(() => expect(readdirSync(dir)).toEqual([]));
	});

	test("drain ends the session and waits for its key files to be gone", async () => {
		const { driver, ptys } = fixture({ keep: "neod" });
		await create(driver, ptys);
		const drained = driver.drain?.();
		expect(ptys[0]?.fake.log).toContain("kill");
		ptys[0]?.fake.exit(0);
		await drained;
		expect(readdirSync(dir)).toEqual([]);
	});

	test("paste works as on a machine: the same ssh, the paste script", async () => {
		const { driver, execs } = fixture({ keep: "neod" });
		await driver.sweepPaste?.(TARGET);
		expect(execs).toHaveLength(1);
		expect(execs[0]?.args.slice(2, 5)).toEqual(["-T", "--", "neo-dest"]);
	});
});

describe("a saved server whose tmux is missing", () => {
	test("a create that finds no tmux (127) tells the resolver and starts the session in neod instead", async () => {
		const { driver, replies, missing, ptys, execs } = fixture();
		// the settings file, then `tmux new-session`: command not found
		replies.push(
			{},
			{ code: 127, stderr: "sh: 1: tmux: not found" },
			{ stdout: "neo-tmux:missing\n" },
		);
		const started = driver.ensure({ id: ID, target: TARGET });
		await vi.waitFor(() => expect(ptys).toHaveLength(1));
		ptys[0]?.fake.emit("user@web-02:~$ ");
		await started;
		expect(missing).toEqual([TARGET]);
		expect(execs).toHaveLength(3);
		expect(ptys[0]?.args.slice(2, 5)).toEqual(["-tt", "--", "neo-dest"]);
		// listing is the in-neod session; the server's tmux is not asked again
		const sessions = await driver.list(TARGET);
		expect(sessions.map((s) => s.id)).toEqual([ID]);
		expect(execs).toHaveLength(3);
	});

	test("other calls to such a server say what is missing", async () => {
		const { driver, replies, missing } = fixture();
		replies.push(
			{ code: 127, stderr: "sh: tmux: not found" },
			{ stdout: "neo-tmux:missing\n" },
		);
		await expect(driver.capture(ID, 5, TARGET)).rejects.toThrow(
			/tmux is not installed on the server/,
		);
		expect(missing).toEqual([TARGET]);
	});
});

describe("when a saved server counts as without tmux", () => {
	const LOADER =
		"tmux: error while loading shared libraries: libevent_core-2.1.so.7: cannot open shared object file: Cannot allocate memory\n";

	test("a tmux that is there but cannot be loaded is a failure like any other", async () => {
		const { driver, replies, missing } = fixture();
		const failed = { code: 127, stderr: LOADER };
		const there = { stdout: "neo-tmux:there\n" };
		replies.push(failed, there, failed, there);
		await expect(driver.list(TARGET)).rejects.toThrow(/shared libraries/);
		await expect(driver.has(ID, TARGET)).rejects.toThrow(/shared libraries/);
		expect(missing).toEqual([]);
	});

	test("a look for tmux that fails itself says nothing", async () => {
		const { driver, replies, missing } = fixture();
		const failed = { code: 127, stderr: LOADER };
		replies.push(failed, failed);
		await expect(driver.list(TARGET)).rejects.toThrow(/list-sessions failed/);
		expect(missing).toEqual([]);
	});

	test("the look is the shell's own, and answers with neod's word", async () => {
		const { driver, replies, execs } = fixture();
		replies.push({ code: 127 }, { stdout: "neo-tmux:there\n" });
		await expect(driver.list(TARGET)).rejects.toThrow();
		const remote = execs[1]?.args.at(-1) ?? "";
		const path = (name: string) => {
			const bin = join(dir, name);
			mkdirSync(bin, { recursive: true });
			return bin;
		};
		const without = path("without");
		const withIt = path("with");
		writeFileSync(join(withIt, "tmux"), "", { mode: 0o755 });
		const quoted = /'(command -v tmux[^']*)'/.exec(remote)?.[1] ?? "";
		const look = (bin: string) =>
			spawnSync("/bin/sh", ["-c", quoted], {
				env: { PATH: bin },
				encoding: "utf8",
			}).stdout;
		expect(look(without)).toBe("neo-tmux:missing\n");
		expect(look(withIt)).toBe("neo-tmux:there\n");
	});

	test("kept in neod for want of tmux, the server is still asked about a session neod does not keep", async () => {
		const t = fixture({ keep: "neod", noTmux: true });
		t.replies.push(
			{ code: 127, stderr: "sh: 1: tmux: not found" },
			{ stdout: "neo-tmux:missing\n" },
			{ code: 1, stderr: `can't find session: neo-${ID}\n` },
		);
		await expect(t.driver.has(ID, TARGET)).rejects.toThrow(/not installed/);
		expect(await t.driver.has(ID, TARGET)).toBe("no-session");
		await expect(
			t.driver.attach(ID, {
				target: TARGET,
				mode: "control",
				cols: 80,
				rows: 24,
			}),
		).rejects.toThrow(/tmux was not found on the server/);
	});

	test("kept in neod by the owner, nothing is asked", async () => {
		const { driver, execs } = fixture({ keep: "neod" });
		expect(await driver.has(ID, TARGET)).toBe("no-session");
		await driver.kill(ID, TARGET);
		expect(execs).toEqual([]);
	});

	test("the words of tmux before 2.x for a session that is gone are a certain answer", async () => {
		const { driver, replies } = fixture();
		replies.push({ code: 1, stderr: `session not found: neo-${ID}\n` });
		expect(await driver.has(ID, TARGET)).toBe("no-session");
	});
});
