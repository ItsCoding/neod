import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PtyAttachment, TerminalDriver } from "../ports.js";
import { createMockTerminal } from "./terminal.js";

// These tests spawn a real shell per test. On a loaded machine (the whole suite runs in parallel workers) the default
// 5 s limits are too tight, and the waits below used to give up first: every wait is bounded by WAIT_MS, well inside
// the test limit, and no wait depends on how many polls fit in a fixed time.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const WAIT_MS = 30_000;

const ID = "abcdefghij";
const text = (chunks: Uint8Array[]) => Buffer.concat(chunks).toString("utf8");

let driver: TerminalDriver;
const open: PtyAttachment[] = [];

afterEach(async () => {
	for (const attachment of open.splice(0)) attachment.close();
	for (const session of await driver.list())
		if (session.id) await driver.kill(session.id);
});

async function attach(mode: "control" | "mirror") {
	const attachment = await driver.attach(ID, { mode, cols: 100, rows: 30 });
	open.push(attachment);
	const chunks: Uint8Array[] = [];
	const exits: Array<number | null> = [];
	attachment.onData((chunk) => chunks.push(chunk));
	attachment.onExit((code) => exits.push(code));
	return { attachment, chunks, exits };
}

const seen = (chunks: Uint8Array[], needle: string) =>
	vi.waitFor(() => expect(text(chunks)).toContain(needle), {
		timeout: WAIT_MS,
	});

describe("mock terminal driver", () => {
	test("has two pretend machines when asked: one lists slowly, one stops answering", async () => {
		driver = createMockTerminal(Date.now, {
			laggingMachines: true,
			slowListMs: 30,
		});
		expect((await driver.targets?.())?.map((t) => t.id)).toEqual([
			"host",
			"slow-vm",
			"stuck-vm",
		]);
		const started = Date.now();
		await driver.list("slow-vm");
		expect(Date.now() - started).toBeGreaterThanOrEqual(25);
		await driver.ensure({ id: ID, target: "stuck-vm" });
		expect(await driver.list("stuck-vm")).toHaveLength(1);
		await expect(driver.list("stuck-vm")).rejects.toThrow(/timed out/);
		await driver.kill(ID);
		const without = createMockTerminal();
		expect((await without.targets?.())?.map((t) => t.id)).toEqual(["host"]);
	});

	test("a replay leaves out clipboard writes (a copy is an event, not screen content)", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const first = await attach("control");
		first.attachment.write(
			"printf 'before\\033]52;c;aGk=\\007after'; printf '\\033]52;c;aGk=\\033\\\\'; echo end-$((20+22))\n",
		);
		await seen(first.chunks, "end-42");
		expect(text(first.chunks)).toContain("\x1b]52;c;aGk=\x07");
		const second = await attach("mirror");
		await seen(second.chunks, "end-42");
		expect(text(second.chunks)).toContain("beforeafter");
		expect(text(second.chunks)).not.toContain("\x1b]52;");
	});

	test("ensure creates one session and is idempotent", async () => {
		driver = createMockTerminal(() => 1234);
		await driver.ensure({ id: ID, target: "host" });
		await driver.ensure({ id: ID, target: "host" });
		expect(await driver.list()).toEqual([
			{
				id: ID,
				name: `neo-${ID}`,
				createdAt: 1234,
				attachedClients: 0,
				paneCommand: "sh",
				cwd: expect.any(String),
			},
		]);
	});

	test("a controller can type and sees the shell's output", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const { attachment, chunks } = await attach("control");
		attachment.write("echo hi-$((20+22))\n");
		await seen(chunks, "hi-42");
		expect((await driver.list())[0]?.attachedClients).toBe(1);
	});

	test("detach does not kill the session; reattaching shows the earlier output", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const first = await attach("control");
		first.attachment.write("echo before-detach\n");
		await seen(first.chunks, "before-detach");
		first.attachment.close();
		expect((await driver.list())[0]?.attachedClients).toBe(0);

		const second = await attach("control");
		await seen(second.chunks, "before-detach");
		second.attachment.write("echo after-reattach\n");
		await seen(second.chunks, "after-reattach");
	});

	test("a mirror sees the output but cannot write or resize", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const control = await attach("control");
		const mirror = await attach("mirror");
		mirror.attachment.write("echo from-mirror\n");
		mirror.attachment.resize(10, 10);
		control.attachment.write("echo from-control\n");
		await seen(mirror.chunks, "from-control");
		expect(text(control.chunks)).not.toContain("from-mirror");
		expect(text(mirror.chunks)).not.toContain("from-mirror");
	});

	test("replay: false skips the kept output", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const first = await attach("control");
		first.attachment.write("echo old-output\n");
		await seen(first.chunks, "old-output");
		const chunks: Uint8Array[] = [];
		const second = await driver.attach(ID, {
			mode: "mirror",
			cols: 80,
			rows: 24,
			replay: false,
		});
		open.push(second);
		second.onData((chunk) => chunks.push(chunk));
		first.attachment.write("echo new-output\n");
		await seen(chunks, "new-output");
		expect(text(chunks)).not.toContain("old-output\r");
	});

	test("pause stops delivery until resume", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const { attachment, chunks } = await attach("control");
		attachment.pause();
		attachment.write("echo while-paused\n");
		await new Promise((resolve) => setTimeout(resolve, 300));
		expect(text(chunks)).not.toContain("while-paused");
		attachment.resume();
		await seen(chunks, "while-paused");
	});

	test("capture returns the last lines of output", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const { attachment, chunks } = await attach("control");
		attachment.write("echo line-one; echo line-two; echo line-three\n");
		await seen(chunks, "line-three");
		const all = await driver.capture(ID, 1000);
		expect(all).toContain("line-one\nline-two\nline-three");
		expect(all).not.toContain("\r");
		const tail = await driver.capture(ID, 2);
		expect(tail.split("\n")).toHaveLength(2);
	});

	test("kill ends the session and tells the attachments", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host" });
		const { exits } = await attach("control");
		await driver.kill(ID);
		expect(await driver.list()).toEqual([]);
		await vi.waitFor(() => expect(exits).toHaveLength(1), { timeout: WAIT_MS });
		await expect(
			driver.attach(ID, { mode: "control", cols: 80, rows: 24 }),
		).rejects.toThrow(/no such session/);
		await expect(driver.kill(ID)).resolves.toBeUndefined();
	});

	test("a session whose command exits is gone", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host", command: "echo done" });
		await vi.waitFor(async () => expect(await driver.list()).toEqual([]), {
			timeout: WAIT_MS,
		});
	});
});

describe("mock terminal driver: scripts and the pane directory (VS Code)", () => {
	test("a script runs on this machine with its words, stdin and a line callback", async () => {
		driver = createMockTerminal();
		const lines: string[] = [];
		const result = await driver.runScript?.({
			script: 'echo "one $1"; read x; echo "two $x"; echo err >&2; exit 2',
			args: ["a b"],
			stdin: "typed\n",
			onLine: (line) => lines.push(line),
		});
		expect(result).toEqual({
			code: 2,
			stdout: "one a b\ntwo typed\n",
			stderr: "err\n",
		});
		expect(lines).toEqual(["one a b", "two typed"]);
	});

	test("output without a newline does not grow without limit; lines after it still arrive", async () => {
		driver = createMockTerminal();
		const lines: string[] = [];
		const result = await driver.runScript?.({
			script: "head -c 2000000 /dev/zero | tr '\\\\0' a; echo; echo STEP done",
			onLine: (line) => lines.push(line),
			timeoutMs: 20_000,
		});
		expect(result?.code).toBe(0);
		expect(lines.at(-1)).toBe("STEP done");
		expect(Math.max(...lines.map((l) => l.length))).toBeLessThanOrEqual(
			256 * 1024,
		);
	});

	test("the pane directory is the session's working directory", async () => {
		driver = createMockTerminal();
		await driver.ensure({ id: ID, target: "host", cwd: "/tmp" });
		expect(await driver.paneCwd?.(ID)).toBe("/tmp");
		expect(await driver.paneCwd?.("zzzzzzzzzz")).toBeNull();
	});
});

describe("mock terminal driver: the forward between two unix sockets", () => {
	test("relays to the machine's socket, makes the local one 0660, replaces an old file, and removes it on close", async () => {
		driver = createMockTerminal();
		const dir = await mkdtemp(join(tmpdir(), "nv-"));
		const remote = join(dir, "r");
		const local = join(dir, "l.sock");
		const upstream = createServer((c) => c.pipe(c));
		await new Promise<void>((r) => upstream.listen(remote, () => r()));
		await writeFile(local, "stale");
		try {
			const tunnel = await driver.openTunnel?.({
				target: "host",
				localSocket: local,
				remoteSocket: remote,
			});
			expect((await stat(local)).mode & 0o777).toBe(0o660);
			const answer = await new Promise<string>((resolve, reject) => {
				const c = connect(local);
				c.once("error", reject);
				c.once("data", (d) => {
					resolve(d.toString());
					c.destroy();
				});
				c.write("ping");
			});
			expect(answer).toBe("ping");
			const exited = new Promise<void>((r) => tunnel?.onExit(() => r()));
			tunnel?.close();
			await exited;
			await vi.waitFor(async () =>
				expect(await stat(local).catch(() => null)).toBeNull(),
			);
			await expect(
				driver.openTunnel?.({
					target: "host",
					localSocket: "/etc/x y",
					remoteSocket: remote,
				}),
			).rejects.toThrow("not a socket path");
		} finally {
			upstream.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("the mock's reverse forward carries a connection from the machine's socket to neo's", async () => {
		driver = createMockTerminal();
		const dir = await mkdtemp("/tmp/cv-");
		const local = join(dir, "n.sock");
		const remote = join(dir, "r.sock");
		const received: string[] = [];
		const neo = createServer((c) => {
			c.on("data", (d) => received.push(d.toString()));
		});
		await new Promise<void>((r) => neo.listen(local, () => r()));
		try {
			const tunnel = await driver.openReverseTunnel?.({
				target: "host",
				remoteSocket: remote,
				localSocket: local,
			});
			expect((await stat(remote)).mode & 0o777).toBe(0o600);
			await new Promise<void>((resolve, reject) => {
				const c = connect(remote);
				c.once("error", reject);
				c.once("connect", () => c.write("x\n", () => resolve()));
			});
			await vi.waitFor(() => expect(received.join("")).toBe("x\n"));
			tunnel?.close();
		} finally {
			neo.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("the mock's reverse forward replaces a stale socket file and removes it on close", async () => {
		driver = createMockTerminal();
		const dir = await mkdtemp("/tmp/cv-");
		const local = join(dir, "n.sock");
		const remote = join(dir, "r.sock");
		const received: string[] = [];
		const neo = createServer((c) => {
			c.on("data", (d) => received.push(d.toString()));
		});
		await new Promise<void>((r) => neo.listen(local, () => r()));
		// a socket file left behind by a forward that was killed
		spawnSync(process.execPath, [
			"-e",
			"require('node:net').createServer().listen(process.argv[1], () => process.kill(process.pid, 'SIGKILL'))",
			remote,
		]);
		try {
			expect((await stat(remote)).isSocket()).toBe(true);
			const tunnel = await driver.openReverseTunnel?.({
				target: "host",
				remoteSocket: remote,
				localSocket: local,
			});
			await new Promise<void>((resolve, reject) => {
				const c = connect(remote);
				c.once("error", reject);
				c.once("connect", () => c.write("again\n", () => resolve()));
			});
			await vi.waitFor(() => expect(received.join("")).toBe("again\n"));
			const exited = new Promise<void>((r) => tunnel?.onExit(() => r()));
			tunnel?.close();
			await exited;
			await vi.waitFor(async () =>
				expect(await stat(remote).catch(() => null)).toBeNull(),
			);
		} finally {
			neo.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	test("the mock's reverse forward is refused when the key forbids forwarding: no socket, the forward ends and says why", async () => {
		driver = createMockTerminal(Date.now, { keyOptions: "restrict,pty" });
		const dir = await mkdtemp("/tmp/cv-");
		const local = join(dir, "n.sock");
		const remote = join(dir, "r.sock");
		const neo = createServer((c) => c.resume());
		await new Promise<void>((r) => neo.listen(local, () => r()));
		try {
			const tunnel = await driver.openReverseTunnel?.({
				target: "host",
				remoteSocket: remote,
				localSocket: local,
			});
			// sshd makes no socket for a refused -R, so a connect finds nothing
			expect(await stat(remote).catch(() => null)).toBeNull();
			const exit = await new Promise<{ code: number | null; stderr: string }>(
				(resolve) =>
					tunnel?.onExit((code, stderr) => resolve({ code, stderr })),
			);
			expect(exit.stderr).toMatch(/administratively prohibited/);
			expect(tunnel?.stderr()).toMatch(/administratively prohibited/);
			// a key that allows it still gets its socket
			driver = createMockTerminal(Date.now, {
				keyOptions: "restrict,pty,port-forwarding",
			});
			const ok = await driver.openReverseTunnel?.({
				target: "host",
				remoteSocket: remote,
				localSocket: local,
			});
			expect(await stat(remote).catch(() => null)).not.toBeNull();
			ok?.close();
		} finally {
			neo.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	// The options in front of neo's key decide, as in a real sshd: `restrict` alone also switches forwarding off.
	test.each([
		["restrict,pty", false],
		['from="127.0.0.1,::1",restrict,pty', false],
		["restrict,pty,no-port-forwarding", false],
		["restrict,pty,port-forwarding", true],
		['from="127.0.0.1,::1",restrict,pty,port-forwarding', true],
	])("a key with %j: forwarding works = %s", async (keyOptions, works) => {
		driver = createMockTerminal(Date.now, { keyOptions });
		const dir = await mkdtemp(join(tmpdir(), "nv-"));
		const remote = join(dir, "r");
		const local = join(dir, "l.sock");
		const upstream = createServer((c) => c.pipe(c));
		await new Promise<void>((r) => upstream.listen(remote, () => r()));
		try {
			const tunnel = await driver.openTunnel?.({
				target: "host",
				localSocket: local,
				remoteSocket: remote,
			});
			const answer = await new Promise<string>((resolve) => {
				const c = connect(local);
				let got = "";
				c.on("data", (d) => {
					got += d.toString();
					resolve(got);
				});
				c.once("close", () => resolve(got));
				c.once("error", () => resolve(got));
				c.write("ping");
			});
			expect(answer).toBe(works ? "ping" : "");
			// ssh stays up and says why on stderr; nothing ends the forward.
			if (works) expect(tunnel?.stderr()).toBe("");
			else
				expect(tunnel?.stderr()).toMatch(
					/channel 0: open failed: connect failed: open failed/,
				);
			tunnel?.close();
		} finally {
			upstream.close();
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("mock terminal driver: transcripts", () => {
	test("a symlink at the transcript path is not followed", async () => {
		const home = await mkdtemp(join(tmpdir(), "neo-mock-claude-link-"));
		try {
			const uuid = "11111111-1111-4111-8111-111111111111";
			const path = `.claude/projects/-work-demo/${uuid}.jsonl`;
			await mkdir(join(home, ".claude/projects/-work-demo"), {
				recursive: true,
			});
			await writeFile(join(home, "secret.txt"), "not a transcript\n");
			await symlink(join(home, "secret.txt"), join(home, path));
			driver = createMockTerminal(undefined, {
				env: { PATH: process.env.PATH, HOME: home },
			});
			await expect(
				driver.readClaudeTranscript?.({ path, from: 0, maxBytes: 100 }),
			).resolves.toBeNull();
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("a symlinked folder on the way to the transcript is not followed either, and a normal read still gives the bytes", async () => {
		const home = await mkdtemp(join(tmpdir(), "neo-mock-claude-parent-"));
		try {
			const uuid = "11111111-1111-4111-8111-111111111111";
			const file = `${uuid}.jsonl`;
			// the real folder, and one that is a link to it
			await mkdir(join(home, "elsewhere/-work-real"), { recursive: true });
			await writeFile(
				join(home, `elsewhere/-work-real/${file}`),
				"0123456789\n",
			);
			await mkdir(join(home, ".claude/projects"), { recursive: true });
			await symlink(
				join(home, "elsewhere/-work-real"),
				join(home, ".claude/projects/-work-link"),
			);
			await mkdir(join(home, ".claude/projects/-work-plain"), {
				recursive: true,
			});
			await writeFile(
				join(home, `.claude/projects/-work-plain/${file}`),
				"0123456789\n",
			);
			driver = createMockTerminal(undefined, {
				env: { PATH: process.env.PATH, HOME: home },
			});
			await expect(
				driver.readClaudeTranscript?.({
					path: `.claude/projects/-work-link/${file}`,
					from: 0,
					maxBytes: 100,
				}),
			).resolves.toBeNull();
			const from = await driver.readClaudeTranscript?.({
				path: `.claude/projects/-work-plain/${file}`,
				from: 3,
				maxBytes: 4,
			});
			expect(from?.bytes.toString()).toBe("3456");
			expect(from?.start).toBe(3);
			expect(from?.size).toBe(11);
			const end = await driver.readClaudeTranscript?.({
				path: `.claude/projects/-work-plain/${file}`,
				from: 0,
				maxBytes: 4,
				fromEnd: true,
			});
			expect(end?.bytes.toString()).toBe("789\n");
			expect(end?.start).toBe(7);
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("the mock reads a subagent transcript and refuses paths outside the two patterns", async () => {
		const home = await mkdtemp(join(tmpdir(), "neo-mock-claude-sub-"));
		try {
			const uuid = "11111111-1111-4111-8111-111111111111";
			const dir = `.claude/projects/-work-demo/${uuid}/subagents`;
			await mkdir(join(home, dir), { recursive: true });
			await writeFile(join(home, `${dir}/agent-scout1.jsonl`), "a\n");
			await writeFile(join(home, "secret.jsonl"), "SECRET\n");
			await symlink(
				join(home, "secret.jsonl"),
				join(home, `${dir}/agent-link.jsonl`),
			);
			driver = createMockTerminal(undefined, {
				env: { PATH: process.env.PATH, HOME: home },
			});
			const read = await driver.readClaudeTranscript?.({
				path: `${dir}/agent-scout1.jsonl`,
				from: 0,
				maxBytes: 10,
			});
			expect(read?.bytes.toString()).toBe("a\n");
			await expect(
				driver.readClaudeTranscript?.({
					path: `${dir}/agent-link.jsonl`,
					from: 0,
					maxBytes: 10,
				}),
			).resolves.toBeNull();
			for (const path of [
				`${dir}/agent-a;id.jsonl`,
				`${dir}/agent-.jsonl`,
				`${dir}/agent-a.meta.json`,
				".claude/teams/m3t/config.json",
			])
				await expect(
					driver.readClaudeTranscript?.({ path, from: 0, maxBytes: 10 }),
				).rejects.toMatchObject({ code: "INVALID" });
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});

	test("the mock reads a transcript under its HOME with the same script", async () => {
		const home = await mkdtemp(join(tmpdir(), "neo-mock-claude-"));
		try {
			const uuid = "11111111-1111-4111-8111-111111111111";
			const path = `.claude/projects/-work-demo/${uuid}.jsonl`;
			await mkdir(join(home, ".claude/projects/-work-demo"), {
				recursive: true,
			});
			await writeFile(join(home, path), "line one\nline two\n");
			driver = createMockTerminal(undefined, {
				env: { PATH: process.env.PATH, HOME: home },
			});
			const result = await driver.readClaudeTranscript?.({
				path,
				from: 9,
				maxBytes: 100,
			});
			expect(result).toMatchObject({ size: 18, start: 9 });
			expect(result?.bytes.toString()).toBe("line two\n");
			await expect(
				driver.readClaudeTranscript?.({
					path: `.claude/projects/-work-demo/22222222-2222-4222-8222-222222222222.jsonl`,
					from: 0,
					maxBytes: 10,
				}),
			).resolves.toBeNull();
			await expect(
				driver.readClaudeTranscript?.({
					path: "/etc/passwd",
					from: 0,
					maxBytes: 1,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		} finally {
			await rm(home, { recursive: true, force: true });
		}
	});
});

describe("mock terminal driver: a box as a target", () => {
	const BOX = "box-0a1b2c3d";
	const boxes = [
		{
			id: BOX,
			label: "box-2",
			kind: "box" as const,
			state: "available" as const,
		},
	];
	let refusal: Error | null = null;
	const resolved: string[] = [];

	const fresh = () => {
		resolved.length = 0;
		const d = createMockTerminal();
		d.useResolver?.({
			resolve: async (target) => {
				resolved.push(target);
				if (refusal) throw refusal;
				return {
					host: "192.168.1.20",
					port: 22,
					user: "user",
					hostKeyAlias: null,
				};
			},
			targets: async () => boxes,
		});
		return d;
	};

	afterEach(async () => {
		refusal = null;
		for (const target of [undefined, BOX])
			for (const session of await driver.list(target))
				if (session.id) await driver.kill(session.id, target);
	});

	test("the targets are the host and the boxes the resolver knows", async () => {
		driver = fresh();
		expect((await driver.targets?.())?.map((t) => t.id)).toEqual(["host", BOX]);
	});

	test("a session on a box is listed on the box only, and every call asks the resolver", async () => {
		driver = fresh();
		await driver.ensure({ id: ID, target: BOX });
		expect((await driver.list(BOX)).map((s) => s.id)).toEqual([ID]);
		expect(await driver.list()).toEqual([]);
		const attachment = await driver.attach(ID, {
			target: BOX,
			mode: "control",
			cols: 80,
			rows: 24,
		});
		attachment.close();
		expect(resolved.length).toBeGreaterThanOrEqual(3);
	});

	test("a box that is switched off or offline refuses what the real driver would refuse", async () => {
		driver = fresh();
		refusal = new Error("The terminal of box-2 is switched off");
		await expect(driver.ensure({ id: ID, target: BOX })).rejects.toThrow(
			"switched off",
		);
		await expect(driver.list(BOX)).rejects.toThrow("switched off");
		await expect(
			driver.attach(ID, { target: BOX, mode: "control", cols: 80, rows: 24 }),
		).rejects.toThrow("switched off");
		expect(await driver.list()).toEqual([]);
	});

	test("the host does not ask the resolver", async () => {
		driver = fresh();
		await driver.ensure({ id: ID, target: "host" });
		expect(resolved).toEqual([]);
	});
});
