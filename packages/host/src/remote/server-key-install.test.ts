import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { TextPty } from "../pty-text.js";
import {
	installServerKey,
	KEY_INSTALL_SCRIPT,
	KEY_REMOVE_SCRIPT,
	removeServerKey,
	SERVER_KEY_OPTIONS,
	SERVER_TEST_SCRIPT,
	testServer,
} from "./server-key-install.js";
import type { ServerEndpoint, ServerHop } from "./server-ssh.js";
import { RemoteError } from "./types.js";

const PASSWORD = "hunter2-planted-password";
const PRIVATE_KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-secret-key-material\n-----END OPENSSH PRIVATE KEY-----\n";
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const PUBLIC_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGNlcnRpZmljYXRlZm9yYXRlc3Q";
const COMMENT = "neod-srv-0a1b2c3d";

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-key-install-test-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const TARGET = {
	address: "192.168.1.50",
	port: 22,
	user: "user",
	hostKey: HOST_KEY,
};

interface Spawned {
	file: string;
	args: string[];
	env: Record<string, string>;
	config: string;
	knownHosts: string;
	typed: string[];
	killed: boolean;
}

/** A pty that plays a script of what ssh prints: each step is shown after the previous one (the password is typed after a prompt). */
function fakePty(steps: string[], exitCode: number | "never" = 0) {
	const spawned: Spawned[] = [];
	const spawnPty = (
		file: string,
		args: string[],
		env: Record<string, string>,
	) => {
		const configFile = args[args.indexOf("-F") + 1] ?? "";
		const record: Spawned = {
			file,
			args,
			env,
			config: readFileSync(configFile, "utf8"),
			knownHosts: readFileSync(join(configFile, "..", "known_hosts"), "utf8"),
			typed: [],
			killed: false,
		};
		spawned.push(record);
		let onData: (text: string) => void = () => {};
		let onExit: (code: number | null) => void = () => {};
		let next = 0;
		const show = () => {
			const step = steps[next++];
			if (step !== undefined) onData(step);
			if (next >= steps.length && exitCode !== "never" && !record.killed)
				queueMicrotask(() => onExit(exitCode));
		};
		const pty: TextPty = {
			onData(cb) {
				onData = cb;
				queueMicrotask(show);
			},
			onExit(cb) {
				onExit = cb;
			},
			write(text) {
				record.typed.push(text);
				queueMicrotask(show);
			},
			kill() {
				record.killed = true;
				onExit(null);
			},
		};
		return pty;
	};
	return { spawnPty, spawned };
}

const install = (
	steps: string[],
	over: Partial<Parameters<typeof installServerKey>[0]> = {},
	exitCode: number | "never" = 0,
) => {
	const { spawnPty, spawned } = fakePty(steps, exitCode);
	const run = installServerKey({
		target: TARGET,
		name: "web-02",
		password: PASSWORD,
		publicKeyLine: `${PUBLIC_KEY} ${COMMENT}`,
		comment: COMMENT,
		spawnPty,
		baseDir: base,
		timeoutMs: 2000,
		...over,
	});
	return { run, spawned };
};

describe("installServerKey", () => {
	test("types the password into the prompt once, and the password is nowhere else", async () => {
		const { run, spawned } = install([
			"user@192.168.1.50's password: ",
			`${PASSWORD}\r\nneod-key:ok\r\n`,
		]);
		await run;
		const call = spawned[0];
		expect(call?.typed).toEqual([`${PASSWORD}\n`]);
		expect(call?.file).toBe("ssh");
		// not in argv, not in the environment, not in the config or the known_hosts file
		const everywhere = [
			...(call?.args ?? []),
			...Object.values(call?.env ?? {}),
			call?.config,
			call?.knownHosts,
		].join("\n");
		expect(everywhere).not.toContain(PASSWORD);
		expect(Object.keys(call?.env ?? {}).sort()).toEqual([
			"LANG",
			"PATH",
			"TERM",
		]);
		// the folder is gone when the call is over
		expect(readdirSync(base)).toEqual([]);
	});

	test("the config asks for the one password, strictly against the pinned host key", async () => {
		const { run, spawned } = install(["password: ", "neod-key:ok\r\n"]);
		await run;
		const call = spawned[0];
		expect(call?.args.slice(0, 1)).toEqual(["-F"]);
		expect(call?.args.slice(2, 5)).toEqual(["-tt", "--", "neo-dest"]);
		for (const line of [
			"PreferredAuthentications password,keyboard-interactive",
			"PubkeyAuthentication no",
			"PasswordAuthentication yes",
			"NumberOfPasswordPrompts 1",
			"BatchMode no",
			"StrictHostKeyChecking yes",
			"ClearAllForwardings yes",
			"HostKeyAlgorithms ssh-ed25519",
		])
			expect(call?.config).toContain(`  ${line}\n`);
		expect(call?.config).not.toMatch(/IdentityFile/);
		expect(call?.knownHosts).toBe(`192.168.1.50 ${HOST_KEY}\n`);
		// the remote command is the script with the key and the comment as parameters
		const remote = call?.args.at(-1) ?? "";
		expect(remote).toContain(`'neo-key' '${PUBLIC_KEY}' '${COMMENT}'`);
		expect(remote.startsWith("'sh' '-c' '")).toBe(true);
	});

	test("a second prompt means the password was wrong: it is not typed again", async () => {
		const { run, spawned } = install([
			"password: ",
			"Permission denied, please try again.\r\nuser@192.168.1.50's password: ",
		]);
		await expect(run).rejects.toMatchObject({
			code: "INVALID",
			message: "Wrong user or password.",
		});
		expect(spawned[0]?.typed).toEqual([`${PASSWORD}\n`]);
		expect(spawned[0]?.killed).toBe(true);
	});

	test("a server that never asks for a password does not take password logins", async () => {
		const { run, spawned } = install(
			["user@192.168.1.50: Permission denied (publickey).\r\n"],
			{},
			255,
		);
		await expect(run).rejects.toMatchObject({
			code: "INVALID",
			message: "web-02 does not accept passwords for user. Sign in with a key.",
		});
		expect(spawned[0]?.typed).toEqual([]);
	});

	test("a linked authorized_keys is said in a sentence", async () => {
		const { run } = install(["password: ", "neod-key:link\r\n"]);
		await expect(run).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"authorized_keys of user on web-02 is a link to another file. neod did not change it. Add neod's key to that file yourself (Servers › web-02 › Sign-in).",
		});
	});

	// as OpenSSH 10.0 writes it (sshconnect2.c `userauth()`): the jump's ssh refuses before the server is ever reached
	test("a jump host that refuses neod's key is named, and no password is typed", async () => {
		const jump: ServerHop = {
			address: "bastion.example.com",
			port: 22,
			user: "jumper",
			signIn: { kind: "key", privateKey: PRIVATE_KEY },
			hostKey: HOST_KEY,
		};
		const { run, spawned } = install(
			["jumper@bastion.example.com: Permission denied (publickey).\r\n"],
			{ target: { ...TARGET, jump }, jumpName: "bastion" },
			255,
		);
		await expect(run).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"bastion refused neod's key for jumper. Add the key on the server (Servers › bastion › Sign-in) or set it up with the password.",
		});
		expect(spawned[0]?.typed).toEqual([]);
	});

	test("a wrong user or password after the prompt", async () => {
		const { run } = install(
			["password: ", "Permission denied (publickey,password).\r\n"],
			{},
			255,
		);
		await expect(run).rejects.toMatchObject({
			message: "Wrong user or password.",
		});
	});

	test("a password of up to 1023 bytes without a line break is taken, a longer one is told so", async () => {
		// ssh reads 1023 bytes of an answer and cuts the rest: a longer password would read as a wrong one
		const longest = `${"\u00fc".repeat(511)}a`;
		const taken = install(["password: ", "neod-key:ok\r\n"], {
			password: longest,
		});
		await taken.run;
		expect(taken.spawned[0]?.typed).toEqual([`${longest}\n`]);
		for (const password of [
			"\u00fc".repeat(512),
			"x".repeat(1024),
			"a\nb",
			"a\rb",
		]) {
			const { run, spawned } = install(["password: "], { password });
			await expect(run).rejects.toMatchObject({
				code: "INVALID",
				message: "A password can have up to 1023 bytes and no line break.",
			});
			expect(spawned).toHaveLength(0);
		}
	});

	test("a password that is part of neod's own marker does not hide the answer", async () => {
		await expect(
			install(["password: ", "neod-key:ok\r\n"], { password: "neod" }).run,
		).resolves.toBeUndefined();
		await expect(
			install(["password: ", "neod-key:link\r\n"], { password: "key" }).run,
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a changed host key is refused before any password is typed", async () => {
		const { run, spawned } = install(
			[
				"REMOTE HOST IDENTIFICATION HAS CHANGED!\r\nHost key verification failed.\r\n",
			],
			{},
			255,
		);
		await expect(run).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(run).rejects.toThrow(
			/^web-02 answered with a different host key/,
		);
		expect(spawned[0]?.typed).toEqual([]);
	});

	test("a server that cannot be reached, and one that does not answer in time", async () => {
		await expect(
			install(
				["ssh: connect to host 192.168.1.50 port 22: Connection refused\r\n"],
				{},
				255,
			).run,
		).rejects.toThrow(
			"web-02 (192.168.1.50:22) cannot be reached: connection refused.",
		);
		await expect(
			install(["password: "], { timeoutMs: 30 }, "never").run,
		).rejects.toThrow("web-02 did not answer in time");
	});

	test("an echoed password is in no thrown message", async () => {
		const { run } = install(
			[
				"password: ",
				// the terminal echoed the password on a line of its own, which ssh's text is read from first
				`${PASSWORD}\r\nssh: connect to host 192.168.1.50 port 22: Connection refused\r\n`,
			],
			{},
			255,
		);
		const error = await run.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect((error as Error).message).toContain("cannot be reached");
		expect(String((error as Error).message)).not.toContain(PASSWORD);
		expect(JSON.stringify(error)).not.toContain(PASSWORD);
	});

	test("what is refused before ssh runs", async () => {
		for (const over of [
			{ publicKeyLine: `${PUBLIC_KEY}' ; touch /x ; '` },
			{ publicKeyLine: `${PUBLIC_KEY} "quoted"` },
			{ publicKeyLine: `${PUBLIC_KEY} a$(b)` },
			{ publicKeyLine: `${PUBLIC_KEY}\nssh-ed25519 AAAA other` },
			{ publicKeyLine: "ssh-dss AAAAB3NzaC1kc3MAAACBAP" },
			{ publicKeyLine: "" },
			{ comment: "neod-x'y" },
			{ comment: "evil" },
			{ comment: "neod-" },
			{ password: "" },
			{ password: "a\nb" },
			{ password: "x".repeat(2000) },
			{ target: { ...TARGET, address: "-oProxyCommand=x" } },
			{ target: { ...TARGET, hostKey: "nonsense" } },
			{ target: { ...TARGET, hostKey: `${HOST_KEY}\n${HOST_KEY}` } },
		]) {
			const { run, spawned } = install(["password: "], over);
			await expect(run).rejects.toBeInstanceOf(NeoError);
			expect(spawned).toHaveLength(0);
		}
		expect(readdirSync(base)).toEqual([]);
	});

	test("the line options are exactly restrict,pty", () => {
		expect(SERVER_KEY_OPTIONS).toBe("restrict,pty");
		expect(KEY_INSTALL_SCRIPT).toContain('"restrict,pty $key $comment"');
		expect(KEY_INSTALL_SCRIPT).not.toMatch(/from=|command=|permitopen/);
	});

	test("through a jump host: the jump logs in with its key, strictly", async () => {
		const jump: ServerHop = {
			address: "bastion.example.com",
			port: 2222,
			user: "jumper",
			signIn: { kind: "key", privateKey: PRIVATE_KEY },
			hostKey: HOST_KEY,
		};
		const { run, spawned } = install(["password: ", "neod-key:ok\r\n"], {
			target: { ...TARGET, jump },
		});
		await run;
		const config = spawned[0]?.config ?? "";
		expect(config).toContain("  ProxyJump neo-jump\n");
		const jumpBlock = config.slice(0, config.indexOf("Host neo-dest"));
		expect(jumpBlock).toContain("  BatchMode yes\n");
		expect(jumpBlock).toContain("  PreferredAuthentications publickey\n");
		expect(config).not.toContain("planted-secret");
		expect(spawned[0]?.args.join("\n")).not.toContain("planted-secret");
	});
});

describe("the scripts, run for real in a scratch home (no ssh)", () => {
	const run = (script: string, home: string, ...args: string[]): string =>
		execFileSync("sh", ["-c", script, "neo-key", ...args], {
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
			encoding: "utf8",
			// a failing script's complaint belongs to the thrown error, not to the test run's output
			stdio: ["ignore", "pipe", "pipe"],
		});
	const authorized = (home: string) => join(home, ".ssh", "authorized_keys");
	const OTHER =
		"ssh-ed25519 AAAAOTHERKEYOTHERKEYOTHERKEY colleague@example.com";
	const OLD = `restrict,pty ssh-ed25519 AAAAOLDOLDOLDOLDOLDOLDOLD ${COMMENT}`;

	test("install makes the folder and the file, appends the line, 0600", () => {
		const home = join(base, "home1");
		mkdirSync(home);
		expect(run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT).trim()).toBe(
			"neod-key:ok",
		);
		expect(readFileSync(authorized(home), "utf8")).toBe(
			`restrict,pty ${PUBLIC_KEY} ${COMMENT}\n`,
		);
		expect(statSync(authorized(home)).mode & 0o777).toBe(0o600);
		expect(statSync(join(home, ".ssh")).mode & 0o777).toBe(0o700);
	});

	test("install replaces neod's earlier line and keeps every other line", () => {
		const home = join(base, "home2");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(authorized(home), `${OTHER}\n${OLD}\n# a note\n`);
		run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT);
		run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT);
		expect(readFileSync(authorized(home), "utf8")).toBe(
			`${OTHER}\n# a note\nrestrict,pty ${PUBLIC_KEY} ${COMMENT}\n`,
		);
		expect(readdirSync(join(home, ".ssh")).sort()).toEqual(["authorized_keys"]);
	});

	test("a comment that is only the tail of another comment is not touched", () => {
		const home = join(base, "home3");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		const neighbour = `ssh-ed25519 AAAANEIGHBOUR x-${COMMENT}`;
		writeFileSync(authorized(home), `${neighbour}\n`);
		run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT);
		expect(readFileSync(authorized(home), "utf8")).toContain(`${neighbour}\n`);
	});

	test("remove takes only neod's line out, and says so; again it says absent", () => {
		const home = join(base, "home4");
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(authorized(home), `${OTHER}\n${OLD}\n`);
		expect(run(KEY_REMOVE_SCRIPT, home, COMMENT).trim()).toBe(
			"neod-key:removed",
		);
		expect(readFileSync(authorized(home), "utf8")).toBe(`${OTHER}\n`);
		expect(run(KEY_REMOVE_SCRIPT, home, COMMENT).trim()).toBe(
			"neod-key:absent",
		);
		const empty = join(base, "home5");
		mkdirSync(empty);
		expect(run(KEY_REMOVE_SCRIPT, empty, COMMENT).trim()).toBe(
			"neod-key:absent",
		);
		expect(existsSync(join(empty, ".ssh"))).toBe(false);
	});

	// root reads a file whatever its mode says, so the failing read cannot be made there
	test.skipIf(process.getuid?.() === 0)(
		"a key file that cannot be read is left as it is: the other keys are not lost",
		() => {
			const home = join(base, "home6");
			mkdirSync(join(home, ".ssh"), { recursive: true });
			const before = `${OTHER}\n${OLD}\n`;
			writeFileSync(authorized(home), before);
			// writable (so `touch` passes) but not readable: grep fails, which is not "no other line"
			chmodSync(authorized(home), 0o200);
			expect(() =>
				run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT),
			).toThrow();
			expect(() => run(KEY_REMOVE_SCRIPT, home, COMMENT)).toThrow();
			chmodSync(authorized(home), 0o600);
			expect(readFileSync(authorized(home), "utf8")).toBe(before);
			expect(readdirSync(join(home, ".ssh"))).toEqual(["authorized_keys"]);
		},
	);

	/** Lines of other people that are not valid text: a Latin-1 byte, a NUL, a carriage return, bytes no encoding has. */
	const BYTES = [
		"ssh-ed25519 AAAAOTHERLATINLATINLATIN M\xfcller@old-laptop",
		"ssh-ed25519 AAAAOTHERNULNULNULNULNULNUL a\x00b@example.com",
		"ssh-ed25519 AAAAOTHERCRCRCRCRCRCRCRCR windows@example.com\r",
		"# \xff\xfe\x80 a note",
	];
	const bytes = (...lines: string[]): Buffer =>
		Buffer.from(lines.map((line) => `${line}\n`).join(""), "latin1");
	/** The script in a UTF-8 locale, as sshd and PAM start a command on a Debian server. */
	const runUtf8 = (script: string, home: string, ...args: string[]): string =>
		execFileSync("sh", ["-c", script, "neo-key", ...args], {
			env: {
				PATH: process.env.PATH ?? "/usr/bin:/bin",
				HOME: home,
				LANG: "en_US.UTF-8",
				LC_ALL: "en_US.UTF-8",
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
	const homeWith = (name: string, content: Buffer): string => {
		const home = join(base, name);
		mkdirSync(join(home, ".ssh"), { recursive: true });
		writeFileSync(authorized(home), content);
		return home;
	};

	test("lines that are not valid text survive install and removal byte for byte", () => {
		const home = homeWith("bytes", bytes(...BYTES, OLD));
		expect(runUtf8(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT).trim()).toBe(
			"neod-key:ok",
		);
		expect(readFileSync(authorized(home)).toString("latin1")).toBe(
			bytes(...BYTES, `restrict,pty ${PUBLIC_KEY} ${COMMENT}`).toString(
				"latin1",
			),
		);
		expect(runUtf8(KEY_REMOVE_SCRIPT, home, COMMENT).trim()).toBe(
			"neod-key:removed",
		);
		expect(readFileSync(authorized(home)).toString("latin1")).toBe(
			bytes(...BYTES).toString("latin1"),
		);
		expect(readdirSync(join(home, ".ssh"))).toEqual(["authorized_keys"]);
	});

	test("neod's line is removed when the file was saved with CRLF endings, the other lines stay as they are", () => {
		const other = `${OTHER}\r\n`;
		const home = homeWith(
			"crlf",
			Buffer.from(`${other}${OLD}\r\n# a note\r\n`),
		);
		expect(run(KEY_REMOVE_SCRIPT, home, COMMENT).trim()).toBe(
			"neod-key:removed",
		);
		expect(readFileSync(authorized(home), "utf8")).toBe(`${other}# a note\r\n`);
		// and in a linked list it is seen
		const linked = linkedHome("crlf-linked", `${OLD}\r\n`);
		expect(run(KEY_REMOVE_SCRIPT, linked.home, COMMENT).trim()).toBe(
			"neod-key:link",
		);
	});

	test("install replaces neod's line with a CRLF ending instead of adding a second one", () => {
		const home = homeWith(
			"crlf-install",
			Buffer.from(`${OTHER}\r\n${OLD}\r\n`),
		);
		run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT);
		expect(readFileSync(authorized(home), "utf8")).toBe(
			`${OTHER}\r\nrestrict,pty ${PUBLIC_KEY} ${COMMENT}\n`,
		);
	});

	test("a last line without a newline stays whole, and is not taken for neod's", () => {
		const home = homeWith("nonewline", Buffer.from(OTHER));
		expect(run(KEY_REMOVE_SCRIPT, home, COMMENT).trim()).toBe(
			"neod-key:absent",
		);
		expect(readFileSync(authorized(home), "utf8")).toBe(OTHER);
		run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT);
		expect(readFileSync(authorized(home), "utf8")).toBe(
			`${OTHER}\nrestrict,pty ${PUBLIC_KEY} ${COMMENT}\n`,
		);
	});

	test("a filter that loses a line of somebody else is caught: the file is not replaced", () => {
		// what GNU grep does with a line it cannot decode: it leaves it out and still says all is well
		const bin = join(base, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "grep"),
			"#!/bin/sh\n/usr/bin/grep \"$@\" | /usr/bin/sed '/colleague/d'\n",
			{ mode: 0o755 },
		);
		const before = Buffer.from(`${OTHER}\n# a note\n${OLD}\n`);
		const home = homeWith("lossy", before);
		const lossy = (script: string, ...args: string[]) =>
			execFileSync("sh", ["-c", script, "neo-key", ...args], {
				env: { PATH: `${bin}:${process.env.PATH}`, HOME: home },
				stdio: ["ignore", "pipe", "pipe"],
			});
		expect(() => lossy(KEY_INSTALL_SCRIPT, PUBLIC_KEY, COMMENT)).toThrow();
		expect(() => lossy(KEY_REMOVE_SCRIPT, COMMENT)).toThrow();
		expect(readFileSync(authorized(home))).toEqual(before);
		expect(readdirSync(join(home, ".ssh"))).toEqual(["authorized_keys"]);
	});

	/** `authorized_keys` as a link to a key list kept somewhere else (a dotfiles folder, a managed list). */
	const linkedHome = (name: string, content: string | null) => {
		const home = join(base, name);
		mkdirSync(join(home, ".ssh"), { recursive: true });
		const list = join(home, "key-list");
		if (content !== null) writeFileSync(list, content);
		symlinkSync(list, authorized(home));
		return { home, list };
	};

	test("a linked authorized_keys is neither replaced nor written through on install", () => {
		const { home, list } = linkedHome("linked", `${OTHER}\n`);
		expect(run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT).trim()).toBe(
			"neod-key:link",
		);
		expect(lstatSync(authorized(home)).isSymbolicLink()).toBe(true);
		expect(readFileSync(list, "utf8")).toBe(`${OTHER}\n`);
		expect(readdirSync(join(home, ".ssh"))).toEqual(["authorized_keys"]);
		// a link that points nowhere: nothing is created at its end
		const dangling = linkedHome("dangling", null);
		expect(
			run(KEY_INSTALL_SCRIPT, dangling.home, PUBLIC_KEY, COMMENT).trim(),
		).toBe("neod-key:link");
		expect(existsSync(dangling.list)).toBe(false);
		expect(lstatSync(authorized(dangling.home)).isSymbolicLink()).toBe(true);
	});

	test("removal from a linked authorized_keys: said when neod's line is there, absent when not", () => {
		const { home, list } = linkedHome("linked-remove", `${OTHER}\n${OLD}\n`);
		expect(run(KEY_REMOVE_SCRIPT, home, COMMENT).trim()).toBe("neod-key:link");
		expect(lstatSync(authorized(home)).isSymbolicLink()).toBe(true);
		expect(readFileSync(list, "utf8")).toBe(`${OTHER}\n${OLD}\n`);
		writeFileSync(list, `${OTHER}\n`);
		expect(run(KEY_REMOVE_SCRIPT, home, COMMENT).trim()).toBe(
			"neod-key:absent",
		);
		expect(lstatSync(authorized(home)).isSymbolicLink()).toBe(true);
	});

	test("the test script prints its markers", () => {
		const out = execFileSync("sh", ["-c", SERVER_TEST_SCRIPT], {
			encoding: "utf8",
		});
		expect(out).toMatch(/^neod-test:system=\S+/m);
		expect(out).toMatch(/^neod-test:tmux=(yes|no)$/m);
		expect(out).toMatch(/^neod-test:done$/m);
	});
});

const ENDPOINT: ServerEndpoint = {
	address: "192.168.1.50",
	port: 22,
	user: "user",
	signIn: { kind: "key", privateKey: PRIVATE_KEY },
	hostKey: HOST_KEY,
};

/** What `ssh -s ... sftp` is to the test: a child whose stdout answers the version request (or not). */
function fakeSftpChild(answer: "version" | "closed" | "garbage" | "never") {
	const child = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		killed: false,
		kill() {
			child.killed = true;
			return true;
		},
	});
	child.stdin.on("data", (chunk: Buffer) => {
		if (answer === "version")
			child.stdout.write(Buffer.from([0, 0, 0, 5, 2, 0, 0, 0, 3]));
		if (answer === "garbage")
			child.stdout.write(Buffer.from([0, 0, 0, 5, 101, 0, 0, 0, 3]));
		if (answer === "closed") child.emit("close", 1);
		expect(chunk).toEqual(Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3]));
	});
	return child;
}

describe("testServer", () => {
	const exec = (stdout: string, code = 0, stderr = "") => {
		const calls: { file: string; args: string[] }[] = [];
		return {
			calls,
			exec: async (file: string, args: string[]) => {
				calls.push({ file, args });
				return { code, stdout, stderr };
			},
		};
	};
	const spawnWith = (answer: Parameters<typeof fakeSftpChild>[0]) => {
		const children: ReturnType<typeof fakeSftpChild>[] = [];
		return {
			children,
			spawnProcess: (_file: string, args: string[]) => {
				expect(args.slice(-4)).toEqual(["-s", "--", "neo-dest", "sftp"]);
				const child = fakeSftpChild(answer);
				children.push(child);
				// biome-ignore lint/suspicious/noExplicitAny: a stand-in for a ChildProcess
				return child as any;
			},
		};
	};

	test("the system, tmux and sftp", async () => {
		const { exec: run, calls } = exec(
			"Welcome to web-02\nneod-test:system=Linux 6.12.0\nneod-test:tmux=yes\nneod-test:done\n",
		);
		const sftp = spawnWith("version");
		const facts = await testServer(ENDPOINT, {
			exec: run,
			baseDir: base,
			spawnProcess: sftp.spawnProcess,
		});
		expect(facts).toEqual({ system: "Linux 6.12.0", tmux: true, sftp: true });
		expect(calls[0]?.args.slice(2, 5)).toEqual(["-T", "--", "neo-dest"]);
		// the key is a file in the private folder, never on a command line
		expect(calls[0]?.args.join("\n")).not.toContain("planted-secret");
		expect(sftp.children[0]?.killed).toBe(true);
		expect(readdirSync(base)).toEqual([]);
	});

	test("no tmux, and no sftp (the subsystem closes, answers wrongly, or never answers)", async () => {
		const output =
			"neod-test:system=Linux 6.1.0\nneod-test:tmux=no\nneod-test:done\n";
		for (const answer of ["closed", "garbage"] as const) {
			const facts = await testServer(ENDPOINT, {
				exec: exec(output).exec,
				baseDir: base,
				spawnProcess: spawnWith(answer).spawnProcess,
			});
			expect(facts).toEqual({
				system: "Linux 6.1.0",
				tmux: false,
				sftp: false,
			});
		}
	});

	test("a shell that did not run the test is a failure", async () => {
		await expect(
			testServer(ENDPOINT, {
				exec: exec("This account is restricted\n").exec,
				baseDir: base,
				spawnProcess: spawnWith("version").spawnProcess,
			}),
		).rejects.toBeInstanceOf(RemoteError);
	});

	test("ssh failing is told as the failure it is", async () => {
		const error = await testServer(ENDPOINT, {
			exec: exec("", 255, "user@192.168.1.50: Permission denied (publickey).")
				.exec,
			baseDir: base,
		}).catch((e: unknown) => e);
		expect(error).toBeInstanceOf(RemoteError);
		expect((error as RemoteError).kind).toBe("auth");
		expect(readdirSync(base)).toEqual([]);
	});
});

describe("removeServerKey", () => {
	test("removed, absent and a failure", async () => {
		const run = (stdout: string, code = 0) => ({
			baseDir: base,
			exec: async () => ({ code, stdout, stderr: "" }),
		});
		await expect(
			removeServerKey(ENDPOINT, COMMENT, run("neod-key:removed\n")),
		).resolves.toBe("removed");
		await expect(
			removeServerKey(ENDPOINT, COMMENT, run("neod-key:absent\n")),
		).resolves.toBe("absent");
		await expect(
			removeServerKey(ENDPOINT, COMMENT, run("neod-key:link\n")),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: `authorized_keys of user on 192.168.1.50 is a link to another file. neod did not change it. Remove the line that ends in ${COMMENT} from that file yourself.`,
		});
		await expect(
			removeServerKey(ENDPOINT, COMMENT, run("", 1)),
		).rejects.toBeInstanceOf(RemoteError);
		await expect(
			removeServerKey(
				ENDPOINT,
				"not-a-neod-comment",
				run("neod-key:removed\n"),
			),
		).rejects.toBeInstanceOf(NeoError);
		expect(readdirSync(base)).toEqual([]);
	});
});
