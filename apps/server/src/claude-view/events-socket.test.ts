import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	CHECK_SCRIPT,
	EVENT_SOCKET_LIMITS,
	type EventSocket,
	listenEvents,
	PREP_APPROVE_SCRIPT,
	PREP_BRIDGE_SCRIPT,
	PREP_SCRIPT,
	parseLinkLine,
	parsePrep,
	SPOOL_SCRIPT,
	spoolLines,
} from "./events-socket.js";
import { getentStub } from "./plugin/getent-stub.js";
import { perlWithout } from "./plugin/perl-stub.js";

const hook = join(
	dirname(fileURLToPath(import.meta.url)),
	"plugin",
	"hooks",
	"neo-event.sh",
);
const hasTool = (name: string) =>
	spawnSync(name, name === "jq" ? ["--version"] : ["-e", "1"]).status === 0;
const ready = hasTool("jq") && hasTool("perl");
const SID = "11111111-1111-4111-8111-111111111111";
const NONCE = "abcdefghij012345";

let home: string;
let state: string;
let sock: string;
let events: EventSocket | undefined;
let lines: string[];
const open: Socket[] = [];

beforeEach(() => {
	home = mkdtempSync("/tmp/cv-");
	state = join(home, ".local/state/neo/claude");
	sock = join(state, "events.sock");
	mkdirSync(state, { recursive: true });
	lines = [];
});
afterEach(async () => {
	for (const s of open.splice(0)) s.destroy();
	await events?.close();
	events = undefined;
	rmSync(home, { recursive: true, force: true });
});

const listen = async (path = sock) => {
	events = await listenEvents(path, (line) => lines.push(line));
	return events;
};

function sh(
	script: string,
	args: string[] = [],
	env: Record<string, string> = {},
) {
	return spawnSync("/bin/sh", ["-c", script, "neo-script", ...args], {
		env: {
			PATH: `${getentStub(home, home)}:/usr/bin:/bin`,
			HOME: home,
			...env,
		},
		encoding: "utf8",
		timeout: 20_000,
	});
}

/** `sh` that does not block this process: neo's listener lives in it and has to answer while the script waits. */
function shAsync(
	script: string,
	args: string[] = [],
	env: Record<string, string> = {},
): Promise<number | null> {
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", ["-c", script, "neo-script", ...args], {
			env: {
				PATH: `${getentStub(home, home)}:/usr/bin:/bin`,
				HOME: home,
				...env,
			},
		});
		child.on("close", (code) => resolve(code));
	});
}

function runHook(input: unknown): Promise<number | null> {
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", [hook], {
			env: {
				PATH: `${getentStub(home, home)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				HOME: home,
			},
		});
		child.on("close", (code) => resolve(code));
		child.stdin.on("error", () => {});
		child.stdin.end(JSON.stringify(input));
	});
}

const until = (check: () => boolean, ms = 5_000) =>
	vi.waitFor(() => expect(check()).toBe(true), { timeout: ms, interval: 20 });

describe("neo's event socket", () => {
	it.skipIf(!ready)(
		"receives the hook's own line over the socket",
		async () => {
			await listen();
			const code = await runHook({
				hook_event_name: "PermissionRequest",
				session_id: SID,
				cwd: "/work/demo",
				tool_name: "Bash",
				tool_input: { command: "echo SECRET" },
			});
			expect(code).toBe(0);
			await until(() => lines.length === 1);
			const parsed = parseLinkLine(lines[0] as string);
			expect(parsed).toMatchObject({
				kind: "event",
				event: { event: "PermissionRequest", session: SID },
			});
			expect(existsSync(join(state, "events.jsonl"))).toBe(false);
		},
	);

	it("answers ok to a line it took, and nothing to a line it cut", async () => {
		await listen();
		const answer = (text: string) =>
			new Promise<string>((resolve) => {
				const c = connect(sock);
				open.push(c);
				let got = "";
				c.on("error", () => {});
				c.on("data", (d) => {
					got += d;
				});
				c.on("close", () => resolve(got));
				c.write(text);
			});
		expect(await answer('{"v":1}\n')).toBe("ok\n");
		expect(await answer(`${"x".repeat(9000)}\n`)).toBe("");
		expect(lines).toEqual(['{"v":1}']);
	});

	it("answers no to a line the hub did not take, so the hook spools it", async () => {
		events = await listenEvents(sock, (line) => {
			lines.push(line);
			return line !== "refuse-me";
		});
		const answer = (text: string) =>
			new Promise<string>((resolve) => {
				const c = connect(sock);
				open.push(c);
				let got = "";
				c.on("error", () => {});
				c.on("data", (d) => {
					got += d;
				});
				c.on("close", () => resolve(got));
				c.write(text);
			});
		expect(await answer("take-me\n")).toBe("ok\n");
		expect(await answer("refuse-me\n")).toBe("no\n");
		expect(lines).toEqual(["take-me", "refuse-me"]);
	});

	it("cuts a line over 8 KiB and a connection that stays silent", async () => {
		await listen();
		const big = connect(sock);
		open.push(big);
		big.on("error", () => {});
		big.write(`${"x".repeat(9000)}\n`);
		const silent = connect(sock);
		open.push(silent);
		silent.on("error", () => {});
		const closedAt = await new Promise<number>((resolve) => {
			const started = Date.now();
			silent.once("close", () => resolve(Date.now() - started));
		});
		expect(closedAt).toBeGreaterThanOrEqual(
			EVENT_SOCKET_LIMITS.connectionMs - 200,
		);
		expect(closedAt).toBeLessThan(EVENT_SOCKET_LIMITS.connectionMs + 1_500);
		expect(lines).toEqual([]);
		const good = connect(sock);
		open.push(good);
		good.on("error", () => {});
		good.write('{"v":1}\n');
		await until(() => lines.length === 1);
		expect(lines[0]).toBe('{"v":1}');
	});

	it("takes the first line of a connection and no more", async () => {
		await listen();
		const c = connect(sock);
		open.push(c);
		c.on("error", () => {});
		c.write("one\ntwo\n");
		await until(() => lines.length >= 1);
		await new Promise((r) => setTimeout(r, 100));
		expect(lines).toEqual(["one"]);
	});

	it("accepts at most 32 connections at once", async () => {
		await listen();
		const sockets: Socket[] = [];
		let closed = 0;
		for (let i = 0; i < 40; i++) {
			const c = connect(sock);
			c.on("error", () => {});
			c.on("close", () => {
				closed += 1;
			});
			sockets.push(c);
			open.push(c);
		}
		await until(() => closed >= 8);
		await new Promise((r) => setTimeout(r, 200));
		expect(closed).toBe(8);
	});

	it("makes its socket 0600 and replaces an old file", async () => {
		writeFileSync(sock, "old");
		await listen();
		const stat = statSync(sock);
		expect(stat.isSocket()).toBe(true);
		expect(stat.mode & 0o777).toBe(0o600);
		const c = connect(sock);
		open.push(c);
		c.on("error", () => {});
		c.write("hello\n");
		await until(() => lines.length === 1);
	});

	it("removes its socket on close", async () => {
		const e = await listen();
		await e.close();
		expect(existsSync(sock)).toBe(false);
	});
});

describe("link lines", () => {
	it("tells a ping from an event and rejects anything else", () => {
		expect(parseLinkLine(`{"v":1,"ping":"${NONCE}"}`)).toEqual({
			kind: "ping",
			nonce: NONCE,
		});
		expect(parseLinkLine('{"v":1,"ping":"short"}')).toBeNull();
		expect(parseLinkLine('{"v":1,"ping":"ABCDEFGHIJ012345"}')).toBeNull();
		expect(
			parseLinkLine(`{"v":1,"ping":"${NONCE}","event":"Stop"}`),
		).toBeNull();
		expect(parseLinkLine("not json")).toBeNull();
		expect(
			parseLinkLine(
				JSON.stringify({ v: 1, at: 100, event: "Stop", session: SID }),
			),
		).toMatchObject({ kind: "event", event: { event: "Stop", at: 100 } });
		expect(parseLinkLine('{"v":2,"event":"Stop","session":"x"}')).toBeNull();
	});

	it("an event that holds the word ping in a field is still an event", () => {
		expect(
			parseLinkLine(
				JSON.stringify({
					v: 1,
					at: 100,
					event: "Notification",
					session: SID,
					tool: "ping",
					notification: "ping",
				}),
			),
		).toMatchObject({ kind: "event", event: { event: "Notification" } });
	});
});

describe("the link scripts", () => {
	it("the prep script removes a stale socket but never a regular file", async () => {
		chmodSync(state, 0o755);
		// a socket file that nobody listens on: its server was killed before it could unlink it
		spawnSync(process.execPath, [
			"-e",
			"require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
			sock,
		]);
		expect(statSync(sock).isSocket()).toBe(true);
		const r = sh(PREP_SCRIPT);
		expect(r.status).toBe(0);
		expect(existsSync(sock)).toBe(false);
		expect(r.stdout).toBe(`home ${home}\n`);
		expect(statSync(state).mode & 0o777).toBe(0o700);
		writeFileSync(sock, "precious");
		sh(PREP_SCRIPT);
		expect(existsSync(sock)).toBe(true);
	});

	it("the prep script removes a stale bridge socket but never a regular file", () => {
		const bridge = join(state, "bridge.sock");
		spawnSync(process.execPath, [
			"-e",
			"require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
			bridge,
		]);
		expect(statSync(bridge).isSocket()).toBe(true);
		expect(sh(PREP_SCRIPT).stdout).toBe(`home ${home}\n`);
		expect(existsSync(bridge)).toBe(false);
		writeFileSync(bridge, "precious");
		sh(PREP_SCRIPT);
		expect(existsSync(bridge)).toBe(true);
	});

	it("the prep script removes a stale approve socket but never a regular file", () => {
		const approve = join(state, "approve.sock");
		spawnSync(process.execPath, [
			"-e",
			"require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
			approve,
		]);
		expect(statSync(approve).isSocket()).toBe(true);
		expect(sh(PREP_SCRIPT).stdout).toBe(`home ${home}\n`);
		expect(existsSync(approve)).toBe(false);
		writeFileSync(approve, "precious");
		sh(PREP_SCRIPT);
		expect(existsSync(approve)).toBe(true);
	});

	it("the approve-only prep clears the stale approve socket and leaves the other sockets alone", () => {
		const approve = join(state, "approve.sock");
		const bridge = join(state, "bridge.sock");
		for (const path of [approve, bridge, sock])
			spawnSync(process.execPath, [
				"-e",
				"require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
				path,
			]);
		const r = sh(PREP_APPROVE_SCRIPT);
		expect(r.stdout).toBe(`home ${home}\n`);
		expect(existsSync(approve)).toBe(false);
		expect(statSync(bridge).isSocket()).toBe(true);
		expect(statSync(sock).isSocket()).toBe(true);
		const none = sh(PREP_APPROVE_SCRIPT, [], {
			PATH: `${getentStub(home, join(home, "no-such-home"))}:/usr/bin:/bin`,
		});
		expect(none.stdout).toBe("");
	});

	it("the bridge-only prep clears the stale bridge socket and leaves events.sock alone (a live events forward must survive)", () => {
		const bridge = join(state, "bridge.sock");
		for (const path of [bridge, sock])
			spawnSync(process.execPath, [
				"-e",
				"require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
				path,
			]);
		const r = sh(PREP_BRIDGE_SCRIPT);
		expect(r.stdout).toBe(`home ${home}\n`);
		expect(existsSync(bridge)).toBe(false);
		expect(statSync(sock).isSocket()).toBe(true);
		const none = sh(PREP_BRIDGE_SCRIPT, [], {
			PATH: `${getentStub(home, join(home, "no-such-home"))}:/usr/bin:/bin`,
		});
		expect(none.stdout).toBe("");
	});

	it("the machine-side scripts look under the passwd home, as the hook writes there, whatever HOME says", () => {
		const moved = join(home, "moved");
		mkdirSync(moved, { recursive: true });
		const r = sh(PREP_SCRIPT, [], { HOME: moved });
		expect(r.stdout).toBe(`home ${home}\n`);
		expect(existsSync(join(moved, ".local"))).toBe(false);
		writeFileSync(join(state, "events.jsonl"), "line\n");
		expect(sh(SPOOL_SCRIPT, [], { HOME: moved }).stdout).toBe("line\n");
		expect(sh(CHECK_SCRIPT, [NONCE], { HOME: moved }).status).toBe(3);
	});

	it("the check says 4 (no tool) when perl lacks a module the hook needs, so the card never says socket for a hook that cannot use it", async () => {
		await listen();
		const path = (broken: string[]) =>
			`${perlWithout(home, broken)}:${getentStub(home, home)}:/usr/bin:/bin`;
		// a perl that has only what perl-base ships: the ping goes through
		expect(
			await shAsync(CHECK_SCRIPT, [NONCE], { PATH: path(["Time::HiRes"]) }),
		).toBe(0);
		// a perl without the select module of the hook's wait: not "socket"
		expect(
			await shAsync(CHECK_SCRIPT, [NONCE], { PATH: path(["IO::Select"]) }),
		).toBe(4);
		// nor without the unix socket module
		expect(
			await shAsync(CHECK_SCRIPT, [NONCE], {
				PATH: path(["IO::Socket::UNIX"]),
			}),
		).toBe(4);
	});

	it("the prep script says nothing of a home that does not exist and makes none", () => {
		const gone = join(home, "no-such-home");
		const r = sh(PREP_SCRIPT, [], {
			PATH: `${getentStub(home, gone)}:/usr/bin:/bin`,
		});
		expect(r.stdout).toBe("");
		expect(existsSync(gone)).toBe(false);
	});

	it("parses the prep answer and refuses a home that is not a plain path", () => {
		expect(parsePrep("home /home/user\n")).toEqual({ home: "/home/user" });
		expect(parsePrep("noise\nhome /home/user\n")).toEqual({
			home: "/home/user",
		});
		expect(parsePrep("home /a b\n")).toBeNull();
		expect(parsePrep("home relative\n")).toBeNull();
		expect(parsePrep("home /a/../b\n")).toBeNull();
		expect(parsePrep("")).toBeNull();
	});

	it.skipIf(!hasTool("perl"))(
		"the check script writes the ping into the socket",
		async () => {
			await listen();
			expect(await shAsync(CHECK_SCRIPT, [NONCE])).toBe(0);
			await until(() => lines.length === 1);
			expect(parseLinkLine(lines[0] as string)).toEqual({
				kind: "ping",
				nonce: NONCE,
			});
			lines.length = 0;
			expect(sh(CHECK_SCRIPT, ["abc"]).status).toBe(2);
			expect(sh(CHECK_SCRIPT, ["ABCDEFGHIJ012345"]).status).toBe(2);
			expect(sh(CHECK_SCRIPT, ["abcdefghij0123;x"]).status).toBe(2);
			expect(sh(CHECK_SCRIPT, []).status).toBe(2);
			await new Promise((r) => setTimeout(r, 150));
			expect(lines).toEqual([]);
			await events?.close();
			events = undefined;
			expect(sh(CHECK_SCRIPT, [NONCE]).status).toBe(3);
		},
	);

	it.skipIf(!hasTool("perl"))(
		"the check script fails when neo's end does not answer ok (sshd took the connection, nobody read it)",
		async () => {
			// a listener that takes the connection and says nothing
			const silent = createServer(() => {});
			await new Promise<void>((resolve) => silent.listen(sock, resolve));
			const started = Date.now();
			const r = sh(CHECK_SCRIPT, [NONCE]);
			expect(r.status).toBe(5);
			expect(Date.now() - started).toBeLessThan(5_000);
			await new Promise<void>((resolve) => silent.close(() => resolve()));
		},
	);

	it("the spool script hands over the spool once and keeps lines whole", () => {
		const spool = join(state, "events.jsonl");
		writeFileSync(spool, "a\nb\nc\n");
		const first = sh(SPOOL_SCRIPT);
		expect(first.stdout).toBe("a\nb\nc\n");
		expect(existsSync(spool)).toBe(false);
		expect(sh(SPOOL_SCRIPT).stdout).toBe("");
		const many = Array.from(
			{ length: 6_000 },
			(_, i) => `line-${String(i).padStart(6, "0")}-${"p".repeat(40)}`,
		);
		writeFileSync(spool, `${many.join("\n")}\n`);
		const cut = sh(SPOOL_SCRIPT).stdout;
		expect(cut.startsWith("cut\n")).toBe(true);
		const out = spoolLines(cut);
		expect(out.at(-1)).toBe(many.at(-1));
		expect(out.every((l) => l.startsWith("line-"))).toBe(true);
		expect(out.length).toBeLessThan(many.length);
		expect(out[0]).toMatch(/^line-\d{6}-p{40}$/);
	});

	it("spoolLines reads plain output whole and drops the partial line after a cut marker", () => {
		expect(spoolLines("a\nb\n")).toEqual(["a", "b"]);
		expect(spoolLines("")).toEqual([]);
		expect(spoolLines("cut\npartial\nfull\n")).toEqual(["full"]);
	});
});
