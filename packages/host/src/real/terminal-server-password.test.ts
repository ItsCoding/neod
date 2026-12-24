import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { Readable } from "node:stream";
import type { spawn } from "@lydell/node-pty";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
	PtyAttachment,
	ResolvedServer,
	TerminalDriver,
} from "../ports.js";
import {
	DEST_PASSWORD,
	type FakeCall,
	type FakeServer,
	type FakeSsh,
	fakeSsh,
	HOST_KEY,
	JUMP_PASSWORD,
	leaks,
	OTHER_HOST_KEY,
} from "../remote/__fixtures__/askpass-harness.test.support.js";
import { createLoginGates, type LoginGates } from "../remote/login-gate.js";
import type {
	ServerAuthReport,
	ServerEndpoint,
	ServerHop,
} from "../remote/server-ssh.js";
import { NOT_SHOWN, passServerLogin } from "../remote/server-ssh.js";
import { createRealTerminal } from "./terminal.js";

// Every way the driver starts ssh to a saved server with a saved password (design D5b): the real askpass program, its main and the
// real channel, with only ssh a stand-in.

const ID = "abcdefghij";
const TARGET = "srv-0a1b2c3d";
const AT_DEST = "192.168.1.50:22";
const AT_JUMP = "bastion.example.com:22";
const TO_DEST = "user@192.168.1.50:22";
const TO_JUMP = "jumper@bastion.example.com:22";
const ASKPASS_ENV = [
	"NEO_ASKPASS_MAIN",
	"NEO_ASKPASS_NODE",
	"NEO_ASKPASS_SOCKET",
	"PATH",
	"SSH_ASKPASS",
	"SSH_ASKPASS_REQUIRE",
	"TERM",
];

// a unix socket path is short, so these folders are in /tmp and not in the (long) temp folder of a Mac
let dir: string;
let runs: string;
const drivers: TerminalDriver[] = [];
beforeEach(() => {
	dir = mkdtempSync("/tmp/neo-tp-");
	runs = mkdtempSync("/tmp/neo-tpr-");
});
afterEach(async () => {
	await Promise.all(drivers.splice(0).map((driver) => driver.drain?.()));
	vi.unstubAllEnvs();
	rmSync(dir, { recursive: true, force: true });
	rmSync(runs, { recursive: true, force: true });
});

const password = (value: string | null, gate: string): ServerHop["signIn"] => ({
	kind: "password",
	password: () => value,
	gate,
});

const JUMP: ServerHop = {
	address: "bastion.example.com",
	port: 22,
	user: "jumper",
	signIn: password(JUMP_PASSWORD, "srv-0b0b0b0b/1"),
	hostKey: HOST_KEY,
};

const direct = (over: Partial<ServerEndpoint> = {}): ServerEndpoint => ({
	address: "192.168.1.50",
	port: 22,
	user: "user",
	signIn: password(DEST_PASSWORD, `${TARGET}/1`),
	hostKey: HOST_KEY,
	...over,
});

const jumped = (over: Partial<ServerEndpoint> = {}): ServerEndpoint =>
	direct({ jump: JUMP, ...over });

interface Setup {
	endpoint?: ServerEndpoint;
	keep?: ResolvedServer["keep"];
	dest?: FakeServer;
	jump?: FakeServer;
	/** How long a second of ssh's and of neod's time limits lasts, in ms. */
	second?: number;
	/** More saved servers, by target id. */
	others?: Record<string, ServerEndpoint>;
	/** How long each hop of a sign-in may take once it was given its password. */
	loginLimitMs?: number;
}

function fixture(setup: Setup = {}) {
	const fake = fakeSsh(
		dir,
		{
			[AT_DEST]: { password: DEST_PASSWORD, ...setup.dest },
			[AT_JUMP]: { password: JUMP_PASSWORD, ...setup.jump },
		},
		{ second: setup.second },
	);
	const reports: ServerAuthReport[] = [];
	const gates = createLoginGates();
	const driver = createRealTerminal({
		loginUser: "user",
		identity: {
			async open() {
				throw new Error("the vault's key is not for saved servers");
			},
		},
		resolver: {
			resolve: async (target) => ({
				host: "192.168.1.50",
				port: 22,
				user: "user",
				hostKeyAlias: null,
				server: {
					endpoint: setup.others?.[target] ?? setup.endpoint ?? jumped(),
					keep: setup.keep ?? "tmux",
					label: "web-02",
					jumpLabel: "bastion",
					report: (report) => reports.push(report),
				},
			}),
			targets: async () => [],
		},
		pinnedKeyDir: runs,
		tmuxConf: async () => "set -g mouse on\n",
		exec: fake.exec,
		spawnProcess: fake.spawnProcess,
		spawnPty: fake.spawnPty as unknown as typeof spawn,
		parentOf: fake.parentOf,
		gates,
		// neod's sign-in limit is one of the time limits `second` scales
		loginLimitMs:
			setup.loginLimitMs ??
			(setup.second === undefined ? undefined : 30 * setup.second),
	});
	drivers.push(driver);
	return { driver, fake, gates, reports };
}

/** The login checks among the calls. */
const checks = (fake: FakeSsh) =>
	fake.calls.filter((c) => c.args.at(-1)?.includes("neod-login:ok"));

const attach = (driver: TerminalDriver) =>
	driver.attach(ID, {
		mode: "control",
		cols: 80,
		rows: 24,
		target: TARGET,
	});

async function shown(attached: PtyAttachment, text: string): Promise<string> {
	let seen = "";
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`no ${text} in ${JSON.stringify(seen)}`)),
			10_000,
		);
		attached.onData((chunk) => {
			seen += Buffer.from(chunk).toString("utf8");
			if (!seen.includes(text)) return;
			clearTimeout(timer);
			resolve();
		});
	});
	return seen;
}

const message = async (run: Promise<unknown> | undefined): Promise<string> => {
	const error = await run?.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(Error);
	return (error as Error).message;
};

/** Everything that was seen of the calls outside what the server itself receives. */
const seenOf = (fake: FakeSsh) => ({
	argv: fake.calls.map((c) => c.args),
	env: fake.calls.map((c) => c.env),
	start: fake.of("start"),
	ask: fake.asks(),
	command: fake.of("command"),
});

/** Every ssh of `calls` was given the same clean environment and both passwords went to their own server, once. */
function expectClean(fake: FakeSsh, calls: FakeCall[]) {
	for (const call of calls)
		expect(Object.keys(call.env ?? {}).sort()).toEqual(ASKPASS_ENV);
	const sends = fake.sends().map((e) => `${e.server} ${e.answers?.join()}`);
	expect(sends.sort()).toEqual(
		calls
			.flatMap(() => [
				`${TO_DEST} ${DEST_PASSWORD}`,
				`${TO_JUMP} ${JUMP_PASSWORD}`,
			])
			.sort(),
	);
	expect(leaks(seenOf(fake))).toEqual([]);
}

describe("a saved server with a saved password: every kind of ssh", () => {
	test("tmux: create, list, attach, capture, pane folder, kill, paste and sftp", async () => {
		const { driver, fake } = fixture();
		await driver.ensure({ id: ID, target: TARGET });
		await driver.list(TARGET);
		const attached = await driver.attach(ID, {
			mode: "control",
			cols: 80,
			rows: 24,
			target: TARGET,
		});
		await shown(attached, "shell$ ");
		const ended = new Promise((resolve) => attached.onExit(resolve));
		attached.close();
		await ended;
		await driver.capture?.(ID, 5, TARGET);
		await driver.paneCwd?.(ID, TARGET);
		await driver.kill(ID, TARGET);
		await driver.storePaste?.({
			target: TARGET,
			name: "paste-1-a.png",
			size: 3,
			stream: Readable.from([Buffer.from("png")]),
		});
		await driver.sweepPaste?.(TARGET);
		await driver.removePaste?.(TARGET, "paste-1-a.png");
		const sftp = await driver.openSftp?.(TARGET);
		sftp?.stdin.write(Buffer.from([0, 0, 0, 5, 1, 0, 0, 0, 3]));
		await new Promise((resolve) => sftp?.stdout.once("data", resolve));
		sftp?.stdin.end();
		await expect(sftp?.exited).resolves.toMatchObject({ code: 0 });

		const kinds = new Set(fake.calls.map((c) => c.kind));
		expect([...kinds].sort()).toEqual(["exec", "pipe", "pty"]);
		expect(fake.calls.length).toBeGreaterThanOrEqual(11);
		expectClean(fake, fake.calls);
		await driver.drain?.();
		expect(readdirSync(runs)).toEqual([]);
	}, 60_000);

	test("kept in neod: the login check, then the login shell, and no other ssh", async () => {
		const { driver, fake } = fixture({ keep: "neod" });
		await driver.ensure({ id: ID, target: TARGET });
		expect((await driver.list(TARGET)).map((s) => s.id)).toEqual([ID]);
		// the login check, then the shell
		expect(fake.calls.map((c) => c.kind)).toEqual(["exec", "pty"]);
		expectClean(fake, fake.calls);
		await driver.kill(ID, TARGET);
		await driver.drain?.();
		expect(readdirSync(runs)).toEqual([]);
	});

	test("a changed host key: no password is asked for, by any kind of ssh", async () => {
		const changed = { hostKey: OTHER_HOST_KEY };
		const tmux = fixture({ endpoint: direct(), dest: changed });
		expect(
			await message(tmux.driver.ensure({ id: ID, target: TARGET })),
		).toMatch(/^web-02 answered with a different host key/);
		await message(tmux.driver.sweepPaste?.(TARGET));
		expect(await message(tmux.driver.openSftp?.(TARGET))).toMatch(
			/different host key/,
		);
		const kept = fixture({ endpoint: direct(), keep: "neod", dest: changed });
		expect(
			await message(kept.driver.ensure({ id: ID, target: TARGET })),
		).toMatch(/different host key/);
		for (const { fake } of [tmux, kept]) {
			expect(fake.asks()).toEqual([]);
			expect(fake.sends()).toEqual([]);
		}
	}, 30_000);
});

// ---- Failures ----------------------------------------------------------------------------------------------------------------

/** What a server does, and the sentence of design section 6; `who` and `account` are the hop's. */
const FAILURES: {
	name: string;
	server: FakeServer;
	/** The sign-in was removed between resolving and the prompt. */
	gone?: boolean;
	says: (who: string, account: string) => string;
}[] = [
	{
		name: "a wrong password",
		server: { password: "something else" },
		says: (who, account) => `${who} refused the saved password for ${account}.`,
	},
	{
		name: "a one-time code",
		server: {
			methods: ["keyboard-interactive"],
			kbdint: [["Verification code: "]],
		},
		says: (who) => `${who} asks for a one-time code at every login.`,
	},
	{
		name: "a password that must be changed",
		server: { expired: "change-request" },
		says: (who, account) => `${who} asks to change the password of ${account}.`,
	},
	{
		name: "another question",
		server: {
			methods: ["keyboard-interactive"],
			kbdint: [["Favourite colour: "]],
		},
		says: (who) =>
			`${who} asked a question at login that neod does not answer. neod did not answer it.`,
	},
	{
		name: "no password logins",
		server: { methods: ["publickey"] },
		says: (who, account) =>
			`${who} does not accept passwords for ${account}. Sign in with a key.`,
	},
	{
		name: "a sign-in that was changed",
		server: {},
		gone: true,
		says: (who) => `The sign-in of ${who} was changed. Try again.`,
	},
];

describe.each(["dest", "jump"] as const)("a refusal at %s", (hop) => {
	const who = hop === "dest" ? "web-02" : "bastion";
	const account = hop === "dest" ? "user" : "jumper";

	test.each(FAILURES)("$name", async ({ server, gone, says }) => {
		const signIn = password(null, "gone/1");
		const endpoint = !gone
			? jumped()
			: hop === "dest"
				? jumped({ signIn })
				: jumped({ jump: { ...JUMP, signIn } });
		const fixed = { ...(gone ? {} : server) };
		const { driver, fake } = fixture({ endpoint, [hop]: fixed });
		const said = await message(driver.ensure({ id: ID, target: TARGET }));
		expect(said).toContain(says(who, account));
		// one ssh: what was refused is not tried again by the create that follows the settings file
		expect(fake.calls).toHaveLength(1);
		// the refusing server got the saved password at most once, and no server got the other's
		const at = hop === "dest" ? TO_DEST : TO_JUMP;
		const own = hop === "dest" ? DEST_PASSWORD : JUMP_PASSWORD;
		for (const sent of fake.sends()) {
			expect(sent.answers).toEqual([
				sent.server === TO_DEST ? DEST_PASSWORD : JUMP_PASSWORD,
			]);
		}
		expect(
			fake.sends().filter((e) => e.server === at && e.answers?.includes(own))
				.length,
		).toBeLessThanOrEqual(1);
		expect(leaks({ said, ...seenOf(fake) })).toEqual([]);
		expect(readdirSync(runs)).toEqual([]);
	});

	test("an attach's login shell kept in neod says it too", async () => {
		const { driver } = fixture({
			keep: "neod",
			[hop]: { password: "something else" },
		});
		expect(await message(driver.ensure({ id: ID, target: TARGET }))).toContain(
			`${who} refused the saved password for ${account}.`,
		);
	});
});

const ENDINGS = [
	"Connection closed by 192.168.1.50 port 22",
	"Connection reset by 192.168.1.50 port 22",
	"Received disconnect from 192.168.1.50 port 22:2: Protocol error",
	// words neod does not know: the login check still sees that nothing came after the password
	"kex_protocol_error: type 1 seq 3",
];

describe.each(["dest", "jump"] as const)(
	"a %s that ends the connection after the password",
	(hop) => {
		const who = hop === "dest" ? "web-02" : "bastion";
		const account = hop === "dest" ? "user" : "jumper";

		test.each(ENDINGS)("%s", async (hangup) => {
			const { driver, fake, reports } = fixture({
				[hop]: { password: "something else", hangup },
			});
			for (let i = 0; i < 3; i += 1)
				expect(
					await message(driver.ensure({ id: ID, target: TARGET })),
				).toContain(
					`The connection to ${who} ended after the password for ${account}`,
				);
			const at = hop === "dest" ? TO_DEST : TO_JUMP;
			expect(fake.sends().filter((e) => e.server === at)).toHaveLength(1);
			expect(reports).toEqual([{ hop, result: "refused", reason: "closed" }]);
		});

		test("one that ends it before the password was asked for marks nothing", async () => {
			const { driver, fake, reports } = fixture({
				[hop]: { drop: "Connection reset by 192.168.1.50 port 22" },
			});
			for (let i = 0; i < 2; i += 1)
				expect(
					await message(driver.ensure({ id: ID, target: TARGET })),
				).not.toContain("password");
			expect(fake.sends().filter((e) => e.hop === hop)).toEqual([]);
			expect(reports).toEqual([]);
			// and it is tried again
			expect(fake.calls).toHaveLength(2);
		});
	},
);

describe("a connection that ends once the gate is open", () => {
	test("at the login: the call that saw it marks the password, and no other ssh starts", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, {
			password: "changed on the server",
			hangup: "Connection closed by 192.168.1.50 port 22",
		});
		const before = fake.sends().length;
		expect(await message(driver.list(TARGET))).toContain(
			"The connection to web-02 ended after the password",
		);
		await message(driver.list(TARGET));
		expect(fake.sends().length - before).toBe(1);
		expect(reports.at(-1)).toEqual({
			hop: "dest",
			result: "refused",
			reason: "closed",
		});
	});

	test("after the login: nothing is marked, and the next call logs in again", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, {
			password: DEST_PASSWORD,
			after: {
				stderr: "Connection to 192.168.1.50 closed by remote host.",
				code: 255,
			},
		});
		await message(driver.list(TARGET));
		await message(driver.list(TARGET));
		expect(reports.filter((r) => r.result === "refused")).toEqual([]);
		expect(checks(fake)).toHaveLength(2);
	});
});

describe("what a server prints", () => {
	test("the words of a denial in a command's own output do not refuse the password", async () => {
		const { driver } = fixture({
			endpoint: direct(),
			dest: {
				after: {
					stderr:
						"cat: notes: Permission denied\r\nuser@192.168.1.50: Permission denied (password).",
					code: 255,
				},
			},
		});
		const said = await message(driver.capture?.(ID, 5, TARGET));
		expect(said).not.toContain("refused the saved password");
		expect(said).toMatch(/^ssh to web-02 failed/);
	});

	// the password with something between its characters that neod drops, or that is not seen
	const apart = (between: string) =>
		`${DEST_PASSWORD.slice(0, 7)}${between}${DEST_PASSWORD.slice(7)}`;
	const APART = ["\r", "\u001b[0m", "\u200b"].map(apart).join(" ");
	const seen = (text: string): string =>
		// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC starts the sequence
		text.replace(/\u001b\[[0-9;]*m|[\r\u200b]/g, "").toLowerCase();
	const SECRET = DEST_PASSWORD.toLowerCase();
	// the password in shapes that no search for it finds
	const RESHAPED = [
		[...DEST_PASSWORD].reverse().join(""),
		Buffer.from(DEST_PASSWORD).toString("base64"),
		DEST_PASSWORD.slice(0, 9),
		DEST_PASSWORD.slice(9),
	];

	test("a password the server sends back before it was asked for is in no message", async () => {
		const { driver } = fixture({
			endpoint: direct(),
			dest: { drop: `kex says ${DEST_PASSWORD} ${APART}` },
		});
		expect(seen(await message(driver.list(TARGET)))).not.toContain(SECRET);
	});

	test("a password in the server's own question is in no message and no report", async () => {
		const { driver, reports } = fixture({
			endpoint: direct(),
			dest: {
				methods: ["keyboard-interactive"],
				kbdint: [["Password: "], [`Code for ${apart("\r")}: `]],
			},
		});
		const said = await message(driver.list(TARGET));
		expect(seen(`${said} ${JSON.stringify(reports)}`)).not.toContain(SECRET);
		expect(said).not.toContain(apart("?"));
	});

	test("a password in what a command answers reaches no list and no message", async () => {
		const listed = fixture({
			endpoint: direct(),
			dest: {
				sessions: `neo-${ID}:1700000000:0:sh:/x/${DEST_PASSWORD}/${apart("\u200b")}`,
			},
		});
		const sessions = await listed.driver.list(TARGET);
		expect(sessions.map((s) => s.id)).toEqual([ID]);
		expect(seen(JSON.stringify(sessions))).not.toContain(SECRET);
		const pasted = fixture({
			endpoint: direct(),
			dest: { stdout: `ERR FULL disk ${DEST_PASSWORD} ${APART}\n` },
		});
		const said = [
			await message(pasted.driver.sweepPaste?.(TARGET)),
			await message(
				pasted.driver.storePaste?.({
					target: TARGET,
					name: "paste-1-a.png",
					size: 3,
					stream: Readable.from([Buffer.from("png")]),
				}),
			),
		];
		const refusal = `The machine refused the file: ${NOT_SHOWN}`;
		expect(said).toEqual([refusal, refusal]);
	});

	test("a kept session that fails at once does not show a password cut at the start of what is kept", async () => {
		const { driver } = fixture({
			endpoint: direct(),
			keep: "neod",
			dest: {
				after: {
					stderr: `${DEST_PASSWORD}${"x".repeat(4096 - 10)}`,
					code: 255,
				},
			},
		});
		const said = await message(driver.ensure({ id: ID, target: TARGET }));
		expect(said).toContain("web-02");
		expect(said).not.toContain(DEST_PASSWORD.slice(-6));
	});

	test.each([1, 255])(
		"a password the server sends back is in no message (status %i)",
		async (code) => {
			const { driver } = fixture({
				endpoint: direct(),
				dest: {
					after: {
						stderr: `bad ${DEST_PASSWORD} ${APART} ${RESHAPED.join(" ")} Connection refused`,
						code,
					},
				},
			});
			const sftp = await driver.openSftp?.(TARGET);
			const exit = await sftp?.exited;
			const said = [
				await message(driver.capture?.(ID, 5, TARGET)),
				await message(driver.list(TARGET)),
				await message(driver.kill(ID, TARGET)),
				await message(driver.sweepPaste?.(TARGET)),
				await message(
					driver.storePaste?.({
						target: TARGET,
						name: "paste-1-a.png",
						size: 3,
						stream: Readable.from([Buffer.from("png")]),
					}),
				),
				exit?.stderr ?? "",
				exit?.failure?.message ?? "",
			];
			// lower case too: a sentence writes the reason that way
			expect(seen(said.join("\n"))).not.toContain(SECRET);
			for (const shape of RESHAPED)
				expect(said.join("\n")).not.toContain(shape);
			// neod's own words: the exit code of a command that failed, or why ssh did not get through
			expect(said[0]).toMatch(
				code === 1
					? /: exit code 1$/
					: /connection refused\. Check that its ssh server is on and listens on its ssh port, and that no ban list \(such as fail2ban\) refuses this server\.$/,
			);
		},
		30_000,
	);
});

// ---- The login gate ------------------------------------------------------------------------------------------------------------

describe("what a saved server lists", () => {
	test("only the sessions neod named: nothing else there is taken over", async () => {
		const { driver } = fixture({
			endpoint: direct(),
			dest: {
				sessions: [
					`neo-${ID}:1700000000:0:sh:/home/user`,
					"scratch:1700000000:0:sh:/",
					"neo-short:1700000000:0:sh:/",
				].join("\n"),
			},
		});
		expect((await driver.list(TARGET)).map((s) => s.id)).toEqual([ID]);
	});
});

/** A second of the time limits, for the tests that wait one out. */
const SECOND = 300;

describe("an ssh that is stopped after the password, with nothing heard from the server", () => {
	const SILENT = /^web-02 did not answer after the password for user\./;
	const silent = { hop: "dest", result: "refused", reason: "silent" };
	const asked = (fake: FakeSsh, before: number) =>
		vi.waitFor(() => expect(fake.sends().length).toBeGreaterThan(before), {
			timeout: 10_000,
			interval: 50,
		});
	/** A call after the stop: refused from memory, nothing sent. */
	const nothingMore = async (driver: TerminalDriver, fake: FakeSsh) => {
		const sent = fake.sends().length;
		expect(await message(driver.list(TARGET))).toMatch(SILENT);
		expect(fake.sends()).toHaveLength(sent);
	};

	test("neod's time limit on the login check marks the password", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			dest: { stall: true },
			second: SECOND,
		});
		expect(await message(driver.list(TARGET))).toMatch(SILENT);
		expect(reports).toEqual([silent]);
		await nothingMore(driver, fake);
	}, 30_000);

	test("neod's time limit on a later call marks it too", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			second: SECOND,
		});
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: DEST_PASSWORD, stall: true });
		expect(await message(driver.list(TARGET))).toMatch(SILENT);
		expect(reports).toContainEqual(silent);
		await nothingMore(driver, fake);
	}, 30_000);

	test("a tab closed while the server checks the password lets its ssh run on until the login", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		const first = await attach(driver);
		await shown(first, "shell$ ");
		first.close();
		fake.set(AT_DEST, { password: DEST_PASSWORD, slow: 1_000 });
		const before = fake.sends().length;
		const attached = await attach(driver);
		await asked(fake, before);
		const tab = fake.calls.findLast((call) => call.kind === "pty");
		attached.close();
		expect(tab?.child.exitCode ?? tab?.child.signalCode).toBeNull();
		// ended once the login is there
		await vi.waitFor(
			() => expect(tab?.child.exitCode ?? tab?.child.signalCode).not.toBeNull(),
			{ timeout: 10_000 },
		);
		fake.set(AT_DEST, { password: DEST_PASSWORD });
		await driver.list(TARGET);
		expect(reports.filter((report) => report.result === "refused")).toEqual([]);
	}, 30_000);

	test("a tab closed before the server answered marks it", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			loginLimitMs: 1_500,
		});
		// one attach to the end first: it also does what neod does once for a server
		const first = await attach(driver);
		await shown(first, "shell$ ");
		first.close();
		expect(reports).not.toContainEqual(silent);
		fake.set(AT_DEST, { password: DEST_PASSWORD, stall: true });
		const before = fake.sends().length;
		const attached = await attach(driver);
		await asked(fake, before);
		attached.close();
		await vi.waitFor(() => expect(reports).toContainEqual(silent), {
			timeout: 10_000,
		});
		await nothingMore(driver, fake);
	}, 30_000);

	/** The wrong passwords the server was sent. */
	const wrong = (fake: FakeSsh, before: number) => fake.sends().slice(before);

	// proven, nothing waits: what is under way when the server says no has sent it, and nothing after that does
	test("a password changed on the server while proven: each call under way sends it once, then nothing more", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: "changed-on-the-server", slow: 500 });
		const before = fake.sends().length;
		const results = await Promise.allSettled([
			driver.list(TARGET),
			driver.list(TARGET),
			driver.capture?.(ID, 5, TARGET),
			driver.paneCwd?.(ID, TARGET),
		]);
		expect(results.filter((r) => r.status === "rejected")).toHaveLength(4);
		expect(wrong(fake, before).length).toBeLessThanOrEqual(4);
		const sent = fake.sends().length;
		expect(await message(driver.list(TARGET))).toContain(
			"refused the saved password",
		);
		expect(fake.sends()).toHaveLength(sent);
		expect(
			reports.filter((report) => report.result === "refused"),
		).toHaveLength(1);
	}, 30_000);

	test("calls side by side with a proven password do not wait for each other", async () => {
		const { driver, fake } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: DEST_PASSWORD, slow: 1_500 });
		const before = fake.sends().length;
		const all = Promise.all([driver.list(TARGET), driver.list(TARGET)]);
		// both have the password while the server still checks the first
		await vi.waitFor(() => expect(fake.sends()).toHaveLength(before + 2), {
			timeout: 1_200,
			interval: 50,
		});
		await all;
	}, 30_000);

	test("a session that is signed in holds no other call back", async () => {
		const { driver } = fixture({ endpoint: direct() });
		const tab = await attach(driver);
		await shown(tab, "shell$ ");
		// the tab's ssh runs on; the next ones start all the same
		await driver.list(TARGET);
		const second = await attach(driver);
		await shown(second, "shell$ ");
		tab.close();
		second.close();
	}, 30_000);

	test("a terminal whose sign-in hangs after the password is ended and marked; nothing waited for it", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			loginLimitMs: 1_500,
		});
		const first = await attach(driver);
		await shown(first, "shell$ ");
		first.close();
		fake.set(AT_DEST, { password: DEST_PASSWORD, stall: true });
		const before = fake.sends().length;
		const hung = await attach(driver);
		await asked(fake, before);
		const ended = new Promise((resolve) => hung.onExit(resolve));
		fake.set(AT_DEST, { password: DEST_PASSWORD });
		await driver.list(TARGET);
		await ended;
		expect(reports).toContainEqual(silent);
		await nothingMore(driver, fake);
	}, 30_000);

	const upload = (driver: TerminalDriver, signal: AbortSignal) =>
		message(
			driver.storePaste?.({
				target: TARGET,
				name: "paste-1-a.png",
				size: 3,
				stream: new Readable({ read() {} }),
				signal,
			}),
		);

	test("an upload stopped while the server is at work, signed in, marks nothing", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: DEST_PASSWORD, busy: true });
		const abort = new AbortController();
		const stopped = upload(driver, abort.signal);
		await vi.waitFor(
			() => expect(fake.of("command").length).toBeGreaterThan(2),
			{ timeout: 10_000 },
		);
		// what the script printed first has arrived by then
		await new Promise((resolve) => setTimeout(resolve, 200));
		abort.abort();
		expect(await stopped).toBe("The upload was stopped");
		fake.set(AT_DEST, { password: DEST_PASSWORD });
		await driver.list(TARGET);
		expect(reports).not.toContainEqual(silent);
	}, 30_000);

	test("an upload stopped before the server answered marks it", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: DEST_PASSWORD, stall: true });
		const abort = new AbortController();
		const before = fake.sends().length;
		const stopped = upload(driver, abort.signal);
		await asked(fake, before);
		abort.abort();
		expect(await stopped).toBe("The upload was stopped");
		expect(reports).toContainEqual(silent);
		await nothingMore(driver, fake);
	}, 30_000);

	// ssh's own limit (13 s) ends it first here, before neod's (15 s and 30 s)
	test.each([
		["a password", jumped()],
		["a key", jumped({ signIn: { kind: "key", privateKey: "planted-key" } })],
	])(
		"a jump host that does not answer after its password is marked, behind it %s server",
		async (_how, endpoint) => {
			const { driver, fake, reports } = fixture({
				endpoint,
				jump: { stall: true },
				second: SECOND,
			});
			for (let i = 0; i < 2; i += 1)
				expect(await message(driver.list(TARGET))).toMatch(
					/^bastion did not answer after the password/,
				);
			expect(fake.sends().map((e) => e.server)).toEqual([TO_JUMP]);
			expect(reports).toEqual([
				{ hop: "jump", result: "refused", reason: "silent" },
			]);
		},
		30_000,
	);

	test("a kept shell still logging in when neod stops waiting for it is judged only when it ends", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			keep: "neod",
		});
		await driver.ensure({ id: ID, target: TARGET });
		fake.set(AT_DEST, { password: DEST_PASSWORD, stall: true });
		const slow = "klmnopqrst";
		await driver.ensure({ id: slow, target: TARGET });
		expect(reports).not.toContainEqual(silent);
		await driver.kill(slow, TARGET);
		await vi.waitFor(() => expect(reports).toContainEqual(silent));
	}, 40_000);

	test("a server that is silent before it asks for the password marks nothing", async () => {
		const { driver, reports } = fixture({
			endpoint: direct(),
			dest: { hang: true },
			second: SECOND,
		});
		await message(driver.list(TARGET));
		expect(reports).not.toContainEqual(silent);
	}, 30_000);
});

describe("a login that ssh marked as taken", () => {
	const refusals = (reports: ServerAuthReport[]) =>
		reports.filter((report) => report.result === "refused");

	test("a tab closed while a switched-off server is waited for keeps the jump host's password", async () => {
		const { driver, fake, reports } = fixture();
		const first = await attach(driver);
		await shown(first, "shell$ ");
		first.close();
		fake.set(AT_DEST, { hang: true });
		const forwards = fake.of("forward").length;
		const attached = await attach(driver);
		await vi.waitFor(
			() => expect(fake.of("forward").length).toBeGreaterThan(forwards),
			{ timeout: 10_000, interval: 50 },
		);
		const tab = fake.calls.findLast((call) => call.kind === "pty");
		attached.close();
		await vi.waitFor(() =>
			expect(tab?.child.exitCode ?? tab?.child.signalCode).not.toBeNull(),
		);
		fake.set(AT_DEST, { password: DEST_PASSWORD });
		await driver.list(TARGET);
		expect(refusals(reports)).toEqual([]);
	}, 30_000);

	// a refused port is the jump's to tell; of an address that does not answer only ssh's own limit speaks
	test.each([
		[
			"refuses the connection",
			{ unreachable: "Connection refused" },
			"bastion was reached, but web-02 cannot be reached from it",
		],
		[
			"does not answer",
			{ hang: true },
			"web-02 (192.168.1.50:22) cannot be reached",
		],
	])(
		"a server behind the jump host that %s does not mark it",
		async (_what, dest, told) => {
			const { driver, fake, reports } = fixture({ dest, second: SECOND });
			for (let i = 0; i < 2; i += 1)
				expect(await message(driver.list(TARGET))).toContain(told);
			expect(refusals(reports)).toEqual([]);
			expect(fake.sends().every((e) => e.server === TO_JUMP)).toBe(true);
		},
		30_000,
	);

	test("a command that hangs after the login marks nothing", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			second: SECOND,
		});
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: DEST_PASSWORD, busy: true });
		// neod's limit ends it, and an ssh in its session then exits 255: neod's doing, not ssh's failure
		expect(await message(driver.list(TARGET))).toBe(
			"web-02 did not answer in time",
		);
		expect(refusals(reports)).toEqual([]);
		fake.set(AT_DEST, { password: DEST_PASSWORD });
		await driver.list(TARGET);
	}, 30_000);

	test("a server that signs in and then hangs at the login check is not marked", async () => {
		const { driver, reports } = fixture({
			endpoint: direct(),
			dest: { busy: "check" },
			second: SECOND,
		});
		expect(await message(driver.list(TARGET))).toBe(
			"web-02 did not answer in time",
		);
		expect(reports).toEqual([{ hop: "dest", result: "ok" }]);
	}, 30_000);

	// what ssh says when the connection goes while it is still logging in is not a short list
	test.each([
		["Connection to 192.168.1.50 port 22 timed out", "silent"],
		[
			"ssh_dispatch_run_fatal: Connection to 192.168.1.50 port 22: Broken pipe",
			"closed",
		],
	])(
		"a tab that ends at the login with an open gate sends once: %s",
		async (hangup, reason) => {
			const { driver, fake, reports } = fixture({ endpoint: direct() });
			// one attach to the end first: it also does what neod does once for a server
			const first = await attach(driver);
			await shown(first, "shell$ ");
			first.close();
			fake.set(AT_DEST, { password: "changed on the server", hangup });
			const before = fake.sends().length;
			await attach(driver);
			await vi.waitFor(
				() =>
					expect(reports).toContainEqual({
						hop: "dest",
						result: "refused",
						reason,
					}),
				{ timeout: 10_000 },
			);
			await message(driver.list(TARGET));
			expect(fake.sends().length - before).toBe(1);
		},
		30_000,
	);

	test.each(["dest", "jump"] as const)(
		"a %s whose mark could not be written counts as refused, and says only what is known",
		async (hop) => {
			const { driver, fake, reports } = fixture({
				[hop]: {
					password: hop === "dest" ? DEST_PASSWORD : JUMP_PASSWORD,
					unmarked: true,
				},
			});
			const who = hop === "dest" ? "web-02" : "bastion";
			for (let i = 0; i < 2; i += 1)
				expect(await message(driver.list(TARGET))).toMatch(
					new RegExp(
						`^The connection to ${who} ended after the password for \\S+ was sent, and neod saw no sign that the login worked\\.`,
					),
				);
			const at = hop === "dest" ? TO_DEST : TO_JUMP;
			expect(fake.sends().filter((e) => e.server === at)).toHaveLength(1);
			expect(refusals(reports)).toEqual([
				{ hop, result: "refused", reason: "closed" },
			]);
		},
		30_000,
	);

	test("ssh is given no SHELL, so that an account with nologin still runs its lines through /bin/sh", async () => {
		vi.stubEnv("SHELL", "/usr/sbin/nologin");
		const { driver, fake, reports } = fixture();
		await driver.list(TARGET);
		const attached = await attach(driver);
		await shown(attached, "shell$ ");
		expect(refusals(reports)).toEqual([]);
		for (const call of fake.calls) {
			expect(call.env).toBeDefined();
			expect(call.env).not.toHaveProperty("SHELL");
		}
	}, 30_000);
});

describe("the login gate", () => {
	test("five attaches on a closed gate: one login check, then five", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		const attached = await Promise.all(
			Array.from({ length: 5 }, () => attach(driver)),
		);
		await Promise.all(attached.map((a) => shown(a, "shell$ ")));
		expect(checks(fake)).toHaveLength(1);
		// nothing else started before the check had ended
		expect(fake.calls[0]).toBe(checks(fake)[0]);
		expect(fake.calls.filter((c) => c.kind === "pty")).toHaveLength(5);
		expect(reports).toEqual([{ hop: "dest", result: "ok" }]);
		// an open session does not hold the gate
		await driver.list(TARGET);
		expect(checks(fake)).toHaveLength(1);
	}, 30_000);

	test("after a refusal nothing more starts, and every call gets the text", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			dest: { password: "changed on the server" },
		});
		const said = await Promise.all(
			Array.from({ length: 5 }, () => message(attach(driver))),
		);
		for (const text of said)
			expect(text).toContain("web-02 refused the saved password for user.");
		await message(driver.list(TARGET));
		await message(driver.sweepPaste?.(TARGET));
		await message(driver.openSftp?.(TARGET));
		expect(fake.calls).toHaveLength(1);
		expect(fake.sends()).toHaveLength(1);
		expect(reports).toEqual([
			{ hop: "dest", result: "refused", reason: "password" },
		]);
	}, 30_000);

	test("a call that was resolved before the refusal and starts after it starts nothing", async () => {
		const { driver, fake, gates } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		const before = fake.calls.length;
		gates.refuse(`${TARGET}/1`, { reason: "password" });
		expect(await message(driver.list(TARGET))).toContain(
			"refused the saved password",
		);
		expect(fake.calls).toHaveLength(before);
	});

	test("a server that cannot be reached fails every waiting call with one ssh, and the next call tries again", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			dest: { unreachable: "Connection refused" },
		});
		const said = await Promise.all(
			Array.from({ length: 5 }, () => message(driver.list(TARGET))),
		);
		for (const text of said)
			expect(text).toBe(
				"web-02 (192.168.1.50:22) cannot be reached: connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
			);
		expect(fake.calls).toHaveLength(1);
		await message(driver.list(TARGET));
		expect(fake.calls).toHaveLength(2);
		expect(reports).toEqual([]);
	}, 30_000);

	test("ten sessions drop at once and reconnect after the password was changed on the server: one wrong password", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		const attached = await Promise.all(
			Array.from({ length: 10 }, () => attach(driver)),
		);
		await Promise.all(attached.map((a) => shown(a, "shell$ ")));
		fake.set(AT_DEST, { password: "changed on the server" });
		const ended = attached.map(
			(a) => new Promise((resolve) => a.onExit(resolve)),
		);
		// the connections die: ssh says so and ends with 255
		for (const call of fake.calls)
			if (call.kind === "pty") call.child.kill("SIGUSR2");
		expect(await Promise.all(ended)).toEqual(Array(10).fill(255));
		const before = fake.sends().length;
		const said = await Promise.all(
			Array.from({ length: 10 }, () => message(attach(driver))),
		);
		for (const text of said)
			expect(text).toContain("refused the saved password");
		expect(fake.sends()).toHaveLength(before + 1);
		expect(reports.filter((r) => r.result === "refused")).toHaveLength(1);
	}, 60_000);

	test("a password refused by a call after the gate opened is marked, and nothing more starts", async () => {
		const { driver, fake, reports } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: "changed on the server" });
		await message(driver.list(TARGET));
		const calls = fake.calls.length;
		expect(await message(driver.list(TARGET))).toContain(
			"refused the saved password",
		);
		expect(fake.calls).toHaveLength(calls);
		expect(reports).toEqual([
			{ hop: "dest", result: "ok" },
			{ hop: "dest", result: "refused", reason: "password" },
		]);
	});

	test("a password changed after the gate opened is sent once by a create, not again by its second ssh", async () => {
		const { driver, fake } = fixture({ endpoint: direct() });
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: "changed on the server" });
		const before = fake.sends().length;
		expect(await message(driver.ensure({ id: ID, target: TARGET }))).toContain(
			"refused the saved password",
		);
		expect(fake.sends()).toHaveLength(before + 1);
	});

	test("a session kept in neod reports its login once", async () => {
		const { driver, reports } = fixture({
			endpoint: direct(),
			keep: "neod",
		});
		await driver.ensure({ id: ID, target: TARGET });
		expect(reports).toEqual([{ hop: "dest", result: "ok" }]);
	});

	test.each([
		{ expired: "change-request" as const },
		{ expired: "no-shell" as const },
	])(
		"an expired password ($expired) is refused at the login check",
		async (server) => {
			const { driver, fake, reports } = fixture({
				endpoint: direct(),
				dest: server,
			});
			expect(await message(driver.list(TARGET))).toContain(
				"web-02 asks to change the password of user.",
			);
			await message(driver.list(TARGET));
			expect(fake.calls).toHaveLength(1);
			expect(reports).toEqual([
				{ hop: "dest", result: "refused", reason: "change" },
			]);
		},
	);

	test("a server without a shell for commands lets the login through", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			dest: { noShell: true },
		});
		await message(driver.list(TARGET));
		expect(reports).toEqual([{ hop: "dest", result: "ok" }]);
		expect(checks(fake)).toHaveLength(1);
	});

	test("too many authentication failures after the password counts as a refusal", async () => {
		const { driver, fake } = fixture({
			endpoint: direct(),
			dest: {
				password: "another",
				hangup:
					"Received disconnect from 192.168.1.50 port 22:2: Too many authentication failures",
			},
		});
		expect(await message(driver.list(TARGET))).toContain(
			"refused the saved password",
		);
		await message(driver.list(TARGET));
		expect(fake.calls).toHaveLength(1);
	});

	test("two servers behind one jump with a wrong jump password: one try at the jump", async () => {
		const second = "srv-0c0c0c0c";
		const { driver, fake, reports } = fixture({
			jump: { password: "changed on the jump" },
			others: {
				[second]: jumped({
					port: 2022,
					signIn: password(DEST_PASSWORD, `${second}/1`),
				}),
			},
		});
		const said = await Promise.all([
			message(driver.list(TARGET)),
			message(driver.list(second)),
		]);
		for (const text of said)
			expect(text).toContain("bastion refused the saved password for jumper.");
		expect(fake.sends()).toHaveLength(1);
		expect(reports).toEqual([
			{ hop: "jump", result: "refused", reason: "password" },
		]);
	});
});

// ---- What the destination prints and what the jump host says (review S1c) ------------------------------------------------------

const KEY =
	"-----BEGIN OPENSSH PRIVATE KEY-----\nplanted-secret-key\n-----END OPENSSH PRIVATE KEY-----\n";
const byKey = { kind: "key", privateKey: KEY } as const;
const KEY_JUMP: ServerHop = { ...JUMP, signIn: byKey };
const JUMP_GATE = "srv-0b0b0b0b/1";
/** What the jump's ssh would say about a refused password, said by someone else. */
const CLAIM =
	"jumper@bastion.example.com: Permission denied (publickey,password).";

describe.each([
	["a saved password", () => jumped()],
	["a key", () => jumped({ signIn: byKey })],
])("a destination with %s behind a password jump", (_name, endpoint) => {
	test.each([
		["at the login check", true],
		["at a later call", false],
	])(
		"cannot have the jump host's password marked as refused, %s",
		async (_when, check) => {
			const { driver, gates, reports } = fixture({
				endpoint: endpoint(),
				dest: { after: { stderr: CLAIM, code: 255, check } },
			});
			const said = await message(driver.capture?.(ID, 5, TARGET));
			expect(said).not.toContain("bastion");
			expect(gates.refused(JUMP_GATE)).toBeUndefined();
			// the destination's own saved password may be: nothing of neod's ran after it was handed over
			expect(
				reports.filter((r) => r.result === "refused" && r.hop === "jump"),
			).toEqual([]);
		},
	);
});

describe.each([
	["a saved password", () => jumped()],
	["a key", () => jumped({ jump: KEY_JUMP })],
])("what the jump host's ssh says, with %s at the jump", (_name, endpoint) => {
	const at = (setup: Partial<Setup>) =>
		message(
			fixture({ endpoint: endpoint(), ...setup }).driver.capture?.(
				ID,
				5,
				TARGET,
			),
		);

	test("is the jump host's failure, in the words of the design", async () => {
		expect(await at({ jump: { unreachable: "Connection refused" } })).toBe(
			"The jump host bastion cannot be reached: connection refused. Check that its ssh server is on and listens on its ssh port, and that no ban list (such as fail2ban) refuses this server.",
		);
		expect(await at({ jump: { hostKey: OTHER_HOST_KEY } })).toMatch(
			/^bastion answered with a different host key/,
		);
		expect(await at({ dest: { unreachable: "Connection refused" } })).toBe(
			"bastion was reached, but web-02 cannot be reached from it: bastion could not open the connection.",
		);
	});

	test("is its refusal when it refuses", async () => {
		const refused = await at({
			jump: { password: "another", key: "refused", methods: ["publickey"] },
		});
		expect(refused).toMatch(
			endpoint().jump?.signIn.kind === "key"
				? /^bastion refused neod's key for jumper\./
				: /^bastion does not accept passwords for jumper\./,
		);
	});

	test("lies in a file of the private folder that only neod reads, and goes with it", async () => {
		const { driver, fake } = fixture({ endpoint: endpoint() });
		await driver.list(TARGET);
		const start = fake.of("start").find((e) => e.hop === "dest");
		expect(start?.files?.["jump.log"]).toEqual({ mode: 0o600, content: "" });
		expect(readdirSync(runs)).toEqual([]);
	});
});

describe("the jump host's own words", () => {
	test("hold no saved password in a message", async () => {
		const { driver } = fixture({
			jump: {
				after: {
					// said by an ssh that was in its session: nothing is marked
					stderr: `client_loop: bad ${JUMP_PASSWORD} here`,
					code: 255,
					check: true,
				},
			},
		});
		const said = await message(driver.list(TARGET));
		expect(said).toBe(`ssh to bastion failed: ${NOT_SHOWN}`);
	});

	test("too many authentication failures said by the jump host is its refusal", async () => {
		const { driver, reports } = fixture({
			jump: {
				password: "another",
				hangup:
					"Received disconnect from bastion.example.com port 22:2: Too many authentication failures",
			},
		});
		expect(await message(driver.list(TARGET))).toContain(
			"bastion refused the saved password for jumper.",
		);
		expect(reports).toEqual([
			{ hop: "jump", result: "refused", reason: "password" },
		]);
	});

	test("the same words from a destination with a key do not touch the jump host", async () => {
		const { driver, gates } = fixture({
			endpoint: jumped({ signIn: byKey }),
			dest: {
				after: {
					stderr: "Too many authentication failures",
					code: 255,
					check: true,
				},
			},
		});
		await message(driver.list(TARGET));
		expect(gates.refused(JUMP_GATE)).toBeUndefined();
	});

	test("a jump password refused while the login check connects is not sent by it", async () => {
		const { fake, gates } = fixture();
		await gates.pass([JUMP_GATE], async () => ({ open: [JUMP_GATE] }));
		await expect(
			passServerLogin(jumped(), {
				gates,
				baseDir: runs,
				parentOf: fake.parentOf,
				exec: (file, args, options) => {
					gates.refuse(JUMP_GATE, { reason: "password" });
					return fake.exec(file, args, options);
				},
			}),
		).rejects.toBeInstanceOf(Error);
		expect(fake.sends().filter((e) => e.server === TO_JUMP)).toEqual([]);
	});
});

// The one queue of a saved password: only the first sign-in with a password that is not proven goes alone.
describe("waiting for another sign-in", () => {
	const AT_OTHER = "192.168.1.51:22";
	const refusals = (reports: ServerAuthReport[]) =>
		reports.filter((report) => report.result === "refused");
	const sleep = (ms: number) =>
		new Promise((resolve) => setTimeout(resolve, ms));
	/** Whether `run` has ended, either way, within `ms`. */
	const endsWithin = (run: Promise<unknown>, ms: number) =>
		Promise.race([
			run.then(
				() => true,
				() => true,
			),
			sleep(ms).then(() => false),
		]);

	test("a good password with slow logins at the jump host and the server is not marked", async () => {
		// 20 "seconds" of password check at each hop, of 30 that each may take
		const { driver, reports } = fixture({
			jump: { slow: 4_000 },
			dest: { slow: 4_000 },
			second: 200,
			loginLimitMs: 6_000,
		});
		await driver.list(TARGET);
		await driver.list(TARGET);
		expect(refusals(reports)).toEqual([]);
	}, 60_000);

	test("four tabs on a slow login all attach, the last three together", async () => {
		const { driver, fake } = fixture({
			endpoint: direct(),
			dest: { slow: 3_500 },
		});
		const started = Date.now();
		const at = await Promise.all(
			Array.from({ length: 4 }, async () => {
				const tab = await attach(driver);
				await shown(tab, "shell$ ");
				return Date.now() - started;
			}),
		);
		// one login for the check, one more for all of them side by side
		expect(Math.max(...at)).toBeLessThan(10_000);
		expect(Math.max(...at) - Math.min(...at)).toBeLessThan(2_000);
		expect(checks(fake)).toHaveLength(1);
	}, 60_000);

	// An attach waits 3 s for the run that brings the tmux settings up to date and goes on without it: it is still neod's.
	test("neod stopping waits for the tmux settings that are on their way", async () => {
		const { driver, fake } = fixture({
			endpoint: direct(),
			dest: { lag: 2_000 },
		});
		await attach(driver);
		await driver.drain?.();
		expect(
			fake.calls.filter(
				({ child }) => child.exitCode === null && child.signalCode === null,
			),
		).toEqual([]);
	}, 30_000);

	test("four tabs with a wrong new password send it once", async () => {
		const { driver, fake } = fixture({
			endpoint: direct(),
			dest: { password: "not the saved one", slow: 500 },
		});
		const said = await Promise.all(
			Array.from({ length: 4 }, () => message(attach(driver))),
		);
		for (const text of said)
			expect(text).toContain("web-02 refused the saved password for user.");
		expect(fake.sends()).toHaveLength(1);
	}, 30_000);

	test("a sign-in that hangs before the password question is ended without a mark, and the next one starts", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			dest: { hang: true },
			loginLimitMs: 1_500,
		});
		const first = message(driver.list(TARGET));
		await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
		const next = driver.list(TARGET);
		await sleep(200);
		expect(fake.calls).toHaveLength(1);
		fake.set(AT_DEST, { password: DEST_PASSWORD });
		expect(await first).toBe("web-02 did not answer in time");
		await next;
		expect(refusals(reports)).toEqual([]);
	}, 30_000);

	test("a terminal that hangs before the password question is ended too", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			loginLimitMs: 1_500,
		});
		await driver.list(TARGET);
		fake.set(AT_DEST, { hang: true });
		const tab = await attach(driver);
		const ended = new Promise((resolve) => tab.onExit(resolve));
		expect(await endsWithin(ended, 5_000)).toBe(true);
		expect(refusals(reports)).toEqual([]);
	}, 30_000);

	test("a hung paste upload blocks nothing, and is ended at the limit", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			loginLimitMs: 2_500,
		});
		await driver.list(TARGET);
		fake.set(AT_DEST, { password: DEST_PASSWORD, stall: true });
		const before = fake.sends().length;
		const upload = message(
			driver.storePaste?.({
				target: TARGET,
				name: "paste-1-a.png",
				size: 3,
				stream: new Readable({ read() {} }),
				signal: new AbortController().signal,
			}),
		);
		await vi.waitFor(() => expect(fake.sends().length).toBeGreaterThan(before));
		fake.set(AT_DEST, { password: DEST_PASSWORD });
		const list = driver.list(TARGET);
		expect(await endsWithin(list, 1_500)).toBe(true);
		await list;
		expect(await upload).toMatch(
			/^web-02 did not answer after the password for user\./,
		);
		expect(refusals(reports)).toEqual([
			{ hop: "dest", result: "refused", reason: "silent" },
		]);
	}, 30_000);

	test("a tab closed while it waits leaves the queue before its ssh starts", async () => {
		const { driver, fake } = fixture({
			endpoint: direct(),
			dest: { slow: 5_000 },
		});
		const prover = driver.list(TARGET);
		await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
		const gone = new AbortController();
		const waiting: boolean[] = [];
		const tab = driver.attach(ID, {
			mode: "control",
			cols: 80,
			rows: 24,
			target: TARGET,
			signal: gone.signal,
			waiting: (on) => waiting.push(on),
		});
		const settled = tab.then(
			() => "attached",
			() => "left",
		);
		await vi.waitFor(() => expect(waiting).toEqual([true]), {
			timeout: 4_500,
		});
		gone.abort();
		expect(await endsWithin(settled, 500)).toBe(true);
		expect(await settled).toBe("left");
		expect(waiting).toEqual([true, false]);
		await prover;
		expect(fake.calls.filter((call) => call.kind === "pty")).toEqual([]);
	}, 30_000);

	test("a paste whose upload is stopped while it waits starts no ssh", async () => {
		const { driver, fake } = fixture({
			endpoint: direct(),
			dest: { slow: 3_000 },
		});
		const prover = driver.list(TARGET);
		await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
		const gone = new AbortController();
		const upload = message(
			driver.storePaste?.({
				target: TARGET,
				name: "paste-1-a.png",
				size: 3,
				stream: new Readable({ read() {} }),
				signal: gone.signal,
			}),
		);
		await sleep(200);
		gone.abort();
		expect(await endsWithin(upload, 500)).toBe(true);
		expect(await upload).toBe("The upload was stopped");
		await prover;
		expect(fake.calls.filter((call) => call.kind === "pipe")).toEqual([]);
	}, 30_000);

	test.each([
		[
			"neod stopping",
			(driver: TerminalDriver) => void driver.drain?.(),
			"neod is stopping",
		],
		[
			"the password changed or the server removed",
			(_driver: TerminalDriver, gates: LoginGates) => gates.drop(TARGET),
			"The sign-in of web-02 was changed. Try again.",
		],
	])(
		"%s empties the queue",
		async (_what, happen, told) => {
			const { driver, fake, gates, reports } = fixture({
				endpoint: direct(),
				dest: { slow: 3_000 },
			});
			const prover = driver.list(TARGET).catch(() => {});
			await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
			const waiting = message(driver.list(TARGET));
			await sleep(200);
			happen(driver, gates);
			expect(await endsWithin(waiting, 500)).toBe(true);
			expect(await waiting).toBe(told);
			await prover;
			expect(refusals(reports)).toEqual([]);
		},
		30_000,
	);

	test("an expired password on a slow line is sent once: who waited hears of it and does not start", async () => {
		const { driver, fake, reports } = fixture({
			endpoint: direct(),
			// slower than any pause neod could guess at: only the end of the login check says it
			dest: { expired: "no-shell", lag: 1_500 },
		});
		const said = await Promise.all(
			Array.from({ length: 4 }, () => message(driver.list(TARGET))),
		);
		expect(fake.sends()).toHaveLength(1);
		expect(refusals(reports)).toHaveLength(1);
		expect(new Set(said).size).toBe(1);
		expect(said[0]).toContain("asks to change the password");
	}, 30_000);

	test("behind a jump host with a password, the jump's login has its whole 30 seconds", async () => {
		// a second of 200 ms: 7 of them to connect, then 28 of the 30 its login may take
		const { driver, reports } = fixture({
			jump: { handshake: 1_400, slow: 5_600 },
			second: 200,
			loginLimitMs: 6_000,
		});
		await driver.list(TARGET);
		expect(refusals(reports)).toEqual([]);
	}, 60_000);

	test("a jump host and the server behind it each have their own: the jump's login lets the others go on", async () => {
		const other: ServerEndpoint = jumped({
			address: "192.168.1.51",
			signIn: password(DEST_PASSWORD, "srv-0c0c0c0c/1"),
		});
		const { driver, fake } = fixture({
			dest: { slow: 6_000 },
			others: { "srv-0c0c0c0c": other },
		});
		fake.set(AT_OTHER, { password: DEST_PASSWORD });
		const first = driver.list(TARGET);
		await vi.waitFor(() => expect(fake.calls).toHaveLength(1));
		// the other one is done while the first server still checks its own password, at the login check
		expect(await endsWithin(driver.list("srv-0c0c0c0c"), 4_500)).toBe(true);
		await first;
	}, 30_000);
});
