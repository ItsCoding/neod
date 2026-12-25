import { spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApprovalConnection } from "./approval/inbox.js";
import { getentStub } from "./plugin/getent-stub.js";
import {
	followListener,
	LISTENER_LIMITS,
	LISTENER_SCRIPT,
	type ListenerLimits,
	type ListenerProcess,
	listenerArgs,
} from "./server-listener.js";

// The approve socket of the listener on a saved server: run for real by this computer's sh and perl, against the real
// decision hook. An answer there lets Claude run a command, so most of this file is what must NOT reach a hook.

const hooks = join(dirname(fileURLToPath(import.meta.url)), "plugin", "hooks");
const has = (command: string) =>
	spawnSync("/bin/sh", ["-c", `command -v ${command}`]).status === 0;
const SID = "11111111-1111-4111-8111-111111111111";

let home: string;
let state: string;
let approveSocket: string;
let eventSocket: string;
const running: Array<ReturnType<typeof spawn>> = [];
const sockets: Socket[] = [];
const servers: Server[] = [];

beforeEach(() => {
	// short: a unix socket path has about 100 bytes
	home = mkdtempSync("/tmp/cs-");
	state = join(home, ".local/state/neo/claude");
	approveSocket = join(state, "approve.sock");
	eventSocket = join(state, "events.sock");
});
afterEach(() => {
	for (const s of sockets.splice(0)) s.destroy();
	for (const s of servers.splice(0)) s.close();
	for (const child of running.splice(0)) child.kill("SIGKILL");
	rmSync(home, { recursive: true, force: true });
});

const env = () => ({
	PATH: `${getentStub(home, home)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
	HOME: home,
});

const run = (limits: Partial<ListenerLimits>) =>
	spawn(
		"/bin/sh",
		[
			"-c",
			LISTENER_SCRIPT,
			"neo-script",
			...listenerArgs({ ...LISTENER_LIMITS, idleSeconds: 30, ...limits }),
		],
		{ env: env(), stdio: ["pipe", "pipe", "pipe"] },
	);

/** The listener as the driver would run it on a server, with neod's side by hand. */
async function ready(limits: Partial<ListenerLimits> = {}) {
	const child = run(limits);
	running.push(child);
	const lines: string[] = [];
	let buffer = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
			lines.push(buffer.slice(0, at));
			buffer = buffer.slice(at + 1);
		}
	});
	const closed = new Promise<number | null>((done) =>
		child.once("close", (code) => done(code)),
	);
	await until(() => lines.includes("ready"));
	const say = (text: string) => child.stdin.write(text);
	/** The number of the request whose line ends with `text`. */
	const asked = async (text: string): Promise<string> => {
		const of = () =>
			lines.find((l) => l.startsWith("q ") && l.endsWith(` ${text}`));
		await until(() => of() !== undefined);
		return (of() as string).split(" ")[1] as string;
	};
	return { child, lines, closed, say, asked };
}

async function until(check: () => boolean, ms = 8_000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("did not happen in time");
		await new Promise((done) => setTimeout(done, 20));
	}
}
const pause = (ms = 150) => new Promise((done) => setTimeout(done, ms));

/** One connection as a hook makes it. */
function client(path: string, send: string) {
	const connection = connect(path);
	sockets.push(connection);
	let got = "";
	let over = false;
	const answer = new Promise<string>((done) => {
		const end = () => {
			over = true;
			done(got);
		};
		connection.on("data", (chunk) => {
			got += chunk.toString("utf8");
		});
		connection.on("error", end);
		connection.on("close", end);
	});
	connection.on("connect", () => connection.write(send));
	return { socket: connection, answer, got: () => got, over: () => over };
}
const ask = (text: string) => client(approveSocket, `${text}\n`);

describe.skipIf(!has("perl"))("the approve socket of the listener", () => {
	it("is private, passes a request on and gives the hook exactly the one line neod said", async () => {
		const l = await ready();
		expect(statSync(approveSocket).mode & 0o777).toBe(0o600);
		const hook = ask('{"a":1}');
		const n = await l.asked('{"a":1}');
		await pause();
		expect(hook.got()).toBe("");
		expect(hook.over()).toBe(false);
		l.say(`v ${n} {"v":1,"verdict":"allow"}\n`);
		expect(await hook.answer).toBe('{"v":1,"verdict":"allow"}\n');
	});

	it("holds a waiting request without holding up the events", async () => {
		const l = await ready();
		const hook = ask("slow");
		const n = await l.asked("slow");
		for (const word of ["one", "two", "three"]) {
			const event = client(eventSocket, `${word}\n`);
			await until(() => l.lines.some((x) => x.endsWith(` ${word}`)));
			const at = l.lines.find((x) => x.endsWith(` ${word}`)) as string;
			l.say(`a ${at.split(" ")[1]} ok\n`);
			expect(await event.answer).toBe("ok\n");
		}
		expect(hook.over()).toBe(false);
		l.say(`v ${n} yes\n`);
		expect(await hook.answer).toBe("yes\n");
	});

	it("gives two requests at once their own verdicts, and a second verdict reaches nobody", async () => {
		const l = await ready();
		const first = ask("first");
		const second = ask("second");
		const a = await l.asked("first");
		const b = await l.asked("second");
		expect(a).not.toBe(b);
		l.say(`v ${b} for-second\nv ${b} again\n`);
		expect(await second.answer).toBe("for-second\n");
		await pause();
		expect(first.got()).toBe("");
		l.say(`v ${a} for-first\n`);
		expect(await first.answer).toBe("for-first\n");
	});

	it("never mixes the two sockets: an event's answer is not a verdict and a verdict is not an event's answer", async () => {
		const l = await ready();
		const hook = ask("request");
		const n = await l.asked("request");
		const event = client(eventSocket, "event\n");
		await until(() => l.lines.some((x) => /^e \d+ event$/.test(x)));
		const e = (l.lines.find((x) => x.endsWith(" event")) as string).split(
			" ",
		)[1] as string;
		expect(e).not.toBe(n);
		l.say(`a ${n} ok\nv ${e} {"verdict":"allow"}\nc ${e}\n`);
		await pause();
		expect(hook.got()).toBe("");
		expect(hook.over()).toBe(false);
		expect(event.got()).toBe("");
		expect(event.over()).toBe(false);
	});

	it.each([
		["no line", "v {n}"],
		["an empty line", "v {n} "],
		["another word", "V {n} allow"],
		["no number", "v  allow"],
		["a number that was never given", "v 999 allow"],
		["a number with a sign", "v -{n} allow"],
		["words in front", "x v {n} allow"],
		["the listener's own word", "q {n} allow"],
	])("gives the hook nothing for %s", async (_what, word) => {
		const l = await ready();
		const hook = ask("request");
		const n = await l.asked("request");
		l.say(`${word.replace("{n}", n)}\n`);
		await pause();
		expect(hook.got()).toBe("");
	});

	it("closes a request without a word when neod says so", async () => {
		const l = await ready();
		const hook = ask("request");
		const n = await l.asked("request");
		l.say(`c ${n}\n`);
		expect(await hook.answer).toBe("");
		// and nothing that follows reaches anybody
		l.say(`v ${n} allow\n`);
		await pause();
		expect(l.child.exitCode).toBeNull();
	});

	it("says when a hook is gone, and gives its number to nobody else", async () => {
		const l = await ready();
		const gone = ask("gone");
		const n = await l.asked("gone");
		gone.socket.destroy();
		await until(() => l.lines.includes(`x ${n}`));
		const next = ask("next");
		const m = await l.asked("next");
		expect(Number(m)).toBeGreaterThan(Number(n));
		l.say(`v ${n} allow\n`);
		await pause();
		expect(next.got()).toBe("");
	});

	it("passes a long request whole and returns a long verdict whole", async () => {
		const l = await ready();
		const long = `long ${"x".repeat(300_000)} end`;
		const hook = ask(long);
		const n = await l.asked("end");
		expect(l.lines.find((x) => x.startsWith("q "))).toBe(`q ${n} ${long}`);
		const reply = "y".repeat(8_000);
		l.say(`v ${n} ${reply}\n`);
		expect(await hook.answer).toBe(`${reply}\n`);
	});

	it("cuts a request that is too long or too slow, passing neither on", async () => {
		const l = await ready({ firstLineMs: 1_000 });
		expect(await ask("x".repeat(1_100_000)).answer).toBe("");
		expect(await client(approveSocket, "x".repeat(1_100_000)).answer).toBe("");
		expect(await client(approveSocket, "no newline").answer).toBe("");
		expect(l.lines).toEqual(["ready"]);
	}, 20_000);

	it("lets a request go after the longest it can wait", async () => {
		const l = await ready({ holdMs: 2_000 });
		const hook = ask("request");
		const n = await l.asked("request");
		expect(await hook.answer).toBe("");
		await until(() => l.lines.includes(`x ${n}`));
	}, 15_000);

	it("takes no more than 32 requests at once", async () => {
		const l = await ready();
		const many = Array.from({ length: 40 }, (_, i) => ask(`r${i}`));
		await until(() => many.filter((m) => m.over()).length >= 8);
		await pause();
		expect(l.lines.filter((x) => x.startsWith("q "))).toHaveLength(32);
		expect(many.filter((m) => m.got() !== "")).toEqual([]);
	}, 15_000);

	it("ends with its connection: the hook gets nothing and no socket stays", async () => {
		const l = await ready();
		const hook = ask("request");
		await l.asked("request");
		l.child.stdin.end();
		expect(await hook.answer).toBe("");
		await l.closed;
		expect(existsSync(approveSocket)).toBe(false);
		expect(existsSync(eventSocket)).toBe(false);
	});

	it("ends by itself when neod falls silent, with nothing for the waiting hook", async () => {
		const l = await ready({ idleSeconds: 2 });
		const hook = ask("request");
		await l.asked("request");
		expect(await hook.answer).toBe("");
		await l.closed;
		expect(existsSync(approveSocket)).toBe(false);
	}, 15_000);

	it("leaves an approve socket alone that somebody else answers on, and still brings the events", async () => {
		mkdirSync(state, { recursive: true });
		const other = createServer((s) => s.on("error", () => {}));
		servers.push(other);
		await new Promise<void>((done) => other.listen(approveSocket, done));
		const before = statSync(approveSocket).ino;
		const l = await ready();
		const event = client(eventSocket, "event\n");
		await until(() => l.lines.some((x) => x.endsWith(" event")));
		l.say("a 1 ok\n");
		expect(await event.answer).toBe("ok\n");
		l.child.stdin.end();
		await l.closed;
		expect(statSync(approveSocket).ino).toBe(before);
	});
});

// ---- the real hook ----------------------------------------------------------------------------------------------------

const PERMISSION = {
	hook_event_name: "PermissionRequest",
	session_id: SID,
	cwd: "/home/user/proj",
	tool_name: "Bash",
	tool_use_id: "toolu_1",
	tool_input: { command: "rm -rf build" },
};

function approveHook(input: unknown, wait = "20") {
	const child = spawn("/bin/sh", [join(hooks, "neo-approve.sh")], {
		env: { ...env(), NEO_APPROVE_WAIT: wait },
	});
	running.push(child);
	let out = "";
	child.stdout?.on("data", (chunk) => {
		out += chunk.toString("utf8");
	});
	const done = new Promise<string>((resolve) =>
		child.on("close", () => resolve(out)),
	);
	child.stdin?.end(JSON.stringify(input));
	return done;
}

const arm = () => {
	mkdirSync(join(state, "approve", "arm"), { recursive: true });
	writeFileSync(join(state, "approve", "arm", SID), "");
};

/** The same process as the driver's `spawnServerScript` gives it. */
function process_(): ListenerProcess {
	const child = run({});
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

async function followed() {
	const asks: Array<{ line: string; connection: ApprovalConnection }> = [];
	const tunnel = await followListener(process_(), {
		onLine: () => true,
		onRequest: (line, connection) => asks.push({ line, connection }),
	});
	const next = async () => {
		await until(() => asks.length > 0);
		return asks.shift() as (typeof asks)[number];
	};
	return { tunnel, next };
}

const replyTo = (line: string, over: Record<string, unknown> = {}) =>
	`${JSON.stringify({ v: 1, id: JSON.parse(line).id, verdict: "allow", ...over })}\n`;

describe.skipIf(!has("perl") || !has("jq"))(
	"the decision hook against the listener",
	() => {
		it("prints neod's allow, and its deny", async () => {
			const { tunnel, next } = await followed();
			arm();
			const allowed = approveHook(PERMISSION);
			const first = await next();
			expect(JSON.parse(first.line)).toMatchObject({
				session: SID,
				tool: "Bash",
				input: { command: "rm -rf build" },
			});
			expect(first.connection.reply(replyTo(first.line))).toBe(true);
			first.connection.close();
			expect(JSON.parse(await allowed)).toMatchObject({
				hookSpecificOutput: { decision: { behavior: "allow" } },
			});

			const denied = approveHook(PERMISSION);
			const second = await next();
			second.connection.reply(replyTo(second.line, { verdict: "deny" }));
			expect(JSON.parse(await denied)).toMatchObject({
				hookSpecificOutput: { decision: { behavior: "deny" } },
			});
			tunnel.close();
		});

		it.each([
			["for another request", () => replyTo('{"id":"1-1-000000000000"}')],
			["that is not JSON", () => "allow\n"],
			["cut short", (line: string) => `${replyTo(line).slice(0, 20)}\n`],
			[
				"with another verdict",
				(line: string) => replyTo(line, { verdict: "yes" }),
			],
			["of another version", (line: string) => replyTo(line, { v: 2 })],
		])("decides nothing on a reply %s", async (_what, reply) => {
			const { tunnel, next } = await followed();
			arm();
			const out = approveHook(PERMISSION);
			const got = await next();
			got.connection.reply(reply(got.line));
			got.connection.close();
			expect(await out).toBe("");
			tunnel.close();
		});

		it("decides nothing when neod closes, when the listener ends and when neod never answers", async () => {
			const { tunnel, next } = await followed();
			arm();
			const closed = approveHook(PERMISSION);
			(await next()).connection.close();
			expect(await closed).toBe("");
			const unanswered = approveHook(PERMISSION, "2");
			await next();
			expect(await unanswered).toBe("");
			const cut = approveHook(PERMISSION);
			const last = await next();
			tunnel.close();
			expect(await cut).toBe("");
			// and the card that is still open answers nobody
			expect(last.connection.reply(replyTo(last.line))).toBe(false);
			// with nobody listening the dialog is the terminal's at once
			expect(await approveHook(PERMISSION)).toBe("");
		}, 20_000);

		it("tells neod that a hook gave up", async () => {
			const { tunnel, next } = await followed();
			arm();
			const out = approveHook(PERMISSION, "1");
			const got = await next();
			const closed = vi.fn();
			got.connection.onClose(closed);
			await out;
			await until(() => closed.mock.calls.length === 1);
			expect(got.connection.reply(replyTo(got.line))).toBe(false);
			tunnel.close();
		}, 15_000);
	},
);

// ---- neod's end, against a server that says whatever it likes ----------------------------------------------------------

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
		exit: () => done({ code: 255, stderr: "" }),
		/** What neod wrote, without its heartbeats. */
		said: () => said.replace(/^\.\n/gm, ""),
		killed: () => killed,
	};
}

const tick = async () => {
	for (let i = 0; i < 5; i++) await new Promise((done) => setImmediate(done));
};

async function connected(
	onRequest?: (line: string, connection: ApprovalConnection) => void,
) {
	const server = fake();
	const asks: Array<{ line: string; connection: ApprovalConnection }> = [];
	const started = followListener(server.child, {
		onLine: () => true,
		onRequest:
			onRequest ?? ((line, connection) => asks.push({ line, connection })),
	});
	server.say("ready\n");
	const tunnel = await started;
	return { server, tunnel, asks };
}

describe("neod's end of the approve socket", () => {
	it("hands a request on and writes the one verdict to that request only", async () => {
		const { server, asks } = await connected();
		server.say("q 1 one\nq 2 two\n");
		await tick();
		expect(asks.map((a) => a.line)).toEqual(["one", "two"]);
		expect(asks[1]?.connection.reply('{"b":2}\n')).toBe(true);
		asks[1]?.connection.close();
		await tick();
		expect(server.said()).toBe('v 2 {"b":2}\nc 2\n');
	});

	it("writes nothing that is not exactly one line", async () => {
		const { server, asks } = await connected();
		server.say("q 1 one\n");
		await tick();
		for (const reply of ["no newline", "two\nv 1 lines\n", "\n", ""])
			expect(asks[0]?.connection.reply(reply)).toBe(false);
		expect(server.said()).toBe("");
	});

	it("writes nothing after the close, and says the close once", async () => {
		const { server, asks } = await connected();
		server.say("q 1 one\n");
		await tick();
		const closed = vi.fn();
		asks[0]?.connection.onClose(closed);
		asks[0]?.connection.close();
		asks[0]?.connection.close();
		expect(asks[0]?.connection.reply("late\n")).toBe(false);
		await tick();
		expect(closed).toHaveBeenCalledTimes(1);
		expect(server.said()).toBe("c 1\n");
		// a callback that comes after the close still hears of it
		const late = vi.fn();
		asks[0]?.connection.onClose(late);
		await tick();
		expect(late).toHaveBeenCalledTimes(1);
	});

	it("closes the request the server says is gone, and no other", async () => {
		const { server, asks } = await connected();
		server.say("q 1 one\nq 2 two\n");
		await tick();
		const first = vi.fn();
		const second = vi.fn();
		asks[0]?.connection.onClose(first);
		asks[1]?.connection.onClose(second);
		server.say("x 1\nx 7\nx \nx 2 more\n");
		await tick();
		expect(first).toHaveBeenCalledTimes(1);
		expect(second).not.toHaveBeenCalled();
		expect(asks[0]?.connection.reply("late\n")).toBe(false);
		expect(server.said()).toBe("");
	});

	it.each([
		["the tunnel is closed", "close"],
		["the connection is lost", "exit"],
	])(
		"closes every request when %s, and writes no verdict after",
		async (_what, how) => {
			const { server, tunnel, asks } = await connected();
			server.say("q 1 one\nq 2 two\n");
			await tick();
			const closed = vi.fn();
			for (const a of asks) a.connection.onClose(closed);
			if (how === "close") tunnel.close();
			else server.exit();
			await tick();
			expect(closed).toHaveBeenCalledTimes(2);
			for (const a of asks) expect(a.connection.reply("late\n")).toBe(false);
			expect(server.said()).toBe("");
			// the next connection numbers from the start again: the old card must not reach it
			const next = await connected();
			next.server.say("q 1 another\n");
			await tick();
			expect(asks[0]?.connection.reply("late\n")).toBe(false);
			expect(next.server.said()).toBe("");
		},
	);

	it("takes no number a second time and none that goes back", async () => {
		const { server, asks } = await connected();
		server.say("q 5 five\nq 5 again\nq 4 back\n");
		await tick();
		expect(asks.map((a) => a.line)).toEqual(["five"]);
		asks[0]?.connection.close();
		server.say("q 5 once more\n");
		await tick();
		expect(asks).toHaveLength(1);
	});

	it("releases a request at once when neod takes none, or taking it fails", async () => {
		const none = fake();
		const started = followListener(none.child, { onLine: () => true });
		none.say("ready\nq 1 one\n");
		await started;
		await tick();
		expect(none.said()).toBe("c 1\n");

		const { server } = await connected(() => {
			throw new Error("boom");
		});
		server.say("q 1 one\n");
		await tick();
		expect(server.said()).toBe("c 1\n");
	});

	it("holds no more than 32 requests of a server open", async () => {
		const { server, asks } = await connected();
		server.say(Array.from({ length: 40 }, (_, i) => `q ${i + 1} r\n`).join(""));
		await tick();
		expect(asks).toHaveLength(32);
		expect(server.said()).toContain("c 33\n");
		asks[0]?.connection.close();
		server.say("q 41 next\n");
		await tick();
		expect(asks).toHaveLength(33);
	});

	it("takes a long request in pieces, with any character a JSON text may hold", async () => {
		const { server, asks } = await connected();
		const long = `{"a":"\u2028\u2029é${"x".repeat(500_000)}"}`;
		const bytes = Buffer.from(`q 1 ${long}\n`);
		for (let at = 0; at < bytes.length; at += 7_001)
			server.child.stdout.push(bytes.subarray(at, at + 7_001));
		await tick();
		expect(asks[0]?.line).toBe(long);
		expect(server.killed()).toBe(false);
	});

	it("cuts a server off whose request line or whose output is too much", async () => {
		const long = await connected();
		long.server.say(`q 1 ${"x".repeat(1_100_000)}`);
		await tick();
		expect(long.server.killed()).toBe(true);
		expect(long.asks).toEqual([]);

		// only a request may be long
		const event = await connected();
		event.server.say(`e 1 ${"x".repeat(9_000)}\n`);
		await tick();
		expect(event.server.killed()).toBe(true);

		const flood = fake();
		const asks: string[] = [];
		const started = followListener(flood.child, {
			onLine: () => true,
			onRequest: (line, connection) => {
				asks.push(line);
				connection.close();
			},
			now: () => 0,
		});
		flood.say("ready\n");
		await started;
		for (let n = 1; n <= 20 && !flood.killed(); n++)
			flood.say(`q ${n} ${"x".repeat(1_000_000)}\n`);
		await tick();
		expect(flood.killed()).toBe(true);
		expect(asks.length).toBeLessThan(10);
	});

	it("handles no line that follows the one it was cut off for", async () => {
		const { server, asks } = await connected();
		server.say(`e 1 ${"x".repeat(9_000)}\nq 2 after\n`);
		await tick();
		expect(asks).toEqual([]);
	});

	it("is not ready when a request comes first", async () => {
		const server = fake();
		const asks: string[] = [];
		const started = followListener(server.child, {
			onLine: () => true,
			onRequest: (line) => asks.push(line),
		});
		server.say("q 1 early\n");
		await expect(started).rejects.toThrow("The listener did not start");
		expect(asks).toEqual([]);
	});
});
