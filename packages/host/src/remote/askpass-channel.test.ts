import { spawn } from "node:child_process";
import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer } from "node:net";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	DEST_PASSWORD,
	type FakeServer,
	fakeSsh,
	HOST_KEY,
	JUMP_PASSWORD,
	leaks,
	procParent,
} from "./__fixtures__/askpass-harness.test.support.js";
import {
	ASKPASS_PROGRAM,
	askpassEnv,
	type ChannelOutcome,
	openAskpassChannel,
	parentFromStat,
	procParentOf,
} from "./askpass-channel.js";

// The one-time channel between neod and the askpass (design D5b): the real askpass program, its main and the real channel, with
// only ssh a stand-in (`fake-ssh-askpass.mjs`).

const DEST = { address: "192.168.1.50", port: 22, user: "user" };
const JUMP = { address: "bastion.example.com", port: 22, user: "jumper" };
const AT_DEST = "192.168.1.50:22";
const AT_JUMP = "bastion.example.com:22";

// a unix socket path is short, so the folder is made in /tmp and not in the (long) temp folder of a Mac
let dir: string;
beforeEach(() => {
	dir = mkdtempSync("/tmp/neo-askpass-test-");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The destination's line for a jump, as neod writes it. */
const throughJump = (folder: string) =>
	`ProxyCommand ssh -E ${join(folder, "jump.log")} -F ${join(folder, "config")} -W '[%h]:%p' neo-jump`;

/** A config with two password hop blocks as neod writes them (the parts the fake reads). */
function configFolder(jump: boolean): string {
	const folder = mkdtempSync(join(dir, "neo-srv-"));
	chmodSync(folder, 0o700);
	const block = (alias: string, place: typeof DEST, proxy: string) =>
		[
			`Host ${alias}`,
			`  HostName ${place.address}`,
			`  Port ${place.port}`,
			`  User ${place.user}`,
			`  UserKnownHostsFile ${join(folder, `${alias}.known_hosts`)}`,
			`  ${proxy}`,
			"  BatchMode no",
			"  PubkeyAuthentication no",
			"  IdentityFile none",
			"  PasswordAuthentication yes",
			"  KbdInteractiveAuthentication yes",
			"  PreferredAuthentications password,keyboard-interactive",
			"  NumberOfPasswordPrompts 1",
			"  StrictHostKeyChecking yes",
		].join("\n");
	for (const [alias, place] of [
		["neo-dest", DEST],
		["neo-jump", JUMP],
	] as const)
		writeFileSync(
			join(folder, `${alias}.known_hosts`),
			`${place.address} ${HOST_KEY}\n`,
			{ mode: 0o600 },
		);
	writeFileSync(
		join(folder, "config"),
		`${jump ? `${block("neo-jump", JUMP, "ProxyJump none")}\n` : ""}${block("neo-dest", DEST, jump ? throughJump(folder) : "ProxyJump none")}\n`,
		{ mode: 0o600 },
	);
	return folder;
}

interface Run {
	servers?: Record<string, FakeServer>;
	jump?: boolean;
	/** The saved passwords of the channel; missing: that hop has none. */
	dest?: (() => string | null) | null;
	jumpPassword?: (() => string | null) | null;
	parentOf?: (pid: number) => number | null;
}

/** One `ssh` with the channel open, as neod runs it; resolves when ssh is gone. */
async function run(options: Run = {}) {
	// a log of its own for every run
	const fake = fakeSsh(mkdtempSync(join(dir, "f-")), {
		[AT_DEST]: { password: DEST_PASSWORD },
		[AT_JUMP]: { password: JUMP_PASSWORD },
		...options.servers,
	});
	const folder = configFolder(options.jump ?? false);
	const dest = options.dest === undefined ? () => DEST_PASSWORD : options.dest;
	const jump =
		options.jumpPassword === undefined
			? () => JUMP_PASSWORD
			: options.jumpPassword;
	let pid: number | undefined;
	let kill = () => {};
	let killed = 0;
	const channel = await openAskpassChannel({
		dir: folder,
		hops: {
			...(dest ? { dest: { place: DEST, password: dest } } : {}),
			...(jump && options.jump
				? { jump: { place: JUMP, password: jump } }
				: {}),
		},
		sshPid: () => pid,
		parentOf: options.parentOf ?? procParent,
		kill: () => {
			killed += 1;
			kill();
		},
	});
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		TERM: "xterm-256color",
		...askpassEnv(channel.socketPath),
	};
	const result = await fake.exec(
		"ssh",
		["-F", join(folder, "config"), "-T", "--", "neo-dest", "true"],
		{
			env,
			started: (started, end) => {
				pid = started;
				kill = end;
			},
		},
	);
	return { fake, folder, channel, env, result, killed: () => killed };
}

const sent = (fake: ReturnType<typeof fakeSsh>) =>
	fake.sends().map((e) => [e.hop, e.method, e.answers]);

describe("the channel answers each hop with its own password, once", () => {
	test("the destination", async () => {
		const { fake, channel, result, killed } = await run();
		expect(result.code).toBe(0);
		expect(sent(fake)).toEqual([["dest", "password", [DEST_PASSWORD]]]);
		expect(channel.outcome()).toEqual<ChannelOutcome>({
			dest: "answered",
			jump: "not-asked",
		});
		expect(killed()).toBe(0);
		channel.close();
	});

	test("the jump and the destination, two passwords", async () => {
		const { fake, channel, result } = await run({ jump: true });
		expect(result.code).toBe(0);
		expect(sent(fake)).toEqual([
			["jump", "password", [JUMP_PASSWORD]],
			["dest", "password", [DEST_PASSWORD]],
		]);
		expect(channel.outcome()).toEqual({ dest: "answered", jump: "answered" });
		channel.close();
	});

	test("a jump that shows the destination's prompt gets nothing: its own password is not sent, the destination's never", async () => {
		const { fake, channel, result } = await run({
			jump: true,
			servers: {
				[AT_JUMP]: {
					methods: ["keyboard-interactive"],
					password: JUMP_PASSWORD,
					kbdint: [["user@192.168.1.50's password: "]],
				},
			},
		});
		expect(result.code).not.toBe(0);
		expect(sent(fake)).toEqual([]);
		expect(channel.outcome()).toEqual({
			dest: "not-asked",
			jump: {
				refused: "other",
				question: "user@192.168.1.50's password:",
			},
		});
		channel.close();
	});

	test("a jump with no saved password gets none, whatever it asks", async () => {
		const { fake, channel } = await run({ jump: true, jumpPassword: null });
		expect(sent(fake)).toEqual([]);
		expect(channel.outcome().jump).toEqual({ refused: "other" });
		expect(channel.outcome().dest).toBe("not-asked");
		channel.close();
	});
});

type Refused = [
	string,
	FakeServer,
	ChannelOutcome["dest"],
	/** What the server got before the refusal. */
	unknown[],
];

const refusals = (password: string): Refused[] => {
	const kbdint = (
		rounds: string[][],
		more: Partial<FakeServer> = {},
	): FakeServer => ({
		methods: ["keyboard-interactive"],
		password,
		kbdint: rounds,
		...more,
	});
	const once = [["keyboard-interactive", [password]]];
	return [
		[
			"two password prompts in one request",
			kbdint([["Password: ", "Password: "]]),
			{ refused: "password" },
			[],
		],
		[
			"a code in the same request",
			kbdint([["Password: ", "Verification code: "]]),
			{ refused: "otp" },
			[],
		],
		[
			"a code at once",
			kbdint([["Verification code: "]]),
			{ refused: "otp" },
			[],
		],
		[
			"a code after the password",
			kbdint([["Password: "], ["Verification code: "]]),
			{ refused: "otp" },
			once,
		],
		[
			"the current password",
			kbdint([["Current password: "]]),
			{ refused: "change" },
			[],
		],
		[
			"a change the server asks for after the password",
			{
				methods: ["password"],
				password,
				expired: "change-request",
			},
			{ refused: "change" },
			[["password", [password]]],
		],
		[
			"another question",
			kbdint([["Favourite colour? "]]),
			{ refused: "other", question: "Favourite colour?" },
			[],
		],
		[
			"the password refused, then asked again through keyboard-interactive",
			{
				methods: ["password", "keyboard-interactive"],
				password: "another one",
			},
			{ refused: "password" },
			[["password", [password]]],
		],
	];
};

describe("everything else is refused, and nothing is sent, not even an empty answer", () => {
	test.each(refusals(DEST_PASSWORD))(
		"the destination: %s",
		async (_name, server, outcome, before) => {
			const { fake, channel, result, killed } = await run({
				servers: { [AT_DEST]: server },
			});
			expect(channel.outcome().dest).toEqual(outcome);
			expect(sent(fake)).toEqual(
				before.map((entry) => ["dest", ...(entry as unknown[])]),
			);
			// ssh was ended before it could go on
			expect(result.code).toBe(-1);
			await expect.poll(killed).toBe(1);
			channel.close();
		},
	);

	test.each(refusals(JUMP_PASSWORD))(
		"the jump: %s",
		async (_name, server, outcome, before) => {
			const { fake, channel, result } = await run({
				jump: true,
				servers: { [AT_JUMP]: server },
			});
			expect(channel.outcome()).toEqual({ dest: "not-asked", jump: outcome });
			expect(sent(fake)).toEqual(
				before.map((entry) => ["jump", ...(entry as unknown[])]),
			);
			expect(result.code).not.toBe(0);
			channel.close();
		},
	);

	test.each(["dest", "jump"] as const)(
		"a password that is not there any more (%s)",
		async (hop) => {
			const { fake, channel, result } = await run({
				jump: true,
				...(hop === "dest"
					? { dest: () => null }
					: { jumpPassword: () => null }),
			});
			expect(channel.outcome()[hop]).toBe("sign-in-changed");
			expect(sent(fake).filter(([h]) => h === hop)).toEqual([]);
			expect(result.code).not.toBe(0);
			channel.close();
		},
	);

	test("a password that ssh would cut is not handed out", async () => {
		for (const bad of ["two\nlines", "p".repeat(1024), "", "nul\0"]) {
			const { fake, channel } = await run({ dest: () => bad });
			expect(sent(fake)).toEqual([]);
			expect(channel.outcome().dest).toBe("sign-in-changed");
			channel.close();
		}
	});

	test("a question that shows the password back is not repeated", async () => {
		const { channel } = await run({
			servers: {
				[AT_DEST]: {
					methods: ["keyboard-interactive"],
					password: DEST_PASSWORD,
					kbdint: [[`you said ${DEST_PASSWORD}, right? `]],
				},
			},
		});
		expect(channel.outcome().dest).toEqual({ refused: "other" });
		channel.close();
	});

	test.each(["dest", "jump"] as const)(
		"neod closes the channel while the askpass of the %s waits: nothing is sent",
		async (hop) => {
			let channel: { close(): void } | undefined;
			const fake = fakeSsh(dir, {
				[AT_DEST]: { password: DEST_PASSWORD },
				[AT_JUMP]: { password: JUMP_PASSWORD },
			});
			const folder = configFolder(hop === "jump");
			let pid: number | undefined;
			const opened = await openAskpassChannel({
				dir: folder,
				hops: {
					dest: { place: DEST, password: () => DEST_PASSWORD },
					jump: { place: JUMP, password: () => JUMP_PASSWORD },
				},
				sshPid: () => pid,
				// the request is here, the askpass waits for the answer: now neod goes away
				parentOf: (child) => {
					channel?.close();
					return procParent(child);
				},
				kill: () => {},
			});
			channel = opened;
			const result = await fake.exec(
				"ssh",
				["-F", join(folder, "config"), "-T", "--", "neo-dest", "true"],
				{
					env: {
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						TERM: "xterm-256color",
						...askpassEnv(opened.socketPath),
					},
					started: (started) => {
						pid = started;
					},
				},
			);
			expect(fake.asks()).toHaveLength(1);
			expect(sent(fake)).toEqual([]);
			expect(result.code).not.toBe(0);
		},
	);
});

/**
 * The askpass program started by a shell of its own, which is the "ssh" it may end. Never start it straight from the test: it
 * ends its parent.
 */
function askUnderShell(
	env: Record<string, string>,
	prompt = "user@192.168.1.50's password: ",
): Promise<{ signal: NodeJS.Signals | null; stdout: string }> {
	return new Promise((resolve) => {
		const shell = spawn(
			"/bin/sh",
			["-c", '"$0" "$1"; echo " survived"', ASKPASS_PROGRAM, prompt],
			{ env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env } },
		);
		let stdout = "";
		shell.stdout.on("data", (chunk) => {
			stdout += chunk;
		});
		shell.once("close", (_code, signal) => resolve({ signal, stdout }));
	});
}

describe("the askpass program ends the program that asked when it gets no answer", () => {
	const env = (socket: string) => ({
		...askpassEnv(socket),
	});

	test("no socket (neod is gone)", async () => {
		await expect(askUnderShell(env(join(dir, "gone.sock")))).resolves.toEqual({
			signal: "SIGKILL",
			stdout: "",
		});
	});

	test.each([null, "not json\n", "{}\n"])(
		"a socket that closes without an answer, or answers %j",
		async (answer) => {
			const socket = join(dir, "s.sock");
			const server = createServer((c) =>
				answer === null ? c.destroy() : c.end(answer),
			);
			await new Promise<void>((resolve) => server.listen(socket, resolve));
			await expect(askUnderShell(env(socket))).resolves.toEqual({
				signal: "SIGKILL",
				stdout: "",
			});
			server.close();
		},
		8000,
	);

	test("a socket that stays silent for 10 s", async () => {
		const socket = join(dir, "s.sock");
		const server = createServer(() => {});
		await new Promise<void>((resolve) => server.listen(socket, resolve));
		const started = Date.now();
		await expect(askUnderShell(env(socket))).resolves.toEqual({
			signal: "SIGKILL",
			stdout: "",
		});
		expect(Date.now() - started).toBeGreaterThanOrEqual(9000);
		server.close();
	}, 30_000);

	test("a program that cannot be started", async () => {
		const broken: Record<string, string>[] = [
			{ NEO_ASKPASS_NODE: join(dir, "no-node") },
			{ NEO_ASKPASS_MAIN: join(dir, "no-main.js") },
		];
		for (const change of broken)
			await expect(
				askUnderShell({ ...env(join(dir, "s.sock")), ...change }),
			).resolves.toEqual({ signal: "SIGKILL", stdout: "" });
	});

	test("an answer is written as it is, and the program that asked lives", async () => {
		const socket = join(dir, "s.sock");
		const server = createServer((c) =>
			c.once("data", () => c.end(`${JSON.stringify({ answer: "a b" })}\n`)),
		);
		await new Promise<void>((resolve) => server.listen(socket, resolve));
		await expect(askUnderShell(env(socket))).resolves.toEqual({
			signal: null,
			stdout: "a b survived\n",
		});
		server.close();
	});
});

/** A request written to the socket by hand: what the channel believes about who asks. */
function request(socket: string, body: unknown): Promise<string> {
	return new Promise((resolve) => {
		const client = connect(socket, () =>
			client.write(`${JSON.stringify(body)}\n`),
		);
		let received = "";
		client.on("data", (chunk) => {
			received += chunk;
		});
		client.on("error", () => resolve(received));
		client.on("close", () => resolve(received));
	});
}

describe("who asks is told by the process tree", () => {
	/** ssh is 100; 200 is its askpass, 300 its jump's ssh with askpass 400; 500 is a stranger. */
	const tree: Record<number, number> = {
		200: 100,
		300: 100,
		400: 300,
		500: 7,
		600: 500,
	};
	const open = () =>
		openAskpassChannel({
			dir,
			hops: {
				dest: { place: DEST, password: () => DEST_PASSWORD },
				jump: { place: JUMP, password: () => JUMP_PASSWORD },
			},
			sshPid: () => 100,
			parentOf: (pid) => tree[pid] ?? null,
			kill: () => {},
		});
	const own = "user@192.168.1.50's password: ";
	const jumps = "jumper@bastion.example.com's password: ";

	test("the askpass of ssh is the destination, of ssh's child the jump", async () => {
		const channel = await open();
		await expect(
			request(channel.socketPath, { prompt: own, pid: 200, ppid: 100 }),
		).resolves.toBe(`{"answer":"${DEST_PASSWORD}"}\n`);
		await expect(
			request(channel.socketPath, { prompt: jumps, pid: 400, ppid: 300 }),
		).resolves.toBe(`{"answer":"${JUMP_PASSWORD}"}\n`);
		channel.close();
	});

	test("the prompt picks no password: the jump with the destination's prompt, and the other way round, get nothing", async () => {
		const channel = await open();
		for (const body of [
			{ prompt: own, pid: 400, ppid: 300 },
			{ prompt: jumps, pid: 200, ppid: 100 },
		])
			await expect(request(channel.socketPath, body)).resolves.toBe(
				'{"refused":true}\n',
			);
		channel.close();
	});

	test("anyone else gets nothing", async () => {
		const channel = await open();
		for (const body of [
			// a process outside the tree, and its child
			{ prompt: own, pid: 500, ppid: 7 },
			{ prompt: own, pid: 600, ppid: 500 },
			// names a parent it has not
			{ prompt: own, pid: 500, ppid: 100 },
			{ prompt: own, pid: 900, ppid: 100 },
			// a great-grandchild
			{ prompt: jumps, pid: 700, ppid: 400 },
			{ prompt: own, pid: 200 },
			{ pid: 200, ppid: 100 },
			{ prompt: own, pid: "200", ppid: 100 },
			"nonsense",
		])
			await expect(request(channel.socketPath, body)).resolves.toBe(
				'{"refused":true}\n',
			);
		expect(channel.outcome()).toEqual({ dest: "not-asked", jump: "not-asked" });
		channel.close();
	});

	test("an ssh that has no process id yet is nobody's parent", async () => {
		const channel = await openAskpassChannel({
			dir,
			hops: { dest: { place: DEST, password: () => DEST_PASSWORD } },
			sshPid: () => undefined,
			parentOf: () => null,
			kill: () => {},
		});
		await expect(
			request(channel.socketPath, { prompt: own, pid: 200, ppid: 100 }),
		).resolves.toBe('{"refused":true}\n');
		channel.close();
	});

	test("the second question of a hop is not answered, and scrub takes the answered password out of a text", async () => {
		const channel = await open();
		const body = { prompt: own, pid: 200, ppid: 100 };
		await request(channel.socketPath, body);
		expect(channel.scrub(`x ${DEST_PASSWORD} y ${JUMP_PASSWORD}`)).toBe(
			`x *** y ${JUMP_PASSWORD}`,
		);
		await expect(request(channel.socketPath, body)).resolves.toBe(
			'{"refused":true}\n',
		);
		expect(channel.outcome().dest).toEqual({ refused: "password" });
		channel.close();
	});

	test("the socket is gone after close", async () => {
		const channel = await open();
		expect(existsSync(channel.socketPath)).toBe(true);
		channel.close();
		expect(existsSync(channel.socketPath)).toBe(false);
		await expect(
			request(channel.socketPath, { prompt: own, pid: 200, ppid: 100 }),
		).resolves.toBe("");
	});

	test("a socket path too long for the system is refused, not cut", async () => {
		await expect(
			openAskpassChannel({
				dir: join(dir, "x".repeat(120)),
				hops: {},
				sshPid: () => 1,
				parentOf: () => null,
				kill: () => {},
			}),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});

describe("the parent of a process, as /proc tells it", () => {
	test("the field after the program's name, whatever the name holds", () => {
		expect(parentFromStat("200 (ssh) S 100 200 200 0 -1")).toBe(100);
		expect(parentFromStat("200 (a) b ) (c) S 100 200")).toBe(100);
		expect(parentFromStat("200 (ssh) S 0 200")).toBeNull();
		expect(parentFromStat("")).toBeNull();
		expect(procParentOf(2 ** 30)).toBeNull();
	});
});

describe("what the files and the environment hold", () => {
	test("passwords arrive byte for byte", async () => {
		for (const password of [
			"  spaces at both ends  ",
			"q\"uo'tes and `ticks`",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: a password that looks like shell
			"$HOME ${x} $(id)",
			"back\\slash\\n",
			"ümläuts-€",
			"y".repeat(1023),
		]) {
			const { fake, channel, result } = await run({
				dest: () => password,
				servers: { [AT_DEST]: { password } },
			});
			expect(result.code).toBe(0);
			expect(sent(fake)).toEqual([["dest", "password", [password]]]);
			channel.close();
		}
	});

	test("the askpass program is executable, outside the private folder, and no file in the folder is", async () => {
		const { fake, folder, channel, env } = await run({ jump: true });
		accessSync(ASKPASS_PROGRAM, constants.X_OK);
		expect(env.SSH_ASKPASS).toBe(ASKPASS_PROGRAM);
		expect(relative(folder, ASKPASS_PROGRAM).startsWith("..")).toBe(true);
		expect(env.SSH_ASKPASS_REQUIRE).toBe("force");
		for (const ask of fake.asks())
			for (const [name, file] of Object.entries(ask.files ?? {}))
				expect([name, file.mode & 0o111]).toEqual([name, 0]);
		for (const name of readdirSync(folder))
			if (name !== "askpass.sock")
				expect(statSync(join(folder, name)).mode & 0o111).toBe(0);
		channel.close();
	});

	test("the passwords are only in the answer to their own hop", async () => {
		const { fake, channel, env, result, folder } = await run({ jump: true });
		expect(sent(fake)).toHaveLength(2);
		const started = fake.of("start");
		expect(
			leaks({
				env,
				argv: fake.calls.map((c) => c.args),
				started,
				asks: fake.asks(),
				stdout: result.stdout,
				stderr: result.stderr,
				folder: readdirSync(folder),
			}),
		).toEqual([]);
		for (const send of fake.sends()) {
			const other = send.hop === "dest" ? JUMP_PASSWORD : DEST_PASSWORD;
			expect(leaks({ send: send.answers }, [other])).toEqual([]);
		}
		channel.close();
	});
});
