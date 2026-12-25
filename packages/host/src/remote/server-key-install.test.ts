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
import {
	DEST_PASSWORD,
	type FakeServer,
	fakeSsh,
	JUMP_PASSWORD,
	leaks,
	OTHER_HOST_KEY,
} from "./__fixtures__/askpass-harness.test.support.js";
import { createLoginGates } from "./login-gate.js";
import {
	type InstallServerKeyOptions,
	installServerKey,
	KEY_FORWARDING_SCRIPT,
	KEY_INSTALL_SCRIPT,
	KEY_REMOVE_SCRIPT,
	removeServerKey,
	SERVER_FORWARD_KEY_OPTIONS,
	SERVER_KEY_OPTIONS,
	SERVER_TEST_SCRIPT,
	setServerKeyForwarding,
	testServer,
} from "./server-key-install.js";
import {
	probeServerHostKey,
	type ServerAuthReport,
	type ServerEndpoint,
	type ServerHop,
	TypedPasswordError,
} from "./server-ssh.js";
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
let short: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-key-install-test-"));
	short = mkdtempSync("/tmp/neo-ki-");
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
	rmSync(short, { recursive: true, force: true });
});

const TARGET = {
	address: "192.168.1.50",
	port: 22,
	user: "user",
	hostKey: HOST_KEY,
};

const AT_DEST = "192.168.1.50:22";
const AT_JUMP = "bastion.example.com:22";
const JUMP: ServerHop = {
	address: "bastion.example.com",
	port: 22,
	user: "jumper",
	signIn: { kind: "key", privateKey: PRIVATE_KEY },
	hostKey: HOST_KEY,
};

/** `installServerKey` against the stand-in ssh: the real askpass program, its main and the real channel. */
function install(
	server: FakeServer = {},
	over: Partial<InstallServerKeyOptions> = {},
	jump: FakeServer = {},
) {
	// a unix socket path is short, so these folders are in /tmp and not in the (long) temp folder of a Mac
	const fakeDir = mkdtempSync(join(short, "fake-"));
	const runs = mkdtempSync(join(short, "run-"));
	const password = over.password ?? PASSWORD;
	const accepted = typeof password === "string" ? password : PASSWORD;
	const fake = fakeSsh(fakeDir, {
		[AT_DEST]: { password: accepted, ...server },
		[AT_JUMP]: jump,
	});
	const run = installServerKey({
		target: TARGET,
		name: "web-02",
		password,
		publicKeyLine: `${PUBLIC_KEY} ${COMMENT}`,
		comment: COMMENT,
		exec: fake.exec,
		parentOf: fake.parentOf,
		baseDir: runs,
		timeoutMs: 10_000,
		gates: createLoginGates(),
		...over,
	});
	return { run, fake, runs };
}

describe("installServerKey", () => {
	test("hands the password to ssh once, and the password is nowhere else", async () => {
		const { run, fake, runs } = install();
		await run;
		expect(fake.sends().map((e) => [e.hop, e.answers])).toEqual([
			["dest", [PASSWORD]],
		]);
		const [call] = fake.calls;
		expect(fake.calls).toHaveLength(1);
		expect(call?.file).toBe("ssh");
		expect(Object.keys(call?.env ?? {}).sort()).toEqual([
			"NEO_ASKPASS_MAIN",
			"NEO_ASKPASS_NODE",
			"NEO_ASKPASS_SOCKET",
			"PATH",
			"SSH_ASKPASS",
			"SSH_ASKPASS_REQUIRE",
			"TERM",
		]);
		// not in argv, not in the environment, not in any file of the folder while ssh ran
		expect(
			leaks(
				{
					argv: call?.args,
					env: call?.env,
					start: fake.of("start"),
					ask: fake.asks(),
				},
				[PASSWORD],
			),
		).toEqual([]);
		// the folder is gone when the call is over
		expect(readdirSync(runs)).toEqual([]);
	});

	test("the config asks for the one password, strictly against the pinned host key", async () => {
		const { run, fake } = install();
		await run;
		const args = fake.calls[0]?.args ?? [];
		expect(args.slice(0, 1)).toEqual(["-F"]);
		expect(args.slice(2, 5)).toEqual(["-T", "--", "neo-dest"]);
		const [start] = fake.of("start");
		const config = start?.files?.config?.content ?? "";
		for (const line of [
			"PreferredAuthentications password,keyboard-interactive",
			"PubkeyAuthentication no",
			"IdentityFile none",
			"PasswordAuthentication yes",
			"NumberOfPasswordPrompts 1",
			"BatchMode no",
			"StrictHostKeyChecking yes",
			"ClearAllForwardings yes",
			"HostKeyAlgorithms ssh-ed25519",
		])
			expect(config).toContain(`  ${line}\n`);
		expect(start?.files?.known_hosts?.content).toBe(
			`192.168.1.50 ${HOST_KEY}\n`,
		);
		// the remote command is the script with the key and the comment as parameters
		const remote = args.at(-1) ?? "";
		expect(remote).toContain(`'neo-key' '${PUBLIC_KEY}' '${COMMENT}'`);
		expect(remote.startsWith("'sh' '-c' '")).toBe(true);
	});

	test("a second question means the password was wrong: it is not sent twice", async () => {
		const { run, fake } = install({
			password: "another",
			methods: ["publickey", "password", "keyboard-interactive"],
		});
		await expect(run).rejects.toMatchObject({
			code: "INVALID",
			message: "Wrong user or password.",
		});
		expect(fake.sends().map((e) => e.answers)).toEqual([[PASSWORD]]);
	});

	test("a wrong password on a server that only has the one method", async () => {
		const { run, fake } = install({ password: "another" });
		await expect(run).rejects.toMatchObject({
			code: "INVALID",
			message: "Wrong user or password.",
		});
		expect(fake.sends()).toHaveLength(1);
	});

	test.each([
		"Connection closed by 192.168.1.50 port 22",
		"kex_protocol_error: type 1 seq 3",
	])(
		"a server that ends the connection after the password is said as that: %s",
		async (hangup) => {
			const { run, fake } = install({ password: "another", hangup });
			const error = await run.then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(error).toBeInstanceOf(TypedPasswordError);
			expect((error as Error).message).toBe(
				"The connection to web-02 ended after the password was sent, and neod saw no sign that the login worked. The password may be wrong, or the connection broke.",
			);
			expect(fake.sends()).toHaveLength(1);
		},
	);

	test("one that ends it before asking says nothing about the password", async () => {
		const { run, fake } = install({
			drop: "Connection reset by 192.168.1.50 port 22",
		});
		await expect(run).rejects.not.toBeInstanceOf(TypedPasswordError);
		expect(fake.asks()).toEqual([]);
	});

	test("a server that never asks for a password does not take password logins", async () => {
		const { run, fake } = install({ methods: ["publickey"] });
		await expect(run).rejects.toMatchObject({
			code: "INVALID",
			message: "web-02 does not accept passwords for user. Sign in with a key.",
		});
		expect(fake.asks()).toEqual([]);
	});

	test("a question that is not the password's is not answered", async () => {
		const { run, fake } = install({
			methods: ["keyboard-interactive"],
			kbdint: [["Verification code: "]],
		});
		await expect(run).rejects.toThrow(
			/^web-02 asks for a one-time code at every login/,
		);
		expect(fake.sends()).toEqual([]);
	});

	test("an expired password is said, not a key that could not be installed", async () => {
		const { run } = install({ expired: "no-shell" });
		await expect(run).rejects.toThrow(
			/^web-02 asks to change the password of user\. Change it on the server first/,
		);
	});

	test("a linked authorized_keys is said in a sentence", async () => {
		const { run } = install({ stdout: "neod-key:link\n" });
		await expect(run).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"authorized_keys of user on web-02 is a link to another file. neod did not change it. Add neod's key to that file yourself (Servers › web-02 › Sign-in).",
		});
	});

	// as OpenSSH 10.0 writes it (sshconnect2.c `userauth()`): the jump's ssh refuses before the server is ever reached
	test("a jump host that refuses neod's key is named, and no password is sent", async () => {
		const { run, fake } = install(
			{},
			{ target: { ...TARGET, jump: JUMP }, jumpName: "bastion" },
			{ methods: ["publickey"], key: "refused" },
		);
		await expect(run).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message:
				"bastion refused neod's key for jumper. Add the key on the server (Servers › bastion › Sign-in) or set it up with the password.",
		});
		expect(fake.asks()).toEqual([]);
	});

	test("a password of up to 1023 bytes without a line break is taken, a longer one is told so", async () => {
		// ssh reads 1023 bytes of an answer and cuts the rest: a longer password would read as a wrong one
		const longest = `${"\u00fc".repeat(511)}a`;
		const taken = install({}, { password: longest });
		await taken.run;
		expect(taken.fake.sends().map((e) => e.answers)).toEqual([[longest]]);
		for (const password of [
			"\u00fc".repeat(512),
			"x".repeat(1024),
			"a\nb",
			"a\rb",
		]) {
			const { run, fake } = install({}, { password });
			await expect(run).rejects.toMatchObject({
				code: "INVALID",
				message: "A password can have up to 1023 bytes and no line break.",
			});
			expect(fake.calls).toHaveLength(0);
		}
	});

	test("a password that is part of neod's own marker does not hide the answer", async () => {
		await expect(
			install({}, { password: "neod" }).run,
		).resolves.toBeUndefined();
		await expect(
			install({ stdout: "neod-key:link\n" }, { password: "key" }).run,
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	test("a changed host key is refused before any password is asked for", async () => {
		const { run, fake } = install({ hostKey: OTHER_HOST_KEY });
		await expect(run).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(run).rejects.toThrow(
			/^web-02 answered with a different host key/,
		);
		expect(fake.asks()).toEqual([]);
		expect(fake.sends()).toEqual([]);
	});

	test("a server that cannot be reached, and one that does not answer in time", async () => {
		await expect(
			install({ unreachable: "Connection refused" }).run,
		).rejects.toThrow(
			"web-02 (192.168.1.50:22) cannot be reached: connection refused.",
		);
		await expect(
			install({ hang: true }, { timeoutMs: 300 }).run,
		).rejects.toThrow("web-02 did not answer in time");
	});

	test("a password the server sends back is in no thrown message", async () => {
		const { run } = install(
			{
				after: {
					// capitals in the password: the sentence writes the reason in lower case
					// from an ssh that was in its session, so that the server's words are what is shown
					stderr: `${DEST_PASSWORD}\r\nssh: connect to host 192.168.1.50 port 22: Connection refused\r\nclient_loop: send disconnect: Broken pipe`,
					code: 255,
				},
			},
			{ password: DEST_PASSWORD },
		);
		const error = await run.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(NeoError);
		expect((error as Error).message).toContain("cannot be reached");
		const said = `${(error as Error).message} ${JSON.stringify(error)}`;
		expect(said.toLowerCase()).not.toContain(DEST_PASSWORD.toLowerCase());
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
			const { run, fake, runs } = install({}, over);
			await expect(run).rejects.toBeInstanceOf(NeoError);
			expect(fake.calls).toHaveLength(0);
			expect(readdirSync(runs)).toEqual([]);
		}
	});

	test("the line options are exactly restrict,pty", () => {
		expect(SERVER_KEY_OPTIONS).toBe("restrict,pty");
		expect(KEY_INSTALL_SCRIPT).toContain('"restrict,pty $key $comment"');
		expect(KEY_INSTALL_SCRIPT).not.toMatch(/from=|command=|permitopen/);
	});

	test("through a jump host: the jump logs in with its key, strictly", async () => {
		const { run, fake } = install({}, { target: { ...TARGET, jump: JUMP } });
		await run;
		const config = fake.of("start")[0]?.files?.config?.content ?? "";
		expect(config).toContain("  ProxyCommand ssh -E ");
		const jumpBlock = config.slice(0, config.indexOf("Host neo-dest"));
		expect(jumpBlock).toContain("  BatchMode yes\n");
		expect(jumpBlock).toContain("  PreferredAuthentications publickey\n");
		expect(config).not.toContain("planted-secret");
		expect(fake.calls[0]?.args.join("\n")).not.toContain("planted-secret");
		expect(fake.sends().map((e) => e.hop)).toEqual(["dest"]);
	});

	test("through a jump host with a saved password: each password goes to its own server", async () => {
		const jump: ServerHop = {
			...JUMP,
			signIn: {
				kind: "password",
				password: () => JUMP_PASSWORD,
				gate: "srv-0b0b0b0b/1",
			},
		};
		const { run, fake } = install(
			{},
			{ target: { ...TARGET, jump }, password: DEST_PASSWORD },
			{ password: JUMP_PASSWORD },
		);
		await run;
		expect(fake.sends().map((e) => [e.server, e.answers])).toEqual([
			["jumper@bastion.example.com:22", [JUMP_PASSWORD]],
			["user@192.168.1.50:22", [DEST_PASSWORD]],
		]);
		expect(leaks({ calls: fake.calls.map((c) => [c.args, c.env]) })).toEqual(
			[],
		);
	});
});

// "Use a key instead": the password is a saved one, so it has its gate and its report like any other login with it
describe("installServerKey with a saved password", () => {
	const saved = (password: () => string | null = () => PASSWORD) => ({
		saved: password,
		gate: "srv-0a1b2c3d/1",
	});
	const savedInstall = (
		server: FakeServer,
		password: ReturnType<typeof saved>,
		gates = createLoginGates(),
	) => {
		const reports: ServerAuthReport[] = [];
		return {
			...install(
				{ password: PASSWORD, ...server },
				{
					password,
					gates,
					report: (r) => reports.push(r),
				},
			),
			gates,
			reports,
		};
	};

	test("signs in with it once and reports ok", async () => {
		const { run, fake, reports } = savedInstall({}, saved());
		await run;
		expect(fake.sends().map((e) => e.answers)).toEqual([[PASSWORD]]);
		expect(reports).toEqual([{ hop: "dest", result: "ok" }]);
	});

	test("refused: reported for the account, its gate shut, and nothing sends it again", async () => {
		const gates = createLoginGates();
		const first = savedInstall({ password: "another" }, saved(), gates);
		await expect(first.run).rejects.toThrow(
			/^web-02 refused the saved password for user\./,
		);
		expect(first.reports).toEqual([
			{ hop: "dest", result: "refused", reason: "password" },
		]);
		expect(gates.refused("srv-0a1b2c3d/1")?.reason).toBe("password");
		const again = savedInstall({}, saved(), gates);
		await expect(again.run).rejects.toThrow(/refused the saved password/);
		expect(again.fake.calls).toEqual([]);
	});

	test("a saved one after which the server hangs up is marked like a refused one", async () => {
		const gates = createLoginGates();
		const first = savedInstall(
			{
				password: "another",
				hangup: "Connection closed by 192.168.1.50 port 22",
			},
			saved(),
			gates,
		);
		await expect(first.run).rejects.toThrow(
			/^The connection to web-02 ended after the password for user/,
		);
		expect(first.reports).toEqual([
			{ hop: "dest", result: "refused", reason: "closed" },
		]);
		const again = savedInstall({}, saved(), gates);
		await expect(again.run).rejects.toThrow(
			/saw no sign that the login worked/,
		);
		expect(again.fake.calls).toEqual([]);
	});

	test("an expired password is reported as such", async () => {
		const { run, reports } = savedInstall({ expired: "no-shell" }, saved());
		await expect(run).rejects.toThrow(/asks to change the password of user/);
		expect(reports).toEqual([
			{ hop: "dest", result: "refused", reason: "change" },
		]);
	});

	test("changed while connecting: nothing is sent", async () => {
		const { run, fake, reports } = savedInstall(
			{},
			saved(() => null),
		);
		await expect(run).rejects.toThrow(
			"The sign-in of web-02 was changed. Try again.",
		);
		expect(fake.sends()).toEqual([]);
		expect(reports).toEqual([]);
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

	test("install with the forward option writes neod's line with port-forwarding, without it writes it back", () => {
		const home = homeWith("forward-install", Buffer.from(`${OTHER}\n${OLD}\n`));
		run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT, "forward");
		expect(readFileSync(authorized(home), "utf8")).toBe(
			`${OTHER}\nrestrict,pty,port-forwarding ${PUBLIC_KEY} ${COMMENT}\n`,
		);
		run(KEY_INSTALL_SCRIPT, home, PUBLIC_KEY, COMMENT);
		expect(readFileSync(authorized(home), "utf8")).toBe(
			`${OTHER}\nrestrict,pty ${PUBLIC_KEY} ${COMMENT}\n`,
		);
	});

	describe("the options of neod's line", () => {
		const forward = (home: string, want: "forward" | "plain") =>
			run(KEY_FORWARDING_SCRIPT, home, COMMENT, want).trim();
		const WIDE = `restrict,pty,port-forwarding ssh-ed25519 AAAAOLDOLDOLDOLDOLDOLDOLD ${COMMENT}`;

		test("only they change, both ways and more than once: the key stays, every other line stays", () => {
			const home = homeWith("options", Buffer.from(`${OTHER}\n${OLD}\n# n\n`));
			expect(forward(home, "forward")).toBe("neod-key:ok");
			expect(forward(home, "forward")).toBe("neod-key:ok");
			expect(readFileSync(authorized(home), "utf8")).toBe(
				`${OTHER}\n# n\n${WIDE}\n`,
			);
			expect(statSync(authorized(home)).mode & 0o777).toBe(0o600);
			expect(forward(home, "plain")).toBe("neod-key:ok");
			expect(readFileSync(authorized(home), "utf8")).toBe(
				`${OTHER}\n# n\n${OLD}\n`,
			);
			expect(readdirSync(join(home, ".ssh"))).toEqual(["authorized_keys"]);
		});

		test("no line of neod's: nothing is added, the file is not touched", () => {
			const home = homeWith("options-absent", Buffer.from(OTHER));
			expect(forward(home, "forward")).toBe("neod-key:absent");
			expect(readFileSync(authorized(home), "utf8")).toBe(OTHER);
			const empty = join(base, "options-empty");
			mkdirSync(empty);
			expect(forward(empty, "forward")).toBe("neod-key:absent");
			expect(existsSync(join(empty, ".ssh"))).toBe(false);
		});

		test.each([
			["an own restriction", `from="192.168.1.10",${OLD}`],
			["more permissions", `restrict,pty,agent-forwarding ${OLD.slice(13)}`],
			["no options at all", OLD.slice(13)],
		])("a line changed by hand (%s) stays as it is", (name, line) => {
			const before = Buffer.from(`${OTHER}\n${line}\n`);
			const home = homeWith(`options-edited-${name.length}`, before);
			expect(forward(home, "forward")).toBe("neod-key:edited");
			expect(forward(home, "plain")).toBe("neod-key:edited");
			expect(readFileSync(authorized(home))).toEqual(before);
			expect(readdirSync(join(home, ".ssh"))).toEqual(["authorized_keys"]);
		});

		test("a linked file is not changed", () => {
			const { home, list } = linkedHome("options-linked", `${OLD}\n`);
			expect(forward(home, "forward")).toBe("neod-key:link");
			expect(lstatSync(authorized(home)).isSymbolicLink()).toBe(true);
			expect(readFileSync(list, "utf8")).toBe(`${OLD}\n`);
		});

		test("any other word is refused", () => {
			const home = homeWith("options-word", Buffer.from(`${OLD}\n`));
			expect(() =>
				run(KEY_FORWARDING_SCRIPT, home, COMMENT, "restrict"),
			).toThrow();
			expect(readFileSync(authorized(home), "utf8")).toBe(`${OLD}\n`);
		});

		test("the two sets of options are exactly these", () => {
			expect(SERVER_FORWARD_KEY_OPTIONS).toBe("restrict,pty,port-forwarding");
			expect(KEY_FORWARDING_SCRIPT).not.toMatch(/from=|command=|permitopen/);
		});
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

describe("with a saved password: test, removal and first contact", () => {
	const signIn = (value: string, gate: string): ServerHop["signIn"] => ({
		kind: "password",
		password: () => value,
		gate,
	});
	const passwordJump: ServerHop = {
		...JUMP,
		signIn: signIn(JUMP_PASSWORD, "srv-0b0b0b0b/1"),
	};
	const endpoint: ServerEndpoint = {
		...ENDPOINT,
		signIn: signIn(DEST_PASSWORD, "srv-0a1b2c3d/1"),
		jump: passwordJump,
	};

	function setup(dest: FakeServer = {}, jump: FakeServer = {}) {
		const fake = fakeSsh(mkdtempSync(join(short, "fake-")), {
			[AT_DEST]: { password: DEST_PASSWORD, ...dest },
			[AT_JUMP]: { password: JUMP_PASSWORD, ...jump },
		});
		const runs = mkdtempSync(join(short, "run-"));
		return {
			fake,
			runs,
			deps: {
				exec: fake.exec,
				spawnProcess: fake.spawnProcess,
				parentOf: fake.parentOf,
				baseDir: runs,
				gates: createLoginGates(),
			},
		};
	}

	const sent = (fake: ReturnType<typeof setup>["fake"]) =>
		fake.sends().map((e) => `${e.server} ${e.answers?.join()}`);

	test("test signs in twice, once for the facts and once for sftp", async () => {
		const { fake, runs, deps } = setup();
		await expect(testServer(endpoint, deps)).resolves.toEqual({
			system: "Linux 6.12.0",
			tmux: true,
			sftp: true,
		});
		expect(fake.calls.map((c) => c.kind)).toEqual(["exec", "pipe"]);
		expect(sent(fake).sort()).toEqual(
			[
				`jumper@bastion.example.com:22 ${JUMP_PASSWORD}`,
				`jumper@bastion.example.com:22 ${JUMP_PASSWORD}`,
				`user@192.168.1.50:22 ${DEST_PASSWORD}`,
				`user@192.168.1.50:22 ${DEST_PASSWORD}`,
			].sort(),
		);
		expect(
			leaks({
				calls: fake.calls.map((c) => [c.args, c.env]),
				ask: fake.asks(),
			}),
		).toEqual([]);
		expect(readdirSync(runs)).toEqual([]);
	});

	// longer than the 10 s the SFTP check waits for an answer: that wait starts with the login
	test("a slow login is not taken for a server without SFTP, and marks nothing", async () => {
		const { deps } = setup({ slow: 10_500 });
		await expect(testServer(endpoint, deps)).resolves.toMatchObject({
			sftp: true,
		});
		expect(deps.gates.refused("srv-0a1b2c3d/1")).toBeUndefined();
	}, 60_000);

	test("a refused test is one ssh", async () => {
		const { fake, deps } = setup({ password: "something else" });
		await expect(testServer(endpoint, deps)).rejects.toMatchObject({
			hop: "dest",
			refusal: { reason: "password" },
		});
		expect(fake.calls).toHaveLength(1);
	});

	test("a test of an account with an expired password says it must be changed", async () => {
		const { fake, deps } = setup({ expired: "no-shell" });
		await expect(testServer(endpoint, deps)).rejects.toMatchObject({
			hop: "dest",
			refusal: { reason: "change" },
		});
		expect(fake.calls).toHaveLength(1);
	});

	test("removing the key signs in with the password", async () => {
		const { fake, deps } = setup();
		await expect(removeServerKey(endpoint, COMMENT, deps)).resolves.toBe(
			"removed",
		);
		expect(fake.sends()).toHaveLength(4);
	});

	const probe = (deps: ReturnType<typeof setup>["deps"]) =>
		probeServerHostKey(
			{
				address: "192.168.1.50",
				port: 22,
				user: "user",
				jump: passwordJump,
			},
			deps,
		);

	test("first contact through the jump sends the jump's password and nothing to the server", async () => {
		const { fake, runs, deps } = setup();
		const found = await probe(deps);
		expect(found.hostKey?.key).toBe(HOST_KEY);
		expect(found.authMethods).toEqual(["publickey", "password"]);
		expect(found.error).toBeNull();
		expect(sent(fake)).toEqual([
			`jumper@bastion.example.com:22 ${JUMP_PASSWORD}`,
		]);
		expect(readdirSync(runs)).toEqual([]);
	});

	test("first contact with a changed or a refusing jump", async () => {
		const changed = setup({}, { hostKey: OTHER_HOST_KEY });
		expect((await probe(changed.deps)).error).toMatchObject({
			kind: "host-key-changed",
			hop: "jump",
		});
		expect(changed.fake.asks()).toEqual([]);
		const refused = setup({}, { password: "something else" });
		expect((await probe(refused.deps)).error).toMatchObject({
			hop: "jump",
			refusal: { reason: "password" },
		});
		expect(refused.fake.sends()).toHaveLength(1);
	});
});

describe("setServerKeyForwarding", () => {
	test("what the server answered, and anything else is a failure", async () => {
		const run = (stdout: string, code = 0) => ({
			baseDir: base,
			exec: async () => ({ code, stdout, stderr: "" }),
		});
		for (const [said, outcome] of [
			["ok", "changed"],
			["absent", "absent"],
			["link", "link"],
			["edited", "edited"],
		] as const)
			await expect(
				setServerKeyForwarding(
					ENDPOINT,
					COMMENT,
					true,
					run(`neod-key:${said}\n`),
				),
			).resolves.toBe(outcome);
		await expect(
			setServerKeyForwarding(ENDPOINT, COMMENT, true, run("", 1)),
		).rejects.toBeInstanceOf(RemoteError);
		await expect(
			setServerKeyForwarding(ENDPOINT, "other", true, run("neod-key:ok\n")),
		).rejects.toBeInstanceOf(NeoError);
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
