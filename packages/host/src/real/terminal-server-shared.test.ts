import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { ResolvedTerminalTarget, TerminalDriver } from "../ports.js";
import { createLoginGates, type LoginGates } from "../remote/login-gate.js";
import type { ServerEndpoint } from "../remote/server-ssh.js";
import { createRealTerminal } from "./terminal.js";

// A saved server's shared connection through the terminal driver. ssh is a fake: the tests read what it was given and say
// what it prints and how it ends.

const TARGET = "srv-0a1b2c3d";
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const PRIVATE_KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-server-key-material\n-----END OPENSSH PRIVATE KEY-----\n";
const TRANSCRIPT =
	".claude/projects/-home-user/11111111-2222-3333-4444-555555555555.jsonl";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "nm-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

/** The private folders are gone: the connection has ended and neod has cleared up after it. */
const cleared = (where: string) =>
	expect.poll(() => readdirSync(where)).toEqual([]);

function fakeChild() {
	const child = Object.assign(new EventEmitter(), {
		pid: 4242,
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		killed: false,
		over: false,
		kill() {
			child.killed = true;
			child.end(null);
			return true;
		},
		/** ssh ends: what it printed is read first. */
		end(code: number | null, stdout = "", stderr = "") {
			if (child.over) return;
			child.over = true;
			if (stderr) child.stderr.write(stderr);
			child.stderr.end();
			child.stdout.end(stdout);
			setImmediate(() => {
				child.emit("exit", code);
				child.emit("close", code);
			});
		},
	});
	child.stdin.resume();
	return child;
}
type Child = ReturnType<typeof fakeChild>;

interface Spawned {
	args: string[];
	env?: Record<string, string>;
	config: string;
	child: Child;
	kind: "master" | "follower" | "forward" | "cancel";
}

function fixture(
	options: { endpoint?: Partial<ServerEndpoint>; gates?: LoginGates } = {},
) {
	const spawned: Spawned[] = [];
	const execs: string[][] = [];
	const endpoint: ServerEndpoint = {
		address: "192.168.1.50",
		port: 22,
		user: "user",
		signIn: { kind: "key", privateKey: PRIVATE_KEY },
		hostKey: HOST_KEY,
		...options.endpoint,
	};
	const resolved = (): ResolvedTerminalTarget => ({
		host: "192.168.1.50",
		port: 22,
		user: "user",
		hostKeyAlias: null,
		server: { endpoint, keep: "tmux", label: "web-02" },
	});
	const driver: TerminalDriver = createRealTerminal({
		loginUser: "user",
		identity: {
			open: async () => {
				throw new Error("a saved server has its own key");
			},
		},
		resolver: { resolve: async () => resolved(), targets: async () => [] },
		pinnedKeyDir: dir,
		gates: options.gates ?? createLoginGates(),
		async exec(_file, args) {
			execs.push(args);
			return { code: 0, stdout: "neod-login:ok\n", stderr: "" };
		},
		spawnProcess: (_file, args, env) => {
			const child = fakeChild();
			const config = args[args.indexOf("-F") + 1] ?? "";
			const op = args[args.indexOf("-O") + 1];
			spawned.push({
				args,
				env,
				config: existsSync(config) ? readFileSync(config, "utf8") : "",
				child,
				kind: args.includes("-M")
					? "master"
					: args.includes("-O")
						? (op as "forward" | "cancel")
						: "follower",
			});
			return child as unknown as ChildProcess;
		},
	});
	/** The `at`th ssh of a kind, once it was started. */
	const next = async (kind: Spawned["kind"], at = 0): Promise<Spawned> => {
		for (let i = 0; i < 200; i++) {
			const found = spawned.filter((s) => s.kind === kind)[at];
			if (found) return found;
			await tick();
		}
		throw new Error(`no ${kind} was started`);
	};
	/** The sign-in succeeds. */
	const listen = async (at = 0) => {
		const master = await next("master", at);
		master.child.stdout.write("neod-mux:ready\n");
		return master;
	};
	const kinds = () => spawned.map((s) => s.kind);
	return { driver, spawned, execs, next, listen, kinds };
}

const script = {
	target: TARGET,
	script: "echo hi",
	savedServer: true,
} as const;

describe("opt-in", () => {
	test("without savedServer a saved server is refused and nothing is started", async () => {
		const f = fixture();
		await expect(
			f.driver.runScript?.({ target: TARGET, script: "true" }),
		).rejects.toThrow("Not available on saved servers");
		await expect(
			f.driver.readClaudeTranscript?.({
				target: TARGET,
				path: TRANSCRIPT,
				from: 0,
				maxBytes: 10,
			}),
		).rejects.toThrow("Not available on saved servers");
		await expect(
			f.driver.openTunnel?.({
				target: TARGET,
				localSocket: join(dir, "l"),
				remoteSocket: "/home/user/r",
			}),
		).rejects.toThrow("Not available on saved servers");
		expect(f.spawned).toEqual([]);
		expect(f.execs).toEqual([]);
	});

	test("a command on a machine's way (the file browser) never takes a saved server", async () => {
		const f = fixture();
		await expect(
			f.driver.spawnRemote?.({ target: TARGET, command: ["true"] }),
		).rejects.toThrow("Not available on saved servers");
		expect(f.spawned).toEqual([]);
	});
});

describe("a script on a saved server", () => {
	test("goes as a follower over one signed-in master; the follower cannot sign in", async () => {
		const f = fixture();
		const running = f.driver.runScript?.(script);
		const master = await f.listen();
		const follower = await f.next("follower");
		follower.child.end(0, "hi\n", "words of the server\n");
		expect(await running).toEqual({ code: 0, stdout: "hi\n", stderr: "" });
		// the master signs in as every ssh to a server does, and listens
		expect(master.config).toContain("IdentityFile ");
		expect(master.config).toContain("StrictHostKeyChecking yes");
		expect(master.args).toContain("-M");
		expect(master.args.at(-1)).toContain("neod-mux:ready");
		expect(follower.config).toContain("ProxyCommand false");
		expect(follower.config).not.toContain("IdentityFile /");
		expect(follower.args.slice(2, 5)).toEqual(["-T", "--", "neo-dest"]);
		// nobody holds the server: the connection is let go of, and nothing of it stays
		expect(master.child.killed).toBe(true);
		await cleared(dir);
	});

	test("held: the master is there once, and every call is a follower of it", async () => {
		const f = fixture();
		const hold = f.driver.holdServer?.(TARGET);
		const connecting = hold?.connect();
		const master = await f.listen();
		await connecting;
		for (let i = 0; i < 2; i++) {
			const running = f.driver.runScript?.(script);
			(await f.next("follower", i)).child.end(0, "ok\n");
			await running;
		}
		const read = f.driver.readClaudeTranscript?.({
			target: TARGET,
			path: TRANSCRIPT,
			from: 0,
			maxBytes: 100,
			savedServer: true,
		});
		(await f.next("follower", 2)).child.end(0, "7 5 0\nbytes");
		expect((await read)?.bytes.toString()).toBe("bytes");
		expect(f.kinds()).toEqual(["master", "follower", "follower", "follower"]);
		expect(master.child.killed).toBe(false);
		hold?.release();
		expect(master.child.killed).toBe(true);
	});

	test("held and the line lost: calls fail fast with the server's name, and nothing signs in", async () => {
		const f = fixture();
		const hold = f.driver.holdServer?.(TARGET);
		const connecting = hold?.connect();
		const master = await f.listen();
		await connecting;
		const running = f.driver.runScript?.(script);
		const follower = await f.next("follower");
		const failed = expect(running).rejects.toThrow("web-02 does not answer");
		// the keep-alives end the master, and with it every follower
		master.child.end(255, "", "Timeout, server not responding.\n");
		follower.child.end(255, "", "mux_client: master terminated\n");
		await failed;
		await cleared(dir);
		await expect(f.driver.runScript?.(script)).rejects.toThrow(
			"web-02 does not answer",
		);
		expect(f.kinds()).toEqual(["master", "follower"]);
		hold?.release();
	});

	test("sshd without a channel left is said; the server's words are not", async () => {
		const f = fixture();
		const running = f.driver.runScript?.(script);
		await f.listen();
		(await f.next("follower")).child.end(
			255,
			"",
			"mux_client_request_session: session request failed: Session open refused by peer\nsecret words\n",
		);
		const error = await running?.catch((e: Error) => e);
		expect((error as Error).message).toBe(
			"web-02 has no session left on the shared connection: its sshd allows too few at once (MaxSessions in its sshd_config), or scripts that hang there still hold them",
		);
	});

	test("a script that runs out of time names the server, not a machine", async () => {
		const f = fixture();
		const running = f.driver.runScript?.({ ...script, timeoutMs: 30 });
		const failed = expect(running).rejects.toThrow(
			"web-02 did not answer in time",
		);
		await f.listen();
		await f.next("follower");
		await failed;
	});

	test("a server that cannot be reached is told in neod's words, and no follower is started", async () => {
		const f = fixture();
		const running = f.driver.runScript?.(script);
		const failed = expect(running).rejects.toThrow(/cannot be reached/);
		(await f.next("master")).child.end(
			255,
			"",
			"ssh: connect to host 192.168.1.50 port 22: Connection timed out\r\n",
		);
		await failed;
		expect(f.kinds()).toEqual(["master"]);
	});

	test("a changed host key is told and nothing else runs", async () => {
		const f = fixture();
		const running = f.driver.runScript?.(script);
		const failed = expect(running).rejects.toThrow(/host key/i);
		(await f.next("master")).child.end(
			255,
			"",
			"Host key verification failed.\r\n",
		);
		await failed;
		expect(f.kinds()).toEqual(["master"]);
	});
});

describe("a saved password", () => {
	const password = {
		signIn: {
			kind: "password" as const,
			password: () => "pw",
			gate: `${TARGET}/1`,
		},
	};

	test("the master is the login check: one sign-in, by ssh that asks neod for the password", async () => {
		const f = fixture({ endpoint: password });
		const hold = f.driver.holdServer?.(TARGET);
		const connecting = hold?.connect();
		const master = await f.next("master");
		// what ssh leaves once the server took the login
		const config = master.args[master.args.indexOf("-F") + 1] as string;
		writeFileSync(join(config, "..", "dest.in"), "");
		master.child.stdout.write("neod-mux:ready\n");
		await connecting;
		expect(master.env?.SSH_ASKPASS).toBeTruthy();
		expect(f.execs).toEqual([]);
		expect(f.kinds()).toEqual(["master"]);
		hold?.release();
	});

	test("a refused password is not tried again by anything", async () => {
		const gates = createLoginGates();
		const f = fixture({ endpoint: password, gates });
		const hold = f.driver.holdServer?.(TARGET);
		const connecting = hold?.connect();
		const failed = expect(connecting).rejects.toThrow(/password/i);
		(await f.next("master")).child.end(
			255,
			"",
			"user@192.168.1.50: Permission denied (publickey,password).\r\n",
		);
		await failed;
		expect(gates.refused(`${TARGET}/1`)).toBeDefined();
		await expect(hold?.connect()).rejects.toThrow(/password/i);
		await expect(f.driver.runScript?.(script)).rejects.toThrow(
			/password|not answer/i,
		);
		expect(f.kinds()).toEqual(["master"]);
		expect(f.execs).toEqual([]);
		hold?.release();
	});

	test("its words are searched for the password before they are shown", async () => {
		const f = fixture({ endpoint: password });
		const running = f.driver.runScript?.(script);
		const master = await f.next("master");
		const config = master.args[master.args.indexOf("-F") + 1] as string;
		writeFileSync(join(config, "..", "dest.in"), "");
		master.child.stdout.write("neod-mux:ready\n");
		const follower = await f.next("follower");
		expect(follower.env).toBeUndefined();
		follower.child.end(0, "plain answer\n");
		expect((await running)?.stdout).toBe("plain answer\n");
	});
});

describe("the listener's script while the server is held", () => {
	test("is a further channel; without a hold it is an ssh of its own as before", async () => {
		const f = fixture();
		const alone = await f.driver.spawnServerScript?.({
			target: TARGET,
			script: "listen",
		});
		expect(f.kinds()).toEqual(["follower"]);
		expect(f.spawned[0]?.config).toContain("IdentityFile ");
		alone?.kill();
		await alone?.exited;

		const hold = f.driver.holdServer?.(TARGET);
		const connecting = hold?.connect();
		await f.listen();
		await connecting;
		const child = await f.driver.spawnServerScript?.({
			target: TARGET,
			script: "listen",
		});
		const follower = await f.next("follower", 1);
		expect(follower.config).toContain("ProxyCommand false");
		follower.child.end(255, "", "words of the server\n");
		const exit = await child?.exited;
		expect(exit?.stderr).toBe("");
		expect(exit?.failure?.message).toBe("web-02 does not answer");
		hold?.release();
	});
});

describe("a forward to a saved server", () => {
	const forward = () => ({
		target: TARGET,
		localSocket: join(dir, "l"),
		remoteSocket: "/home/user/.local/state/neo/x.sock",
		savedServer: true as const,
	});

	async function open(f: ReturnType<typeof fixture>) {
		const opening = f.driver.openTunnel?.(forward());
		const master = await f.listen();
		(await f.next("forward")).child.end(0);
		const tunnel = await opening;
		if (!tunnel) throw new Error("no tunnel");
		return { master, tunnel };
	}

	test("is asked of the master and cancelled there when it is closed", async () => {
		const f = fixture();
		const { master, tunnel } = await open(f);
		const asked = f.spawned.find((s) => s.kind === "forward");
		expect(asked?.args.slice(2, 6)).toEqual([
			"-O",
			"forward",
			"-L",
			`${join(dir, "l")}:/home/user/.local/state/neo/x.sock`,
		]);
		const ended = new Promise<number | null>((resolve) =>
			tunnel.onExit((code) => resolve(code)),
		);
		tunnel.close();
		(await f.next("cancel")).child.end(0);
		expect(await ended).toBeNull();
		expect(master.child.killed).toBe(true);
	});

	test("two openings of one socket at once: the first is over before the second is asked, and closing it then cancels nothing", async () => {
		const f = fixture();
		// as VS Code does: the connection stays when a forward of it ends
		const hold = f.driver.holdServer?.(TARGET);
		const first = f.driver.openTunnel?.(forward());
		const second = f.driver.openTunnel?.(forward());
		await f.listen();
		(await f.next("forward")).child.end(0);
		const older = await first;
		(await f.next("cancel")).child.end(0);
		(await f.next("forward", 1)).child.end(0);
		const newer = await second;
		let ended = false;
		newer?.onExit(() => {
			ended = true;
		});
		older?.close();
		await tick();
		await tick();
		expect(f.kinds()).toEqual(["master", "forward", "cancel", "forward"]);
		expect(ended).toBe(false);
		newer?.close();
		(await f.next("cancel", 1)).child.end(0);
		await expect.poll(() => ended).toBe(true);
		hold?.release();
	});

	test("a new opening waits for the cancel of the one before", async () => {
		const f = fixture();
		const { tunnel } = await open(f);
		const hold = f.driver.holdServer?.(TARGET);
		tunnel.close();
		const cancel = await f.next("cancel");
		const again = f.driver.openTunnel?.(forward());
		await tick();
		await tick();
		expect(f.kinds()).toEqual(["master", "forward", "cancel"]);
		cancel.child.end(0);
		(await f.next("forward", 1)).child.end(0);
		await again;
		hold?.release();
	});

	test("ends when the connection does", async () => {
		const f = fixture();
		const { master, tunnel } = await open(f);
		const ended = new Promise<number | null>((resolve) =>
			tunnel.onExit((code) => resolve(code)),
		);
		master.child.end(255);
		expect(await ended).toBe(255);
		expect(f.kinds()).toEqual(["master", "forward"]);
	});

	test("a reset (the key line changed) ends the connection and the forward", async () => {
		const f = fixture();
		const { master, tunnel } = await open(f);
		const ended = new Promise<number | null>((resolve) =>
			tunnel.onExit((code) => resolve(code)),
		);
		f.driver.resetServer?.(TARGET);
		expect(master.child.killed).toBe(true);
		expect(await ended).toBe(255);
	});
});

// The chat view's listener (with the approval socket in it, so a dialog that waits takes no channel of its own), its scripts
// and transcript reads, and VS Code's scripts and forward are all on the one connection. sshd's `MaxSessions` counts shells,
// commands and subsystems, not forwards.
describe("everything of a saved server at once on its one connection", () => {
	const forward = () => ({
		target: TARGET,
		localSocket: join(dir, "l"),
		remoteSocket: "/home/user/.local/state/neo/x.sock",
		savedServer: true as const,
	});

	/** Both holders, the listener and an open forward, over one sign-in. */
	async function allThree() {
		const f = fixture();
		const claude = f.driver.holdServer?.(TARGET);
		const vscode = f.driver.holdServer?.(TARGET);
		const connecting = Promise.all([claude?.connect(), vscode?.connect()]);
		const master = await f.listen();
		await connecting;
		const listener = await f.driver.spawnServerScript?.({
			target: TARGET,
			script: "listen",
		});
		const opening = f.driver.openTunnel?.(forward());
		(await f.next("forward")).child.end(0);
		const tunnel = await opening;
		if (!claude || !vscode || !listener || !tunnel) throw new Error("not up");
		let over = false;
		tunnel.onExit(() => {
			over = true;
		});
		return {
			...f,
			claude,
			vscode,
			master,
			listener,
			tunnel,
			tunnelOver: () => over,
		};
	}

	const followers = (f: Awaited<ReturnType<typeof allThree>>) =>
		f.spawned.filter((s) => s.kind === "follower");

	test("the listener and an open VS Code leave seven channels to the chat; a forward takes none", async () => {
		const f = await allThree();
		const calls = [
			...Array.from({ length: 6 }, () => f.driver.runScript?.(script)),
			f.driver.readClaudeTranscript?.({
				target: TARGET,
				path: TRANSCRIPT,
				from: 0,
				maxBytes: 10,
				savedServer: true,
			}),
		].map((call) => call?.catch(() => null));
		await f.next("follower", 7);
		// one more waits for a place; it is not refused and signs nothing in
		const eighth = f.driver.runScript?.(script);
		for (let i = 0; i < 5; i++) await tick();
		expect(followers(f)).toHaveLength(8);
		(await f.next("follower", 1)).child.end(0);
		(await f.next("follower", 8)).child.end(0);
		await eighth;
		for (const one of followers(f).slice(2, 8)) one.child.end(0);
		await Promise.all(calls);
		expect(f.spawned.filter((s) => s.kind === "master")).toHaveLength(1);
		expect(followers(f)[0]?.child.over).toBe(false);
		f.claude.release();
		f.vscode.release();
	});

	test("VS Code switched off: the listener and the connection stay", async () => {
		const f = await allThree();
		f.tunnel.close();
		(await f.next("cancel")).child.end(0);
		f.vscode.release();
		// its key line was narrowed, while Claude Code holds the server
		f.driver.resetServer?.(TARGET, { unlessHeld: true });
		expect(f.master.child.killed).toBe(false);
		expect(followers(f)[0]?.child.killed).toBe(false);
		f.listener.kill();
		f.claude.release();
		await expect.poll(() => f.master.child.killed).toBe(true);
	});

	test("Claude Code switched off: VS Code's forward and the connection stay", async () => {
		const f = await allThree();
		f.listener.kill();
		f.claude.release();
		for (let i = 0; i < 5; i++) await tick();
		expect(f.master.child.killed).toBe(false);
		expect(f.tunnelOver()).toBe(false);
		f.tunnel.close();
		(await f.next("cancel")).child.end(0);
		f.vscode.release();
		await expect.poll(() => f.master.child.killed).toBe(true);
	});
});

describe("a stop of neod", () => {
	test("drain ends the master and leaves no file", async () => {
		const f = fixture();
		const hold = f.driver.holdServer?.(TARGET);
		const connecting = hold?.connect();
		const master = await f.listen();
		await connecting;
		await f.driver.drain?.();
		expect(master.child.killed).toBe(true);
		await cleared(dir);
	});

	test("holdServer is for saved servers only", () => {
		const f = fixture();
		expect(() => f.driver.holdServer?.("my-vm")).toThrow(/saved server/);
	});
});
