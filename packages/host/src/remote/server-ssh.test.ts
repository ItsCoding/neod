import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createLoginGates } from "./login-gate.js";
import {
	checkServerHop,
	classifyServerFailure,
	makeServerSshFiles,
	passServerLogin,
	type ServerEndpoint,
	type ServerHop,
	serverFailureText,
	serverSshArgs,
	serverSshConfig,
	withoutServerWords,
} from "./server-ssh.js";

const ED25519 =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
/** A well formed ed25519 host key (as `ssh-keyscan` prints it) made of one repeated byte. */
const ed25519Key = (byte: number): string => {
	const part = (data: Buffer) => {
		const head = Buffer.alloc(4);
		head.writeUInt32BE(data.length);
		return Buffer.concat([head, data]);
	};
	const blob = Buffer.concat([
		part(Buffer.from("ssh-ed25519")),
		part(Buffer.alloc(32, byte)),
	]);
	return `ssh-ed25519 ${blob.toString("base64")}`;
};
const ED25519_OTHER = ed25519Key(9);
const PRIVATE_KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-secret-key-material-1\n-----END OPENSSH PRIVATE KEY-----\n";
const JUMP_KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-secret-key-material-2\n-----END OPENSSH PRIVATE KEY-----\n";

/** A host key of type `ssh-rsa`: a blob that starts with its type, as `parseHostKey` checks. */
const rsaKey = (): string => {
	const type = Buffer.from("ssh-rsa");
	const head = Buffer.alloc(4);
	head.writeUInt32BE(type.length);
	const blob = Buffer.concat([head, type, Buffer.alloc(40, 7)]);
	return `ssh-rsa ${blob.toString("base64")}`;
};

const hop = (over: Partial<ServerHop> = {}): ServerHop => ({
	address: "192.168.1.50",
	port: 22,
	user: "user",
	signIn: { kind: "key", privateKey: PRIVATE_KEY },
	hostKey: ED25519,
	...over,
});

const jumped = (): ServerEndpoint => ({
	...hop(),
	jump: hop({
		address: "bastion.example.com",
		port: 2222,
		user: "jumper",
		signIn: { kind: "key", privateKey: JUMP_KEY },
		hostKey: ED25519_OTHER,
	}),
});

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-server-ssh-test-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const DIR = "/run/neo/neo-srv-test";

describe("serverSshConfig", () => {
	test("a direct server (golden)", async () => {
		await expect(serverSshConfig(hop(), DIR)).toMatchFileSnapshot(
			"__golden__/direct.ssh_config",
		);
	});

	test("a server behind a jump host (golden): the jump block first, strict like the other", async () => {
		const config = serverSshConfig(jumped(), DIR);
		await expect(config).toMatchFileSnapshot("__golden__/jumped.ssh_config");
		expect(config.indexOf("Host neo-jump")).toBeLessThan(
			config.indexOf("Host neo-dest"),
		);
		expect(config).toContain(
			`  ProxyCommand ssh -E ${DIR}/jump.log -F ${DIR}/config -W '[%h]:%p' neo-jump\n`,
		);
		// the jump host is not given a jump of its own
		const jumpBlock = config.slice(0, config.indexOf("Host neo-dest"));
		expect(jumpBlock).toContain("  ProxyJump none\n");
		expect(jumpBlock).toContain("  StrictHostKeyChecking yes\n");
		expect(jumpBlock).toContain("  Port 2222\n");
		expect(jumpBlock).toContain(`  IdentityFile ${DIR}/jump.key\n`);
		expect(jumpBlock).toContain(
			`  UserKnownHostsFile ${DIR}/jump.known_hosts\n`,
		);
		// the outer ssh starts its clock first: it has to outlast the jump's, or a silent jump host is told as the server
		expect(jumpBlock).toContain("  ConnectTimeout 10\n");
		expect(config.slice(jumpBlock.length)).toContain("  ConnectTimeout 13\n");
		expect(serverSshConfig(hop(), DIR)).toContain("  ConnectTimeout 10\n");
	});

	const withPassword = {
		signIn: {
			kind: "password" as const,
			password: () => "pw-PLANTED-7f3a9c",
			gate: "srv-1/1",
		},
	};
	/** The blocks of a config by alias. */
	const blocksOf = (config: string) =>
		Object.fromEntries(
			config
				.split(/^(?=Host )/m)
				.map((block) => [block.split("\n")[0]?.slice(5), block]),
		);
	const PASSWORD_LINES = [
		"BatchMode no",
		"PubkeyAuthentication no",
		"IdentityFile none",
		"PasswordAuthentication yes",
		"KbdInteractiveAuthentication yes",
		"PreferredAuthentications password,keyboard-interactive",
		"NumberOfPasswordPrompts 1",
	];

	test.each([
		["password-direct", false, false],
		["password-jump-key-dest", true, false],
		["key-jump-password-dest", false, true],
		["password-both", true, true],
	] as const)("%s (golden)", async (name, jumpPassword, destPassword) => {
		const both = name !== "password-direct";
		const ep: ServerEndpoint = both ? jumped() : hop();
		if (destPassword || name === "password-direct")
			Object.assign(ep, withPassword);
		if (jumpPassword && ep.jump) Object.assign(ep.jump, withPassword);
		const config = serverSshConfig(ep, DIR);
		await expect(config).toMatchFileSnapshot(`__golden__/${name}.ssh_config`);
		const blocks = blocksOf(config);
		for (const [alias, hopOf] of [
			["neo-dest", ep],
			["neo-jump", ep.jump],
		] as const) {
			if (!hopOf) continue;
			const block = blocks[alias] ?? "";
			const password = hopOf.signIn.kind === "password";
			for (const line of PASSWORD_LINES)
				expect([alias, line, block.includes(`  ${line}\n`)]).toEqual([
					alias,
					line,
					password,
				]);
			// only a password hop may run a command after its login, and only the one that leaves its mark
			const mark = `LocalCommand : 2>/dev/null >${DIR}/${alias === "neo-dest" ? "dest" : "jump"}.in`;
			expect(
				block.match(/^ {2}(PermitLocalCommand|LocalCommand) .*$/gm),
			).toEqual(
				password
					? ["  PermitLocalCommand yes", `  ${mark}`]
					: ["  PermitLocalCommand no"],
			);
			// the strict host key options are in every block
			for (const line of [
				"StrictHostKeyChecking yes",
				"GlobalKnownHostsFile /dev/null",
				"UpdateHostKeys no",
				"VerifyHostKeyDNS no",
				"HostKeyAlgorithms ssh-ed25519",
				"ClearAllForwardings yes",
			])
				expect(block).toContain(`  ${line}\n`);
		}
		expect(config).not.toContain("PLANTED");
	});

	test("the mark's line makes an empty file and says nothing, also when it cannot", () => {
		const config = serverSshConfig({ ...hop(), ...withPassword }, base);
		const line = /^ {2}LocalCommand (.*)$/m.exec(config)?.[1] ?? "";
		const run = () => spawnSync("/bin/sh", ["-c", line], { encoding: "utf8" });
		expect(run()).toMatchObject({ status: 0, stdout: "", stderr: "" });
		expect(readFileSync(join(base, "dest.in"), "utf8")).toBe("");
		rmSync(base, { recursive: true });
		const failed = run();
		expect(failed.status).not.toBe(0);
		expect([failed.stdout, failed.stderr]).toEqual(["", ""]);
		expect(existsSync(base)).toBe(false);
	});

	test("each folder starts with no mark, and keeps what it saw when it is gone", async () => {
		// a unix socket path is short: not in the (long) temp folder of a Mac
		const short = mkdtempSync("/tmp/neo-mark-");
		try {
			const ep = { ...hop(), ...withPassword };
			const first = await makeServerSshFiles(ep, short);
			expect(first.loggedIn("dest")).toBe(false);
			writeFileSync(join(dirname(first.configFile), "dest.in"), "");
			const second = await makeServerSshFiles(ep, short);
			expect(second.loggedIn("dest")).toBe(false);
			await first.dispose();
			await second.dispose();
			expect(first.loggedIn("dest")).toBe(true);
			expect(first.loggedIn("jump")).toBe(false);
			expect(second.loggedIn("dest")).toBe(false);
			expect(readdirSync(short)).toEqual([]);
		} finally {
			rmSync(short, { recursive: true, force: true });
		}
	});

	test("a password hop with no getter or no gate is refused", () => {
		for (const signIn of [
			{ kind: "password", gate: "srv-1/1" },
			{ kind: "password", password: "pw-PLANTED-7f3a9c", gate: "srv-1/1" },
			{ kind: "password", password: () => "x", gate: "" },
			{ kind: "other" },
			undefined,
		])
			expect(() =>
				checkServerHop(hop({ signIn: signIn as ServerHop["signIn"] })),
			).toThrow(NeoError);
	});

	test("an rsa host key asks for the sha-2 signatures, never sha-1", () => {
		const config = serverSshConfig(hop({ hostKey: rsaKey() }), DIR);
		expect(config).toContain("  HostKeyAlgorithms rsa-sha2-512,rsa-sha2-256\n");
		expect(config).not.toMatch(/HostKeyAlgorithms ssh-rsa/);
	});

	test("nothing that opens a way back is on, and no key is in the text", () => {
		const config = serverSshConfig(jumped(), DIR);
		for (const line of [
			"ForwardAgent no",
			"ForwardX11 no",
			"ClearAllForwardings yes",
			"PermitLocalCommand no",
			"EscapeChar none",
			"PasswordAuthentication no",
			"KbdInteractiveAuthentication no",
			"BatchMode yes",
			"IdentityAgent none",
			"ControlPath none",
			"KnownHostsCommand none",
		])
			expect(config).toContain(`  ${line}\n`);
		expect(config).not.toMatch(
			/^\s*(LocalCommand|RemoteCommand|SendEnv|SetEnv)\b/m,
		);
		// the one command ssh is given to run: its own ssh to the jump host, of this folder's path and fixed words
		expect(config.match(/^\s*ProxyCommand\b.*$/gm)).toEqual([
			`  ProxyCommand ssh -E ${DIR}/jump.log -F ${DIR}/config -W '[%h]:%p' neo-jump`,
		]);
		expect(config).not.toContain("planted-secret");
		expect(config).not.toContain("PRIVATE KEY");
	});

	test("a folder with a character ssh would expand is refused", () => {
		for (const dir of [
			"/run/neo/a b",
			"/run/neo/%h",
			"/run/neo/$HOME",
			"/run/neo/'x",
			"relative",
			"/run/neo/a\nIdentityFile /etc/shadow",
		])
			expect(() => serverSshConfig(hop(), dir)).toThrow(NeoError);
	});
});

describe("checkServerHop: every field", () => {
	const bad = (over: Partial<ServerHop>) =>
		expect(() => checkServerHop(hop(over))).toThrow(
			"The server has settings ssh cannot use",
		);

	test("addresses", () => {
		for (const address of [
			"",
			"-oProxyCommand=x",
			"-host",
			"host name",
			"host\nname",
			"host'name",
			'host"name',
			"host%h",
			"host$x",
			"host;x",
			"host\0x",
			"fe80::1%eth0",
			"a".repeat(254),
			".host",
			"host-",
			"user@host",
			"host:22",
		])
			bad({ address });
		for (const address of [
			"web-02",
			"web-02.example.com",
			"192.168.1.50",
			"2001:db8::1",
			"::1",
			"10.0.0.7",
		])
			expect(checkServerHop(hop({ address })).address).toBe(address);
	});

	test("users", () => {
		for (const user of [
			"",
			"-oProxyCommand=x",
			"us er",
			"user\n",
			"user'",
			"user%h",
			"user;",
			"a".repeat(65),
			"@user",
		])
			bad({ user });
		for (const user of ["user", "deploy-2", "first.last", "_svc", "a@b"])
			expect(checkServerHop(hop({ user })).user).toBe(user);
	});

	test("ports", () => {
		for (const port of [
			0,
			-1,
			65536,
			22.5,
			Number.NaN,
			"22" as unknown as number,
		])
			bad({ port });
		for (const port of [1, 22, 2222, 65535])
			expect(checkServerHop(hop({ port })).port).toBe(port);
	});

	test("host keys", () => {
		for (const hostKey of [
			"",
			"ssh-ed25519",
			"ssh-ed25519 AAAA",
			"ssh-rsa AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl",
			`${ED25519}\nssh-ed25519 AAAA`,
		])
			bad({ hostKey });
	});

	test("private keys", () => {
		for (const privateKey of ["", "   \n", "key\0key", "k".repeat(40_000)])
			bad({ signIn: { kind: "key", privateKey } });
	});
});

describe("serverSshArgs", () => {
	const files = { configFile: `${DIR}/config` };

	test("the three kinds of call", () => {
		expect(serverSshArgs(files, { tty: true })).toEqual([
			"-F",
			`${DIR}/config`,
			"-tt",
			"--",
			"neo-dest",
		]);
		expect(serverSshArgs(files, { tty: true, remote: "'tmux' 'ls'" })).toEqual([
			"-F",
			`${DIR}/config`,
			"-tt",
			"--",
			"neo-dest",
			"'tmux' 'ls'",
		]);
		expect(serverSshArgs(files, { tty: false, remote: "'true'" })).toEqual([
			"-F",
			`${DIR}/config`,
			"-T",
			"--",
			"neo-dest",
			"'true'",
		]);
		expect(serverSshArgs(files, { subsystem: "sftp" })).toEqual([
			"-F",
			`${DIR}/config`,
			"-s",
			"--",
			"neo-dest",
			"sftp",
		]);
	});

	test("no key, no -o and no path but the config's on the command line", async () => {
		const made = await makeServerSshFiles(jumped(), base);
		try {
			for (const call of [
				{ tty: true as const },
				{ tty: false as const, remote: "'uname' '-sr'" },
				{ subsystem: "sftp" as const },
			]) {
				const args = serverSshArgs(made, call);
				const text = args.join("\n");
				expect(args).not.toContain("-o");
				expect(args).not.toContain("-i");
				expect(text).not.toContain("planted-secret");
				expect(text).not.toContain("PRIVATE KEY");
				expect(text).not.toContain("192.168.1.50");
				const paths = args.filter((a) => a.startsWith("/"));
				expect(paths).toEqual([made.configFile]);
			}
		} finally {
			await made.dispose();
		}
	});
});

describe("makeServerSshFiles", () => {
	test("a private folder with the key, the pin and the config, all 0600 at creation", async () => {
		const made = await makeServerSshFiles(
			{ ...hop({ port: 2200 }), jump: jumped().jump },
			base,
		);
		try {
			const dir = join(made.configFile, "..");
			expect(dir.startsWith(join(base, "neo-srv-"))).toBe(true);
			expect(statSync(dir).mode & 0o777).toBe(0o700);
			for (const name of [
				"config",
				"key",
				"known_hosts",
				"jump.key",
				"jump.known_hosts",
			])
				expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600);
			expect(readFileSync(join(dir, "key"), "utf8")).toBe(PRIVATE_KEY);
			expect(readFileSync(join(dir, "jump.key"), "utf8")).toBe(JUMP_KEY);
			// exactly the pin, on the host pattern ssh looks up (`[host]:port` off port 22)
			expect(readFileSync(join(dir, "known_hosts"), "utf8")).toBe(
				`[192.168.1.50]:2200 ${ED25519}\n`,
			);
			expect(readFileSync(join(dir, "jump.known_hosts"), "utf8")).toBe(
				`[bastion.example.com]:2222 ${ED25519_OTHER}\n`,
			);
			// the config names these files and no others
			const config = readFileSync(made.configFile, "utf8");
			expect(config).toContain(`IdentityFile ${dir}/key\n`);
			expect(config).toContain(`UserKnownHostsFile ${dir}/known_hosts\n`);
		} finally {
			await made.dispose();
		}
	});

	test("of the jump host's file only the first 16 KiB are read, also after the folder is gone", async () => {
		const made = await makeServerSshFiles(
			{ ...hop(), jump: jumped().jump },
			base,
		);
		const file = join(made.configFile, "..", "jump.log");
		writeFileSync(file, "x".repeat(1024 * 1024));
		expect(made.jumpSaid()).toHaveLength(16 * 1024);
		await made.dispose();
		expect(existsSync(file)).toBe(false);
		expect(made.jumpSaid()).toHaveLength(16 * 1024);
	});

	test("a key without a newline gets one (ssh refuses it otherwise)", async () => {
		const made = await makeServerSshFiles(
			hop({ signIn: { kind: "key", privateKey: PRIVATE_KEY.trimEnd() } }),
			base,
		);
		try {
			expect(
				readFileSync(join(made.configFile, "..", "key"), "utf8").endsWith("\n"),
			).toBe(true);
		} finally {
			await made.dispose();
		}
	});

	test("dispose removes the folder, and twice is safe", async () => {
		const made = await makeServerSshFiles(hop(), base);
		const dir = join(made.configFile, "..");
		expect(existsSync(dir)).toBe(true);
		await made.dispose();
		expect(existsSync(dir)).toBe(false);
		await expect(made.dispose()).resolves.toBeUndefined();
	});

	test("a refused value makes no folder at all", async () => {
		await expect(
			makeServerSshFiles(hop({ address: "-oProxyCommand=x" }), base),
		).rejects.toThrow(NeoError);
		await expect(
			makeServerSshFiles({ ...hop(), jump: hop({ user: "a b" }) }, base),
		).rejects.toThrow(NeoError);
		expect(readdirSync(base)).toEqual([]);
	});
});

describe("failures", () => {
	const dest = { address: "192.168.1.50", port: 22, user: "user" };
	const jump = { address: "bastion.example.com", port: 22, user: "jumper" };
	const words = {
		name: "web-02",
		address: "192.168.1.50",
		port: 22,
		user: "user",
		jumpName: "bastion",
	};

	test("the texts of design section 6", () => {
		const text = (stderr: string, withJump = false, jumpSaid = "") =>
			serverFailureText(
				classifyServerFailure(
					stderr,
					{ dest, ...(withJump ? { jump } : {}) },
					undefined,
					jumpSaid,
				),
				words,
			).message;
		expect(text("Permission denied (publickey).")).toBe(
			"web-02 refused neod's key for user. Add the key on the server (Servers › web-02 › Sign-in) or set it up with the password.",
		);
		expect(text("user@192.168.1.50: Permission denied (password).")).toBe(
			"web-02 does not accept keys for user, only a password. Sign in with a saved password, or enable public key login on the server (PubkeyAuthentication yes) and set up neod's key.",
		);
		// keyboard-interactive is how an ordinary PAM server takes a password: a key login cannot know more than that
		expect(text("Permission denied (keyboard-interactive).")).toBe(
			"web-02 does not accept keys for user, only a password. Sign in with a saved password, or enable public key login on the server (PubkeyAuthentication yes) and set up neod's key.",
		);
		expect(
			text("ssh: connect to host 192.168.1.50 port 22: Connection timed out"),
		).toBe(
			"web-02 (192.168.1.50:22) cannot be reached: connection timed out. Check that it is on and that no firewall drops the connection.",
		);
		// real ssh ends every line it logs with `\r\n` (OpenSSH log.c)
		expect(
			text(
				"",
				true,
				"ssh: connect to host bastion.example.com port 22: Connection refused\r\n",
			),
		).toBe(
			"The jump host bastion cannot be reached: connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
		);
		// All ssh says at `LogLevel ERROR` when the jump cannot open the connection, whatever the cause (OpenSSH 10.0 ssh.c
		// `ssh_stdio_confirm`, fatal). The reason (channels.c `open failed`) and the outer ssh's closing line are INFO.
		expect(text("", true, "stdio forwarding failed\r\n")).toBe(
			"bastion was reached, but web-02 cannot be reached from it: bastion could not open the connection.",
		);
		expect(text("REMOTE HOST IDENTIFICATION HAS CHANGED!")).toMatch(
			/^web-02 answered with a different host key than the one you trusted\. neod did not connect\./,
		);
	});

	// The login check picks ssh's denial out of all it printed: found, the password is refused ("not-offered": the askpass
	// channel was never asked); not found, the check only failed.
	const REFUSED = { refusal: { reason: "not-offered" } };
	const OTHER = { kind: "failed" };
	const denial = "user@192.168.1.50: Permission denied (publickey,password).";
	const banner = '*** "web-02": authorised use only (see [policy]) ***';
	test.each([
		["alone", `${denial}\r\n`, REFUSED],
		["after a banner", `${banner}\r\n${denial}\r\n`, REFUSED],
		[
			"after words that are not ASCII",
			`Zugriff nur für Befugte – ñ\r\n  ${denial}\r\n`,
			REFUSED,
		],
		// long enough that a pattern which tries every `@` against the rest of the line does not end within the test's limit
		[
			"after a long line made to hold up a pattern",
			`${"a@".repeat(100_000)}\r\n${denial}\r\n`,
			REFUSED,
		],
		["quoted by another line", `${banner}\r\nlog: ${denial}\r\n`, OTHER],
		[
			"without a user",
			`${banner}\r\n@192.168.1.50: Permission denied (password).\r\n`,
			OTHER,
		],
		[
			"without a host",
			`${banner}\r\nuser@: Permission denied (password).\r\n`,
			OTHER,
		],
		[
			"without a reason",
			`${banner}\r\nuser@192.168.1.50: Permission denied.\r\n`,
			OTHER,
		],
	])("ssh's denial %s at the login check", async (_name, stderr, told) => {
		await expect(
			passServerLogin(
				{
					...hop(),
					signIn: {
						kind: "password",
						password: () => "pw-PLANTED-7f3a9c",
						gate: "srv-1/1",
					},
				},
				{
					baseDir: base,
					gates: createLoginGates(),
					exec: async () => ({ code: 255, stdout: "", stderr }),
				},
			),
		).rejects.toMatchObject({ hop: "dest", ...told });
	});

	// The jump's own ssh is the only one that says anything: OpenSSH 10.0 sshconnect2.c `userauth()`,
	// fatal("%s@%s: Permission denied (%s)."), with the host in lower case (sshconnect.c `ssh_login`) and `\r\n` (log.c).
	test("a refusal by the jump host names the jump host and its account", () => {
		const error = classifyServerFailure(
			"Connection closed by UNKNOWN port 65535\r\n",
			{ dest, jump: { ...jump, address: "Bastion.Example.com" } },
			undefined,
			"jumper@bastion.example.com: Permission denied (publickey).\r\n",
		);
		expect(error.hop).toBe("jump");
		expect(
			serverFailureText(error, { ...words, jumpUser: "jumper" }).message,
		).toBe(
			"bastion refused neod's key for jumper. Add the key on the server (Servers › bastion › Sign-in) or set it up with the password.",
		);
	});

	test("the jump host's key changed names the jump host", () => {
		const error = classifyServerFailure(
			"Connection closed by UNKNOWN port 65535\r\n",
			{ dest, jump },
			undefined,
			"Offending ED25519 key in /run/neo/neo-srv-x/jump.known_hosts:1\r\nHost key verification failed.\r\n",
		);
		expect(error.kind).toBe("host-key-changed");
		expect(error.hop).toBe("jump");
		expect(serverFailureText(error, words).message).toContain(
			"bastion answered with a different host key",
		);
		expect(
			classifyServerFailure("Host key verification failed.", { dest, jump })
				.hop,
		).toBe("dest");
	});

	// a jump host that dies half way, or cannot agree on an algorithm, says words neod has no sentence for
	// what ssh prints, and all neod says of it: its own words for the kind, with advice that fits
	test.each([
		[
			"ssh: Could not resolve hostname web-02: Name or service not known",
			"cannot be reached: name not found. Check the address.",
		],
		[
			"ssh: connect to host 192.168.1.50 port 22: No route to host",
			"cannot be reached: no route to it. Check that it is on and can be reached from this server.",
		],
		[
			"kex_exchange_identification: Connection closed by remote host\r\nConnection closed by 192.168.1.50 port 22",
			"cannot be reached: it closed the connection at once. It may block this server after failed sign-ins (a ban list such as fail2ban), or take no more connections just now: wait before trying again.",
		],
		[
			"Unable to negotiate with 192.168.1.50 port 22: no matching key exchange method found. Their offer: diffie-hellman-group1-sha1",
			"cannot be reached: no common key exchange or cipher. Its ssh server and this one have no algorithm in common: update its ssh server.",
		],
	])("ssh's %j is said in neod's words", (stderr, said) => {
		expect(
			serverFailureText(classifyServerFailure(stderr, { dest }), words).message,
		).toBe(`web-02 (192.168.1.50:22) ${said}`);
	});

	test("words neod does not know are not repeated; the sentence names the hop that said them", () => {
		const error = classifyServerFailure(
			"Connection closed by UNKNOWN port 65535\r\n",
			{ dest, jump },
			undefined,
			"client_loop: send disconnect: Broken pipe\r\n",
		);
		expect(error.hop).toBe("jump");
		expect(serverFailureText(error, words).message).toBe(
			"ssh to bastion failed for a reason neod has no words for",
		);
	});

	const RESET_AT_ONCE = "it closed the connection at once";
	const RESET_IN_USE = "the connection was reset while in use";
	test.each([
		[
			"Read from remote host 192.168.1.50: Connection reset by peer",
			RESET_IN_USE,
		],
		["client_loop: send disconnect: Connection reset by peer", RESET_IN_USE],
		["Connection reset by 192.168.1.50 port 22", RESET_AT_ONCE],
		[
			"kex_exchange_identification: read: Connection reset by peer",
			RESET_AT_ONCE,
		],
	])(
		"%j is told as %j, also where a password takes ssh's words",
		(stderr, said) => {
			const failure = classifyServerFailure(stderr, { dest });
			for (const error of [failure, withoutServerWords(failure)])
				expect(serverFailureText(error, words).message).toContain(
					`: ${said}. `,
				);
		},
	);

	test("words neod has none for are logged, unless the connection has a password", () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		const failure = classifyServerFailure(
			"ssh: something odd happened\r\nand more\r\n",
			{ dest },
		);
		const { message } = serverFailureText(failure, words);
		expect(message).toBe(
			"ssh to web-02 failed for a reason neod has no words for",
		);
		expect(warned.mock.calls).toEqual([
			["ssh to web-02 failed (failed): something odd happened"],
		]);
		warned.mockClear();
		serverFailureText(withoutServerWords(failure), words);
		expect(warned).not.toHaveBeenCalled();
		warned.mockRestore();
	});

	test("what the server printed is cut to printable text", () => {
		const error = classifyServerFailure(
			`ssh: something \u001b[31mred\u001b[0m ${"x".repeat(500)}`,
			{ dest },
		);
		expect(error.message).not.toContain("\u001b");
		expect(error.message.length).toBeLessThanOrEqual(200);
		// nothing a jump host or a server prints beside ssh's own line becomes the reason
		const behind = classifyServerFailure(
			"Connection closed by UNKNOWN port 65535\r\n",
			{ dest, jump },
			undefined,
			`\u001b]52;c;aGk=\u0007${"y".repeat(500)}\r\nstdio forwarding failed\r\n`,
		);
		expect(behind.hop).toBe("from-jump");
		expect(behind.message).toBe("the jump host could not open the connection");
	});
});
