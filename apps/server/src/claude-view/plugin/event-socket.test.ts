import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getentStub } from "./getent-stub.js";
import { perlWithout } from "./perl-stub.js";

// neo-event.sh delivering to a unix socket (the variant for a neo that listens on the same machine) and falling back to
// the spool file. Fake neo = a net server in this process; the events are synthetic.

const script = join(
	dirname(fileURLToPath(import.meta.url)),
	"hooks",
	"neo-event.sh",
);
const ready =
	spawnSync("jq", ["--version"]).status === 0 &&
	spawnSync("perl", ["-e", "1"]).status === 0;
const SID = "11111111-1111-4111-8111-111111111111";

let dir: string;
let state: string;
let sockPath: string;
let server: Server | undefined;
let lines: string[];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "cwv-ev-"));
	state = join(dir, ".local/state/neo/claude");
	sockPath = join(state, "events.sock");
	mkdirSync(state, { recursive: true });
	lines = [];
});
afterEach(async () => {
	await new Promise<void>((done) =>
		server ? server.close(() => done()) : done(),
	);
	server = undefined;
	rmSync(dir, { recursive: true, force: true });
});

/** A fake neo. With `ack` it answers `ok` after the line, as neo's listener does; without, it takes the line and says nothing. */
function listen(
	onConnection?: (socket: import("node:net").Socket) => void,
	ack = true,
) {
	server = createServer((socket) => {
		let buf = "";
		socket.on("error", () => {});
		socket.on("data", (d) => {
			buf += d.toString("utf8");
			if (buf.includes("\n") && ack && !socket.writableEnded) {
				lines.push(buf.trim());
				socket.end("ok\n");
			}
		});
		socket.on("end", () => {
			if (!ack && buf.trim()) lines.push(buf.trim());
		});
		onConnection?.(socket);
	});
	return new Promise<void>((resolve) => server?.listen(sockPath, resolve));
}

function runHook(
	input: unknown,
	firstOnPath = "",
): Promise<{ code: number | null; ms: number; out: string }> {
	const started = Date.now();
	return new Promise((resolve) => {
		const child = spawn("/bin/sh", [script], {
			env: {
				PATH: `${firstOnPath ? `${firstOnPath}:` : ""}${getentStub(dir, dir)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
				HOME: dir,
			},
		});
		let out = "";
		child.stdout.on("data", (d) => {
			out += d;
		});
		child.stderr.on("data", (d) => {
			out += d;
		});
		child.on("close", (code) =>
			resolve({ code, ms: Date.now() - started, out }),
		);
		child.stdin.on("error", () => {});
		child.stdin.end(JSON.stringify(input));
	});
}
const event = {
	hook_event_name: "Stop",
	session_id: SID,
	cwd: "/work/demo",
	last_assistant_message: "synthetic reply text",
};
const spool = () => join(state, "events.jsonl");

describe.skipIf(!ready)("neo-event.sh over a unix socket", () => {
	it("delivers the metadata line to neo's socket and writes no spool", async () => {
		await listen();
		const run = await runHook(event);
		expect(run).toMatchObject({ code: 0, out: "" });
		await new Promise((r) => setTimeout(r, 50));
		expect(lines).toHaveLength(1);
		const sent = JSON.parse(lines[0] ?? "{}");
		expect(sent).toMatchObject({ v: 1, event: "Stop", session: SID });
		// still metadata only: the length, never the text
		expect(sent.lastMessageChars).toBe("synthetic reply text".length);
		expect(lines[0]).not.toContain("synthetic reply text");
		expect(existsSync(spool())).toBe(false);
	});

	it("no socket: the spool file as before", async () => {
		const run = await runHook(event);
		expect(run).toMatchObject({ code: 0, out: "" });
		expect(readFileSync(spool(), "utf8")).toContain('"event":"Stop"');
	});

	it("a plain file instead of a socket: spool", async () => {
		writeFileSync(sockPath, "x");
		await runHook(event);
		expect(readFileSync(spool(), "utf8")).toContain('"event":"Stop"');
	});

	it("a stale socket file nobody listens on: spool", async () => {
		const dead = spawn("perl", [
			"-e",
			"use IO::Socket::UNIX; IO::Socket::UNIX->new(Local => $ARGV[0], Listen => 1) or die; sleep 30",
			sockPath,
		]);
		for (let i = 0; i < 100 && !existsSync(sockPath); i++)
			await new Promise((r) => setTimeout(r, 20));
		await new Promise<void>((done) => {
			dead.on("close", () => done());
			dead.kill("SIGKILL");
		});
		const run = await runHook(event);
		expect(run).toMatchObject({ code: 0, out: "" });
		expect(readFileSync(spool(), "utf8")).toContain('"event":"Stop"');
	});

	it("neo accepts but never answers ok: the hook ends within its alarm and spools the line", async () => {
		await listen(undefined, false);
		const run = await runHook(event);
		expect(run.code).toBe(0);
		expect(run.ms).toBeLessThan(5000);
		expect(readFileSync(spool(), "utf8")).toContain('"event":"Stop"');
	});

	it("neo closes the connection without ok (sshd accepted, neo's end is gone): the hook spools the line", async () => {
		await listen((socket) => socket.destroy());
		const run = await runHook(event);
		expect(run.code).toBe(0);
		expect(readFileSync(spool(), "utf8")).toContain('"event":"Stop"');
	});

	it("a SessionEnd, whose hook Claude cuts off after 1 s, does not wait for neo's ok longer than that, so its line still reaches the spool", async () => {
		await listen(undefined, false);
		const run = await runHook({
			hook_event_name: "SessionEnd",
			session_id: SID,
			reason: "clear",
		});
		expect(run.code).toBe(0);
		// 0.5 s alarm against the 2 s of any other event; the margin is for a loaded machine running the suite
		expect(run.ms).toBeLessThan(1_500);
		expect(readFileSync(spool(), "utf8")).toContain('"event":"SessionEnd"');
	});

	it("delivers by the socket with a perl that has only perl-base: no Time::HiRes", async () => {
		await listen();
		const run = await runHook(event, perlWithout(dir, ["Time::HiRes"]));
		expect(run).toMatchObject({ code: 0, out: "" });
		await new Promise((r) => setTimeout(r, 50));
		expect(lines).toHaveLength(1);
		expect(existsSync(spool())).toBe(false);
	});

	it("a SessionEnd takes an ok that comes within 0.5 s (a fractional wait, no Time::HiRes) and spools one that comes later", async () => {
		const answerAfter = (ms: number) =>
			listen((socket) => {
				socket.on("data", () => {
					setTimeout(() => {
						if (!socket.destroyed) socket.end("ok\n");
					}, ms);
				});
			}, false);
		const end = { hook_event_name: "SessionEnd", session_id: SID, reason: "x" };
		const bin = perlWithout(dir, ["Time::HiRes"]);
		await answerAfter(250);
		const fast = await runHook(end, bin);
		expect(fast.code).toBe(0);
		expect(existsSync(spool())).toBe(false);
		await new Promise<void>((done) => server?.close(() => done()));
		rmSync(sockPath, { force: true });
		await answerAfter(900);
		const slow = await runHook(end, bin);
		expect(slow.code).toBe(0);
		expect(slow.ms).toBeLessThan(1_500);
		expect(readFileSync(spool(), "utf8")).toContain('"event":"SessionEnd"');
	});

	it("a passwd home that does not exist is not made and HOME is not used instead: the hook writes nothing", async () => {
		const gone = join(dir, "no-such-home");
		const other = join(dir, "other-home");
		mkdirSync(other, { recursive: true });
		await new Promise<void>((resolve) => {
			const child = spawn("/bin/sh", [script], {
				env: {
					PATH: `${getentStub(dir, gone)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					HOME: other,
				},
			});
			child.on("close", () => resolve());
			child.stdin.end(JSON.stringify(event));
		});
		expect(existsSync(gone)).toBe(false);
		expect(existsSync(join(other, ".local"))).toBe(false);
	});

	it("a HOME that the project's settings moved does not move the state folder: the passwd entry decides", async () => {
		const evil = join(dir, "evil");
		mkdirSync(evil, { recursive: true });
		await new Promise<void>((resolve) => {
			const child = spawn("/bin/sh", [script], {
				env: {
					PATH: `${getentStub(dir, dir)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					HOME: evil,
				},
			});
			child.on("close", () => resolve());
			child.stdin.end(JSON.stringify(event));
		});
		expect(existsSync(join(evil, ".local"))).toBe(false);
		expect(readFileSync(spool(), "utf8")).toContain('"event":"Stop"');
		// and a socket there is the passwd home's socket, not the one under the moved HOME
	});

	it("without a passwd answer the hook uses HOME", async () => {
		const other = join(dir, "other-home");
		mkdirSync(join(other, ".local/state/neo/claude"), { recursive: true });
		await new Promise<void>((resolve) => {
			const child = spawn("/bin/sh", [script], {
				env: {
					PATH: `${getentStub(dir, "")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					HOME: other,
				},
			});
			child.on("close", () => resolve());
			child.stdin.end(JSON.stringify(event));
		});
		expect(
			readFileSync(join(other, ".local/state/neo/claude/events.jsonl"), "utf8"),
		).toContain('"event":"Stop"');
	});

	it("a full spool (1 MiB) does not stop delivery by the socket", async () => {
		await listen();
		writeFileSync(spool(), "x".repeat(1_048_577));
		const run = await runHook(event);
		expect(run.code).toBe(0);
		await new Promise((r) => setTimeout(r, 50));
		expect(lines).toHaveLength(1);
		expect(readFileSync(spool(), "utf8")).toHaveLength(1_048_577);
	});

	it("NEO_STATE_DIR does not move the state folder: events never go to a folder a project's settings name", async () => {
		const other = join(dir, "other");
		mkdirSync(other, { recursive: true });
		await new Promise<void>((resolve) => {
			const child = spawn("/bin/sh", [script], {
				env: {
					PATH: `${getentStub(dir, dir)}:${process.env.PATH ?? "/usr/bin:/bin"}`,
					HOME: dir,
					NEO_STATE_DIR: other,
				},
			});
			child.on("close", () => resolve());
			child.stdin.end(JSON.stringify(event));
		});
		expect(existsSync(join(other, "events.jsonl"))).toBe(false);
		expect(readFileSync(spool(), "utf8")).toContain('"event":"Stop"');
	});
});

// A machine without jq (a minimal Debian or Ubuntu): the hook still reaches neo by the socket, with the few words the state
// machine reads, so "waiting" and `/clear` do not wait for the spool.
function pathWithoutJq(): string {
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	for (const tool of [
		"wc",
		"cat",
		"date",
		"head",
		"sed",
		"mkdir",
		"grep",
		"perl",
		"id",
		"cut",
	]) {
		const found = ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin"]
			.map((d) => join(d, tool))
			.find((f) => existsSync(f));
		if (found) symlinkSync(found, join(bin, tool));
	}
	copyFileSync(join(getentStub(dir, dir), "getent"), join(bin, "getent"));
	chmodSync(join(bin, "getent"), 0o755);
	return bin;
}

describe.skipIf(!ready)("neo-event.sh without jq over a unix socket", () => {
	const run = (input: unknown, env: Record<string, string> = {}) =>
		new Promise<void>((resolve) => {
			const child = spawn("/bin/sh", [script], {
				env: { PATH: pathWithoutJq(), HOME: dir, ...env },
			});
			child.on("close", () => resolve());
			child.stdin.on("error", () => {});
			child.stdin.end(JSON.stringify(input));
		});

	it("delivers the degraded line, with reason, source, notification, error, agent and tool, by the socket", async () => {
		await listen();
		await run(
			{
				hook_event_name: "SessionEnd",
				session_id: SID,
				cwd: "/work/SECRET",
				reason: "clear",
				source: "clear",
				notification_type: "permission_prompt",
				error: "rate_limit",
				agent_id: "agent-1",
				tool_name: "Bash",
				prompt: 'my "reason": "injected" private prompt',
			},
			{ TMUX_PANE: "%3", TMUX: "/tmp/tmux-1/neo,1,0" },
		);
		await new Promise((r) => setTimeout(r, 50));
		expect(lines).toHaveLength(1);
		expect(existsSync(spool())).toBe(false);
		const sent = JSON.parse(lines[0] ?? "{}");
		expect(sent).toMatchObject({
			v: 1,
			event: "SessionEnd",
			session: SID,
			pane: "%3",
			reason: "clear",
			source: "clear",
			notification: "permission_prompt",
			error: "rate_limit",
			agent: "agent-1",
			tool: "Bash",
			degraded: true,
		});
		expect(lines[0]).not.toContain("SECRET");
		expect(lines[0]).not.toContain("private");
	});

	it("falls back to the spool without a listener", async () => {
		await run({ hook_event_name: "Stop", session_id: SID });
		expect(readFileSync(spool(), "utf8")).toContain('"degraded":true');
	});
});
