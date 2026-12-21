import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { IPty, spawn } from "@lydell/node-pty";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { PinnedSshTarget, ResolvedTerminalTarget } from "../ports.js";
import { createRealTerminal, type ExecResult } from "./terminal.js";

// The terminal of a box: its own key and its pinned host key, strict, never the vault, and no more than sessions and pasted files.

const ID = "abcdefghij";
const KEY_TYPE_AND_BLOB =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const PRIVATE_KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nbox-terminal-key-for-a-test\n-----END OPENSSH PRIVATE KEY-----\n";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-box-terminal-test-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const box = (
	over: Partial<ResolvedTerminalTarget> = {},
): ResolvedTerminalTarget => ({
	host: "192.168.1.20",
	port: 22,
	user: "user",
	hostKeyAlias: null,
	pinned: { privateKey: PRIVATE_KEY, hostKey: KEY_TYPE_AND_BLOB },
	...over,
});

interface Seen {
	file: string;
	args: string[];
	key: string;
	knownHosts: string;
	keyMode: number;
}

function fixture(
	target: ResolvedTerminalTarget | (() => ResolvedTerminalTarget) = box(),
) {
	const seen: Seen[] = [];
	const vault: string[] = [];
	const read = (args: string[]): Omit<Seen, "file" | "args"> => {
		const keyFile = args[args.indexOf("-i") + 1] ?? "";
		const known =
			args
				.find((a) => a.startsWith("UserKnownHostsFile="))
				?.slice("UserKnownHostsFile=".length) ?? "";
		return {
			key: existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "",
			knownHosts: existsSync(known) ? readFileSync(known, "utf8") : "",
			keyMode: existsSync(keyFile) ? statSync(keyFile).mode & 0o777 : 0,
		};
	};
	const replies: Array<Partial<ExecResult>> = [];
	const driver = createRealTerminal({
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
			resolve: async () => (typeof target === "function" ? target() : target),
			targets: async () => [],
		},
		pinnedKeyDir: dir,
		async exec(file, args) {
			seen.push({ file, args, ...read(args) });
			return { code: 0, stdout: "", stderr: "", ...replies.shift() };
		},
	});
	return { driver, seen, vault, replies };
}

const optionOf = (args: string[], name: string): string | undefined =>
	args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);

describe("the terminal of a box: ssh", () => {
	test("logs in as the box's login user with its own key, strict and with only the pinned host key", async () => {
		const { driver, seen, vault } = fixture(box({ port: 2222 }));
		await driver.ensure({ id: ID, target: "box-0a1b2c3d" });
		const call = seen[0];
		expect(call?.file).toBe("ssh");
		const args = call?.args ?? [];
		expect(optionOf(args, "StrictHostKeyChecking")).toBe("yes");
		expect(args.join(" ")).not.toContain("accept-new");
		expect(optionOf(args, "IdentitiesOnly")).toBe("yes");
		expect(optionOf(args, "IdentityAgent")).toBe("none");
		expect(optionOf(args, "PreferredAuthentications")).toBe("publickey");
		expect(optionOf(args, "BatchMode")).toBe("yes");
		expect(optionOf(args, "GlobalKnownHostsFile")).toBe("/dev/null");
		expect(optionOf(args, "HostKeyAlgorithms")).toBe("ssh-ed25519");
		expect(optionOf(args, "HostKeyAlias")).toBeUndefined();
		expect(args[args.indexOf("-F") + 1]).toBe("/dev/null");
		expect(args[args.indexOf("-p") + 1]).toBe("2222");
		expect(args[args.indexOf("-l") + 1]).toBe("user");
		expect(args.slice(-3, -1)).toEqual(["--", "192.168.1.20"]);
		// the key file is the box's terminal key, 0600; the known_hosts file has exactly the pin
		expect(call?.key).toBe(PRIVATE_KEY);
		expect(call?.keyMode).toBe(0o600);
		expect(call?.knownHosts).toBe(`[192.168.1.20]:2222 ${KEY_TYPE_AND_BLOB}\n`);
		// never the vault's key
		expect(vault).toEqual([]);
		// the key is not on the command line
		expect(args.join("\n")).not.toContain("box-terminal-key-for-a-test");
	});

	test("the files are gone after each call, also after a failing one", async () => {
		const { driver, seen, replies } = fixture();
		replies.push({ code: 255, stderr: "Permission denied (publickey)." });
		await expect(
			driver.ensure({ id: ID, target: "box-0a1b2c3d" }),
		).rejects.toBeInstanceOf(NeoError);
		const keyFile = seen[0]?.args[(seen[0]?.args.indexOf("-i") ?? 0) + 1] ?? "";
		expect(keyFile).not.toBe("");
		expect(existsSync(keyFile)).toBe(false);
		expect(existsSync(join(keyFile, ".."))).toBe(false);
	});

	test("tmux is the one of the box's own settings and the remote command is quoted", async () => {
		const { driver, seen } = fixture();
		await driver.ensure({
			id: ID,
			target: "box-0a1b2c3d",
			cwd: "/home/user",
		});
		const remote = seen[0]?.args.at(-1) ?? "";
		const argv = execFileSync(
			"sh",
			["-c", `tmux() { printf '%s\\0' "$@"; }; ${remote}`],
			{ encoding: "utf8" },
		)
			.split("\0")
			.slice(0, -1);
		expect(argv.slice(0, 5)).toEqual([
			"-u",
			"-L",
			"neo",
			"-f",
			"/usr/share/neo/tmux.conf",
		]);
		expect(argv).toContain("new-session");
	});

	test("a host key that changed is refused by ssh and said so, never trusted", async () => {
		const { driver, replies } = fixture();
		replies.push({
			code: 255,
			stderr:
				"@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.",
		});
		const error = await driver.list("box-0a1b2c3d").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(error).toMatchObject({ code: "CONFLICT" });
		expect(String(error)).not.toContain("box-terminal-key-for-a-test");
	});

	test("a failure message never holds the key", async () => {
		const { driver, replies } = fixture();
		replies.push({ code: 255, stderr: "Load key: error in libcrypto" });
		const error = await driver.list("box-0a1b2c3d").catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect(String((error as Error).message)).not.toContain("PRIVATE KEY");
	});

	test.each([
		["an address that is an ssh option", { host: "-oProxyCommand=x" }],
		["a user that is an ssh option", { user: "-oProxyCommand=x" }],
		[
			"a host key that is not a key",
			{
				pinned: {
					privateKey: PRIVATE_KEY,
					hostKey: "ssh-ed25519 AAAA\nssh-rsa BBBB",
				},
			},
		],
		[
			"a private key with a nul",
			{ pinned: { privateKey: "a\0b", hostKey: KEY_TYPE_AND_BLOB } },
		],
		["a port that is none", { port: 0 }],
	] satisfies Array<[string, Partial<ResolvedTerminalTarget>]>)(
		"%s is refused before a key file is written or ssh runs",
		async (_name, over) => {
			const { driver, seen } = fixture(box(over));
			await expect(driver.list("box-0a1b2c3d")).rejects.toBeInstanceOf(
				NeoError,
			);
			expect(seen).toEqual([]);
		},
	);

	test("the resolver's refusal (offline, switched off) comes through and nothing runs", async () => {
		const { driver, seen } = fixture(() => {
			throw new NeoError("UNAVAILABLE", "box-2 is offline");
		});
		await expect(driver.list("box-0a1b2c3d")).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(seen).toEqual([]);
	});
});

describe("the terminal of a box: attach", () => {
	function ptyFixture() {
		const spawned: Array<{ file: string; args: string[]; key: string }> = [];
		let onExit:
			| ((e: { exitCode: number; signal?: number }) => void)
			| undefined;
		const spawnPty = ((file: string, args: string[]) => {
			const keyFile = args[args.indexOf("-i") + 1] ?? "";
			spawned.push({
				file,
				args,
				key: existsSync(keyFile) ? readFileSync(keyFile, "utf8") : "",
			});
			return {
				onData() {},
				onExit(cb: typeof onExit) {
					onExit = cb;
				},
				pause() {},
				resume() {},
				write() {},
				resize() {},
				kill() {
					onExit?.({ exitCode: 0 });
				},
			} as unknown as IPty;
		}) as unknown as typeof spawn;
		const driver = createRealTerminal({
			loginUser: "user",
			identity: {
				async open() {
					throw new Error("the vault key must not be used for a box");
				},
			},
			resolver: { resolve: async () => box(), targets: async () => [] },
			pinnedKeyDir: dir,
			spawnPty,
			async exec() {
				return { code: 0, stdout: "", stderr: "" };
			},
		});
		return { driver, spawned };
	}

	test("a terminal attaches over ssh -tt with the strict options, and the key is shredded when it ends", async () => {
		const { driver, spawned } = ptyFixture();
		const attachment = await driver.attach(ID, {
			target: "box-0a1b2c3d",
			mode: "control",
			cols: 80,
			rows: 24,
		});
		const call = spawned[0];
		expect(call?.args).toContain("-tt");
		expect(optionOf(call?.args ?? [], "StrictHostKeyChecking")).toBe("yes");
		expect(call?.key).toBe(PRIVATE_KEY);
		const keyFile = call?.args[(call?.args.indexOf("-i") ?? 0) + 1] ?? "";
		expect(existsSync(keyFile)).toBe(true);
		const ended = new Promise<void>((resolve) =>
			attachment.onExit(() => resolve()),
		);
		attachment.close();
		await ended;
		await driver.drain?.();
		expect(existsSync(keyFile)).toBe(false);
	});
});

describe("the terminal of a box: what else may not run over its key", () => {
	const refused = async (
		run: (d: ReturnType<typeof fixture>["driver"]) => Promise<unknown>,
	) => {
		const { driver, seen } = fixture();
		await expect(run(driver)).rejects.toMatchObject({ code: "INVALID" });
		expect(seen).toEqual([]);
	};

	test("a script, a transcript, a tunnel and a command are refused", async () => {
		await refused(
			(d) =>
				d.runScript?.({
					target: "box-0a1b2c3d",
					script: "true",
					timeoutMs: 1000,
				}) as Promise<unknown>,
		);
		await refused(
			(d) =>
				d.openTunnel?.({
					target: "box-0a1b2c3d",
					localSocket: "/run/neo/a.sock",
					remoteSocket: "/run/user/1000/a.sock",
				}) as Promise<unknown>,
		);
		await refused(
			(d) =>
				d.openReverseTunnel?.({
					target: "box-0a1b2c3d",
					localSocket: "/run/neo/a.sock",
					remoteSocket: "/run/user/1000/a.sock",
				}) as Promise<unknown>,
		);
		await refused(
			(d) =>
				d.spawnRemote?.({
					target: "box-0a1b2c3d",
					command: ["ls"],
				}) as Promise<unknown>,
		);
	});

	test("the pinned type is what the resolver hands over", () => {
		const pinned: PinnedSshTarget = box().pinned as PinnedSshTarget;
		expect(Object.keys(pinned).sort()).toEqual(["hostKey", "privateKey"]);
	});
});
