import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CHECK_SCRIPT } from "./events-socket.js";
import { getentStub } from "./plugin/getent-stub.js";
import {
	followListener,
	LISTENER_LIMITS,
	LISTENER_SCRIPT,
	type ListenerProcess,
	listenerArgs,
} from "./server-listener.js";

// The listener is run for real, by this computer's sh and perl, against the real hook scripts.

const hooks = join(dirname(fileURLToPath(import.meta.url)), "plugin", "hooks");
const has = (command: string) =>
	spawnSync("/bin/sh", ["-c", `command -v ${command}`]).status === 0;
const SID = "11111111-1111-4111-8111-111111111111";
const EVENT = {
	hook_event_name: "PermissionRequest",
	session_id: SID,
	cwd: "/home/user/proj",
};

let home: string;
let state: string;
let socket: string;
const running: Array<ReturnType<typeof spawn>> = [];

beforeEach(() => {
	// short: a unix socket path has about 100 bytes
	home = mkdtempSync("/tmp/cs-");
	state = join(home, ".local/state/neo/claude");
	socket = join(state, "events.sock");
});
afterEach(() => {
	for (const child of running.splice(0)) child.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
});

const env = () => ({
	PATH: `${getentStub(home, home)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
	HOME: home,
});

/** The listener as the driver would run it on a server, with neod's side by hand. */
function listener(idle = 30) {
	const args = listenerArgs({ ...LISTENER_LIMITS, idleSeconds: idle });
	const child = spawn(
		"/bin/sh",
		["-c", LISTENER_SCRIPT, "neo-script", ...args],
		{ env: env(), stdio: ["pipe", "pipe", "pipe"] },
	);
	running.push(child);
	const lines: string[] = [];
	let buffer = "";
	child.stdout.on("data", (chunk: Buffer) => {
		buffer += chunk.toString("utf8");
		for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
			lines.push(buffer.slice(0, at));
			buffer = buffer.slice(at + 1);
		}
	});
	const closed = new Promise<number | null>((done) =>
		child.once("close", (code) => done(code)),
	);
	return { child, lines, closed };
}

async function until(check: () => boolean, ms = 8_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("did not happen in time");
		await new Promise((done) => setTimeout(done, 20));
	}
}

async function ready(idle?: number) {
	const running = listener(idle);
	await until(() => running.lines.includes("ready"));
	return running;
}

/** One connection as a hook makes it; `answer` is all it got until the listener closed. */
function client(send: string): { socket: Socket; answer: Promise<string> } {
	const connection = connect(socket);
	let got = "";
	const answer = new Promise<string>((done) => {
		connection.on("data", (chunk) => {
			got += chunk.toString("utf8");
		});
		connection.on("error", () => done(got));
		connection.on("close", () => done(got));
	});
	connection.on("connect", () => connection.write(send));
	return { socket: connection, answer };
}

const numbered = (line: string) => {
	const [, n = "", text = ""] = /^e (\d+) (.*)$/.exec(line) ?? [];
	return { n, text };
};

describe.skipIf(!has("perl"))("the listener on a saved server", () => {
	it("owns a private socket, passes a line on and answers ok only after neod said so", async () => {
		const { child, lines } = await ready();
		expect(statSync(state).mode & 0o777).toBe(0o700);
		expect(statSync(socket).mode & 0o777).toBe(0o600);
		const hook = client('{"a":1}\n');
		let answered = false;
		void hook.answer.then(() => {
			answered = true;
		});
		await until(() => lines.length > 1);
		const { n, text } = numbered(lines[1] ?? "");
		expect(text).toBe('{"a":1}');
		await new Promise((done) => setTimeout(done, 100));
		expect(answered).toBe(false);
		child.stdin.write(`a ${n} ok\n`);
		expect(await hook.answer).toBe("ok\n");
	});

	it("says no when neod did not take the line, and nothing when neod says nothing", async () => {
		const { child, lines } = await ready();
		const refused = client("one\n");
		await until(() => lines.length > 1);
		child.stdin.write(`a ${numbered(lines[1] ?? "").n} no\n`);
		expect(await refused.answer).toBe("no\n");
		const unanswered = client("two\n");
		expect(await unanswered.answer).toBe("");
		// an answer that comes after the connection was given up is nobody's
		child.stdin.write(`a ${numbered(lines[2] ?? "").n} ok\n`);
		const after = client("three\n");
		await until(() => lines.length > 3);
		child.stdin.write(`a ${numbered(lines[3] ?? "").n} ok\n`);
		expect(await after.answer).toBe("ok\n");
	}, 15_000);

	it("gives two hooks at once their own answers", async () => {
		const { child, lines } = await ready();
		const first = client("first\n");
		const second = client("second\n");
		await until(() => lines.length > 2);
		const passed = lines.slice(1).map(numbered);
		expect(new Set(passed.map((p) => p.n)).size).toBe(2);
		const of = (text: string) => passed.find((p) => p.text === text)?.n;
		child.stdin.write(`a ${of("second")} ok\n`);
		child.stdin.write(`a ${of("first")} no\n`);
		expect(await second.answer).toBe("ok\n");
		expect(await first.answer).toBe("no\n");
	});

	it("cuts a line that is too long and a connection that is too slow, passing neither on", async () => {
		const { lines } = await ready();
		expect(await client(`${"x".repeat(9000)}\n`).answer).toBe("");
		expect(await client("x".repeat(9000)).answer).toBe("");
		const started = Date.now();
		expect(await client("no newline").answer).toBe("");
		expect(Date.now() - started).toBeLessThan(6_000);
		expect(lines).toEqual(["ready"]);
	}, 15_000);

	it("takes no more than 32 connections at once", async () => {
		await ready();
		const many = Array.from({ length: 40 }, () => client(""));
		const started = Date.now();
		const early = await Promise.all(
			many.map((c) =>
				Promise.race([
					c.answer.then(() => Date.now() - started < 500),
					new Promise<boolean>((done) => setTimeout(() => done(false), 500)),
				]),
			),
		);
		expect(early.filter(Boolean).length).toBeGreaterThanOrEqual(8);
		for (const c of many) c.socket.destroy();
	}, 15_000);

	it("takes over a socket file that a killed listener left", async () => {
		const first = await ready();
		first.child.kill("SIGKILL");
		await first.closed;
		expect(existsSync(socket)).toBe(true);
		const { child, lines } = await ready();
		const hook = client("again\n");
		await until(() => lines.length > 1);
		child.stdin.write(`a ${numbered(lines[1] ?? "").n} ok\n`);
		expect(await hook.answer).toBe("ok\n");
	});

	it("leaves the socket of a listener that still answers alone", async () => {
		const { child, lines } = await ready();
		const second = listener();
		await second.closed;
		expect(second.lines).toEqual(["busy"]);
		const hook = client("still mine\n");
		// the second one's probe connected and closed without a line
		await until(() => lines.some((l) => l.endsWith(" still mine")));
		const found = lines.find((l) => l.endsWith(" still mine")) ?? "";
		child.stdin.write(`a ${numbered(found).n} ok\n`);
		expect(await hook.answer).toBe("ok\n");
	});

	it("ends with its connection and takes its socket with it", async () => {
		const { child, closed } = await ready();
		child.stdin.end();
		expect(await closed).toBe(0);
		expect(existsSync(socket)).toBe(false);
	});

	it("ends by itself when neod falls silent (a connection that died without saying so)", async () => {
		const { child, closed } = await ready(2);
		const beat = setInterval(() => child.stdin.write(".\n"), 500);
		await new Promise((done) => setTimeout(done, 3_500));
		expect(child.exitCode).toBeNull();
		clearInterval(beat);
		expect(await closed).toBe(0);
		expect(existsSync(socket)).toBe(false);
	}, 20_000);
});

/** The same process as the driver's `spawnServerScript` gives it. */
function process_(idle = 30): ListenerProcess {
	const args = listenerArgs({ ...LISTENER_LIMITS, idleSeconds: idle });
	const child = spawn(
		"/bin/sh",
		["-c", LISTENER_SCRIPT, "neo-script", ...args],
		{ env: env(), stdio: ["pipe", "pipe", "pipe"] },
	);
	running.push(child);
	return {
		stdin: child.stdin,
		stdout: child.stdout,
		exited: new Promise((done) =>
			child.once("close", (code) => done({ code, stderr: "" })),
		),
		kill: () => {
			child.stdin.destroy();
			child.kill();
		},
	};
}

function hook(script: string, input: unknown): Promise<string> {
	return new Promise((done) => {
		const child = spawn("/bin/sh", [join(hooks, script)], { env: env() });
		let out = "";
		child.stdout.on("data", (chunk) => {
			out += chunk.toString("utf8");
		});
		child.on("close", () => done(out));
		child.stdin.end(JSON.stringify(input));
	});
}

const spooled = () => {
	try {
		return readFileSync(join(state, "events.jsonl"), "utf8")
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
};

describe.skipIf(!has("perl") || !has("jq"))(
	"the hooks against the listener",
	() => {
		it("delivers an event by the socket, and spools one that neod does not take", async () => {
			const taken: string[] = [];
			let take = true;
			const tunnel = await followListener(process_(), {
				onLine: (line) => {
					taken.push(line);
					return take;
				},
			});
			await hook("neo-event.sh", EVENT);
			expect(taken.map((line) => JSON.parse(line).session)).toEqual([SID]);
			expect(spooled()).toEqual([]);
			take = false;
			await hook("neo-event.sh", EVENT);
			expect(spooled()).toHaveLength(1);
			tunnel.close();
		});

		it("lets the hub's ping check through", async () => {
			const tunnel = await followListener(process_(), { onLine: () => true });
			const check = spawnSync(
				"/bin/sh",
				["-c", CHECK_SCRIPT, "neo-script", "abcdefghijklmnop"],
				{ env: env() },
			);
			// spawnSync holds this process up, so nobody answers: the ping is taken only asynchronously
			expect(check.status).toBe(5);
			const answered = await new Promise<number | null>((done) =>
				spawn(
					"/bin/sh",
					["-c", CHECK_SCRIPT, "neo-script", "abcdefghijklmnop"],
					{
						env: env(),
					},
				).on("close", done),
			);
			expect(answered).toBe(0);
			tunnel.close();
		});

		it("gives the approval hook nothing to decide with when neod takes no requests, even with an arm file", async () => {
			const lines: string[] = [];
			const tunnel = await followListener(process_(), {
				onLine: (line) => {
					lines.push(line);
					return true;
				},
			});
			mkdirSync(join(state, "approve", "arm"), { recursive: true });
			writeFileSync(join(state, "approve", "arm", SID), "");
			const out = await hook("neo-approve.sh", { ...EVENT, tool_name: "Bash" });
			expect(out).toBe("");
			expect(lines).toEqual([]);
			expect(existsSync(join(state, "bridge.sock"))).toBe(false);
			tunnel.close();
		});
	},
);

/** A listener that says whatever a test wants it to say. */
function fake() {
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	let done: (exit: { code: number | null; stderr: string }) => void = () => {};
	let said = "";
	let killed = false;
	stdin.on("data", (chunk) => {
		said += chunk.toString("utf8");
	});
	const child: ListenerProcess = {
		stdin,
		stdout,
		exited: new Promise((resolve) => {
			done = resolve;
		}),
		kill: () => {
			killed = true;
			done({ code: null, stderr: "" });
		},
	};
	return {
		child,
		say: (text: string) => stdout.write(text),
		exit: (failure?: never) =>
			done({ code: 255, stderr: "secret words", ...(failure ?? {}) }),
		said: () => said,
		killed: () => killed,
	};
}

const tick = () => new Promise((done) => setImmediate(done));

describe("neod's end of the listener", () => {
	it("says when the server is busy or the listener did not start, without the server's words", async () => {
		const busy = fake();
		const first = followListener(busy.child, { onLine: () => true });
		busy.say("busy\n");
		await expect(first).rejects.toThrow(/already listens/);
		const broken = fake();
		const second = followListener(broken.child, { onLine: () => true });
		broken.say("perl: command not found\n");
		await expect(second).rejects.toThrow("The listener did not start");
		expect(broken.killed()).toBe(true);
		const gone = fake();
		const third = followListener(gone.child, { onLine: () => true });
		gone.exit();
		await expect(third).rejects.toThrow("The listener did not start");
	});

	it("gives up on a server that never says ready", async () => {
		const silent = fake();
		await expect(
			followListener(silent.child, {
				onLine: () => true,
				limits: { readyMs: 30 },
			}),
		).rejects.toThrow(/in time/);
		expect(silent.killed()).toBe(true);
	});

	it("says that it is there, and answers each line", async () => {
		const server = fake();
		const tunnel = followListener(server.child, {
			onLine: (line) => {
				if (line === "boom") throw new Error("boom");
				return line === "yes";
			},
			limits: { beatMs: 10 },
		});
		server.say("ready\ne 1 yes\ne 2 other\ne 3 boom\nnoise\n");
		await tunnel;
		await new Promise((done) => setTimeout(done, 40));
		expect(server.said()).toContain("a 1 ok\na 2 no\na 3 no\n");
		expect(server.said()).toContain(".\n");
		(await tunnel).close();
		expect(server.killed()).toBe(true);
	});

	it("cuts a server off that sends events and never reads what neod answers", async () => {
		const deaf = fake();
		// nothing takes what neod writes: it waits in neod's memory
		const input = deaf.child.stdin as PassThrough;
		input.removeAllListeners("data");
		input.pause();
		const started = followListener(deaf.child, {
			onLine: () => true,
			limits: { linesPerSecond: 1_000_000 },
		});
		deaf.say("ready\n");
		const tunnel = await started;
		let ended = false;
		tunnel.onExit(() => {
			ended = true;
		});
		for (let n = 0; n < 400 && !deaf.killed(); n++) {
			deaf.say("e 1 x\n".repeat(1_000));
			await tick();
		}
		expect(deaf.killed()).toBe(true);
		expect(deaf.child.stdin.writableLength).toBeLessThan(
			LISTENER_LIMITS.waitingBytes + 64,
		);
		await tick();
		expect(ended).toBe(true);
	});

	it("cuts a server off that sends an endless line or too many lines", async () => {
		const long = fake();
		const first = followListener(long.child, { onLine: () => true });
		long.say("ready\n");
		await first;
		long.say(`e 1 ${"x".repeat(9000)}`);
		await tick();
		expect(long.killed()).toBe(true);

		const flood = fake();
		let seen = 0;
		const second = followListener(flood.child, {
			onLine: () => {
				seen += 1;
				return false;
			},
			limits: { linesPerSecond: 20 },
			now: () => 0,
		});
		flood.say("ready\n");
		await second;
		flood.say("e 1 x\n".repeat(100));
		await tick();
		expect(flood.killed()).toBe(true);
		expect(seen).toBeLessThanOrEqual(20);
	});
});
