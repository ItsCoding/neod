import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELPER_OPS, NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { LIMITS, type Limits } from "./limits.js";
import { createHelperServer, type ProtocolDeps, sanitise } from "./protocol.js";

let dir: string;
let closers: Array<() => void> = [];
let rigs = 0;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-helper-"));
});
afterEach(() => {
	for (const close of closers) close();
	closers = [];
	rmSync(dir, { recursive: true, force: true });
});

interface Rig {
	socket: string;
	audit: string[];
	calls: Array<{ op: string; args: unknown }>;
	active: () => number;
}

async function rig(
	over: {
		limits?: Partial<Limits>;
		handler?: (op: string, args: unknown) => Promise<unknown>;
		policy?: Pick<ProtocolDeps, "timeoutFor" | "redactArgs" | "clock">;
	} = {},
): Promise<Rig> {
	const audit: string[] = [];
	const calls: Rig["calls"] = [];
	const handlers = new Proxy(
		{},
		{
			get: (_t, op: string) => async (args: unknown) => {
				calls.push({ op, args });
				if (over.handler) return over.handler(op, args);
				if (op === "helper.ping") return { version: "9.9.9" };
				if (op === "qemu.log.tail") return { lines: ["a"], truncated: false };
				throw new Error("not scripted");
			},
		},
	) as Parameters<typeof createHelperServer>[0]["handlers"];
	const helper = createHelperServer({
		handlers,
		audit: (line) => audit.push(line),
		limits: { ...LIMITS, ...over.limits },
		...over.policy,
	});
	const socket = join(dir, `h${++rigs}.sock`);
	await new Promise<void>((resolve) => helper.server.listen(socket, resolve));
	closers.push(() => helper.server.close());
	return { socket, audit, calls, active: helper.active };
}

/** One connection: sends `text`, resolves with everything the helper sent back. */
function ask(socket: string, text: string | Buffer): Promise<string> {
	return new Promise((resolve, reject) => {
		const s = connect(socket);
		let out = "";
		s.on("data", (d) => {
			out += d.toString();
		});
		s.on("close", () => resolve(out));
		s.on("error", reject);
		s.write(text);
	});
}

const req = (op: string, args: unknown, id = "t1") =>
	`${JSON.stringify({ v: 1, id, op, args })}\n`;
const answer = (text: string) => JSON.parse(text.split("\n")[0] ?? "");

describe("helper protocol", () => {
	test("ping answers the version", async () => {
		const r = await rig();
		expect(answer(await ask(r.socket, req("helper.ping", {})))).toEqual({
			v: 1,
			id: "t1",
			ok: true,
			result: { version: "9.9.9" },
		});
	});

	test("only an operation that declares it may send more than 64 KiB (firmware state)", async () => {
		const r = await rig({ handler: async () => ({ ok: true }) });
		const data = Buffer.alloc(200 * 1024).toString("base64");
		const firmware = `{"v":1,"id":"x1","op":"vm.firmware.write","args":{"name":"w","uuid":"0c6f3a52-9d41-4a4e-8d57-3f6e7b1c2a10","step":"stage","nvram":"${data}"}}\n`;
		expect(answer(await ask(r.socket, firmware))).toMatchObject({ ok: true });
		// The same size under another operation, or an operation named late in the line, stays refused.
		const ping = `{"v":1,"id":"x2","op":"helper.ping","args":{},"pad":"${data}"}\n`;
		expect(answer(await ask(r.socket, ping))).toMatchObject({
			ok: false,
			error: { message: "The request is too large" },
		});
		const swapped = `{"v":1,"id":"x3","op":"vm.firmware.write","args":{},"pad":"${data}","op":"helper.ping"}\n`;
		expect(answer(await ask(r.socket, swapped))).toMatchObject({
			ok: false,
			error: { message: "The request is too large" },
		});
		const late = `{"v":1,"pad":"${data}","id":"x4","op":"vm.firmware.write","args":{}}\n`;
		expect(answer(await ask(r.socket, late))).toMatchObject({
			ok: false,
			error: { message: "The request is too large" },
		});
		expect(r.calls).toHaveLength(1);
	});

	test("oversize request is refused before parsing", async () => {
		const r = await rig();
		// Valid JSON in the first bytes, no newline: it must not be looked at.
		const big = `{"v":1,"id":"x","op":"helper.ping","args":{},"pad":"${"a".repeat(70 * 1024)}"}`;
		const out = answer(await ask(r.socket, big));
		expect(out).toMatchObject({
			ok: false,
			error: { code: "INVALID", message: "The request is too large" },
		});
		expect(r.calls).toEqual([]);
		// Also when the newline is in the same chunk.
		const out2 = answer(await ask(r.socket, `${big}\n`));
		expect(out2.error.message).toBe("The request is too large");
		expect(r.calls).toEqual([]);
	});

	test("a request just under the limit is read", async () => {
		const r = await rig();
		const pad = "a".repeat(LIMITS.maxRequestBytes - 200);
		const out = answer(
			await ask(
				r.socket,
				req("helper.ping", {}).replace('"args"', `"pad":"${pad}","args"`),
			),
		);
		expect(out.ok).toBe(true);
	});

	test("unknown op is INVALID", async () => {
		const r = await rig();
		for (const op of [
			"shell",
			"qemu.log.tail ",
			"helper.ping;id",
			"__proto__",
			"constructor",
			"toString",
		]) {
			const out = answer(await ask(r.socket, req(op, {})));
			expect(out, op).toMatchObject({
				ok: false,
				error: { code: "INVALID", message: "Unknown operation" },
			});
		}
		expect(r.calls).toEqual([]);
	});

	test("the allow-list is exactly these operations (reads, the mount units of 4.2a, the Notes bind, the firmware state of 4.3, neod's self-update and the hardware check)", () => {
		expect(Object.keys(HELPER_OPS).sort()).toEqual([
			"apt.check",
			"apt.log",
			"apt.needrestart.list",
			"apt.needrestart.restart",
			"apt.security.set",
			"apt.status",
			"apt.upgrade",
			"apt.upgrade.list",
			"autoupdate.bundle.create",
			"autoupdate.bundle.prune",
			"box.release",
			"box.terminal.set",
			"datadisk.attach",
			"datadisk.detach",
			"datadisk.eject",
			"datadisk.erase",
			"datadisk.folder",
			"datadisk.header",
			"datadisk.peek",
			"datadisk.restore",
			"datadisk.start",
			"datadisk.status",
			"datadisk.stop",
			"datadisk.unlock",
			"disk.drives",
			"disk.scan",
			"docker.store.copy",
			"docker.store.discard",
			"docker.store.leave",
			"docker.store.measure",
			"docker.store.remove",
			"docker.store.start",
			"docker.store.status",
			"docker.store.stop",
			"docker.store.switch",
			"drive.eject",
			"drive.format",
			"drive.health",
			"drive.mount",
			"drive.partition",
			"drive.unmount",
			"helper.ping",
			"host.name.set",
			"host.neod.restart",
			"host.ntp.set",
			"host.settings.check",
			"host.timezone.set",
			"hwcheck.cancel",
			"hwcheck.start",
			"hwcheck.status",
			"journal.boots",
			"journal.read",
			"machine.disk.fetch",
			"machine.disk.look",
			"memory.bind.start",
			"memory.bind.stop",
			"mount.list",
			"mount.remove",
			"mount.start",
			"mount.status",
			"mount.stop",
			"mount.write",
			"neo.self.restore",
			"neo.update.apply",
			"neo.update.kept",
			"neo.update.rollback",
			"neo.update.stage",
			"notes.bind.start",
			"notes.bind.stop",
			"power.read",
			"preboot.attempts",
			"preboot.refresh",
			"preboot.status",
			"proc.files",
			"proc.sample",
			"proc.sockets",
			"proc.top",
			"qemu-img.info",
			"qemu.log.tail",
			"service.restart",
			"smart.read",
			"statelock.lockout.check",
			"statelock.tls.sync",
			"system-move.erase-old",
			"system-move.erase-plan",
			"system.poweroff",
			"system.reboot",
			"tailscale.routes.set",
			"vm.firmware.read",
			"vm.firmware.write",
		]);
	});

	test.each([
		["a path with ../", "../x"],
		["a slash", "a/b"],
		["a leading dash", "-rf"],
		["a newline", "a\nb"],
		["201 characters", "a".repeat(201)],
		["a Caddy placeholder", "x{file./etc/shadow}"],
		["an empty name", ""],
		["a NUL", "a\u0000b"],
	])("hostile domain names are INVALID: %s", async (_name, domain) => {
		const r = await rig();
		const out = answer(
			await ask(r.socket, req("qemu.log.tail", { domain, lines: 10 })),
		);
		expect(out).toMatchObject({ ok: false, error: { code: "INVALID" } });
		// never echoes a long input back
		expect(JSON.stringify(out).length).toBeLessThan(600);
		expect(r.calls).toEqual([]);
	});

	test.each([
		["lines 0", { domain: "a", lines: 0 }],
		["lines 2001", { domain: "a", lines: 2001 }],
		["lines 1.5", { domain: "a", lines: 1.5 }],
		["lines as text", { domain: "a", lines: "10" }],
		["an extra key", { domain: "a", lines: 10, path: "/etc/shadow" }],
		["no args", undefined],
	])("bad arguments are INVALID: %s", async (_name, args) => {
		const r = await rig();
		const out = answer(await ask(r.socket, req("qemu.log.tail", args)));
		expect(out.error.code).toBe("INVALID");
		expect(r.calls).toEqual([]);
	});

	test("a qemu-img volume must be a plain image name in neo-vms", async () => {
		const r = await rig();
		for (const args of [
			{ pool: "neo-iso", volume: "a.qcow2" },
			{ pool: "neo-vms", volume: "../a" },
			{ pool: "neo-vms", volume: "/etc/passwd" },
			{ pool: "neo-vms", volume: "-f" },
			{ pool: "neo-vms", volume: "a b" },
		]) {
			const out = answer(await ask(r.socket, req("qemu-img.info", args)));
			expect(out.error.code, JSON.stringify(args)).toBe("INVALID");
		}
		expect(r.calls).toEqual([]);
	});

	test.each([
		["not JSON", "hello\n"],
		["an array", "[1]\n"],
		[
			"a wrong version",
			`${JSON.stringify({ v: 2, id: "a", op: "helper.ping", args: {} })}\n`,
		],
		[
			"a bad id",
			`${JSON.stringify({ v: 1, id: "a b", op: "helper.ping", args: {} })}\n`,
		],
		["no op", `${JSON.stringify({ v: 1, id: "a", args: {} })}\n`],
	])("a malformed request is INVALID: %s", async (_name, text) => {
		const r = await rig();
		const out = answer(await ask(r.socket, text));
		expect(out).toMatchObject({ ok: false, error: { code: "INVALID" } });
		expect(r.calls).toEqual([]);
	});

	test("a request without a newline is incomplete once the client is done", async () => {
		const r = await rig();
		const out = await new Promise<string>((resolve) => {
			const s = connect(r.socket);
			let text = "";
			s.on("data", (d) => {
				text += d.toString();
			});
			s.on("close", () => resolve(text));
			s.end('{"v":1,"id":"a","op":"helper.ping","args":{}}');
		});
		expect(answer(out).error.message).toBe("The request is incomplete");
	});

	test("one request per connection: later lines are ignored", async () => {
		const r = await rig();
		const out = await ask(
			r.socket,
			req("helper.ping", {}) + req("helper.ping", {}, "t2"),
		);
		expect(out.trim().split("\n")).toHaveLength(1);
		expect(r.calls).toHaveLength(1);
	});

	test("a slow request is answered with UNAVAILABLE after the limit", async () => {
		const r = await rig({
			limits: { requestTimeoutMs: 100 },
			handler: () => new Promise(() => {}),
		});
		const out = answer(await ask(r.socket, req("helper.ping", {})));
		expect(out).toMatchObject({
			ok: false,
			error: { code: "UNAVAILABLE", message: "The request took too long" },
		});
	});

	test("at most 4 connections work at once; the fifth is told it is busy", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const r = await rig({
			handler: async () => {
				await gate;
				return { version: "v" };
			},
		});
		const first = Array.from({ length: 4 }, () =>
			ask(r.socket, req("helper.ping", {})),
		);
		await new Promise((done) => setTimeout(done, 100));
		expect(r.active()).toBe(4);
		const fifth = answer(await ask(r.socket, req("helper.ping", {})));
		expect(fifth).toMatchObject({
			ok: false,
			error: { code: "UNAVAILABLE", message: "neo-helper is busy" },
		});
		release();
		for (const out of await Promise.all(first))
			expect(answer(out).ok).toBe(true);
		await new Promise((done) => setTimeout(done, 50));
		expect(r.active()).toBe(0);
	});

	test("a NeoError of an operation keeps its code; any other error is a plain INTERNAL", async () => {
		const r = await rig({
			handler: async (op) => {
				if (op === "helper.ping")
					throw new NeoError("NOT_FOUND", "Nothing there to read");
				throw new TypeError("secret detail at /var/lib/x");
			},
		});
		expect(answer(await ask(r.socket, req("helper.ping", {})))).toMatchObject({
			error: { code: "NOT_FOUND", message: "Nothing there to read" },
		});
		const internal = await ask(
			r.socket,
			req("qemu.log.tail", { domain: "a", lines: 1 }),
		);
		expect(answer(internal)).toMatchObject({
			error: { code: "INTERNAL", message: "The helper failed" },
		});
		expect(internal).not.toContain("secret detail");
	});

	test("the journal line of an unexpected error carries the errno code, not the paths or the caller's text", async () => {
		const r = await rig({
			handler: async () => {
				throw Object.assign(
					new Error("EROFS: read-only file system, open '/var/lib/x/y\nz'"),
					{ code: "EROFS", syscall: "open" },
				);
			},
		});
		const out = await ask(
			r.socket,
			req("qemu.log.tail", { domain: "a", lines: 1 }),
		);
		expect(answer(out)).toMatchObject({ error: { code: "INTERNAL" } });
		expect(out).not.toContain("EROFS");
		const line = r.audit[0] ?? "";
		expect(line).toContain("error=Error errno=EROFS syscall=open");
		expect(line).toContain("read-only file system");
		expect(line).not.toContain("/var/lib/x");
		expect([...line].some((c) => c.charCodeAt(0) < 32)).toBe(false);
	});

	test("an answer that does not fit its schema is not sent", async () => {
		const r = await rig({
			handler: async () => ({ version: 5, extra: "x".repeat(10) }),
		});
		const out = answer(await ask(r.socket, req("helper.ping", {})));
		expect(out).toMatchObject({ ok: false, error: { code: "INTERNAL" } });
	});

	test("every request is one journal line with op, sanitised args, result and time", async () => {
		const r = await rig();
		await ask(r.socket, req("qemu.log.tail", { domain: "vm1", lines: 5 }));
		await ask(
			r.socket,
			req("qemu.log.tail", { domain: "a\nb".repeat(100), lines: 5 }),
		);
		await ask(r.socket, req("rm", { path: "/" }));
		await ask(r.socket, "garbage\n");
		expect(r.audit).toHaveLength(4);
		expect(r.audit[0]).toMatch(
			/^neo-helper op=qemu\.log\.tail args=\{"domain":"vm1","lines":5\} ok=true ms=\d+$/,
		);
		expect(r.audit[1]).toMatch(/ok=false code=INVALID ms=\d+$/);
		expect(r.audit[2]).toMatch(
			/^neo-helper op=rm ok=false code=INVALID ms=\d+$/,
		);
		expect(r.audit[3]).toMatch(
			/^neo-helper op=\? ok=false code=INVALID ms=\d+$/,
		);
		for (const line of r.audit) {
			expect([...line].some((c) => c.charCodeAt(0) < 32)).toBe(false);
			expect(line.length).toBeLessThan(400);
		}
	});
});

describe("per-operation timeout", () => {
	test("an operation with a shorter timer of its own is killed by that timer", async () => {
		const r = await rig({
			limits: { requestTimeoutMs: 5000 },
			policy: { timeoutFor: (op) => (op === "helper.ping" ? 100 : undefined) },
			handler: () => new Promise(() => {}),
		});
		const started = Date.now();
		const out = answer(await ask(r.socket, req("helper.ping", {})));
		expect(out).toMatchObject({
			id: "t1",
			ok: false,
			error: { code: "UNAVAILABLE", message: "The request took too long" },
		});
		expect(Date.now() - started).toBeLessThan(2000);
		expect(r.audit[0]).toMatch(
			/^neo-helper op=helper\.ping .*code=UNAVAILABLE/,
		);
	});

	test("an operation may declare a timer longer than the default", async () => {
		const r = await rig({
			limits: { requestTimeoutMs: 100 },
			policy: { timeoutFor: (op) => (op === "helper.ping" ? 3000 : undefined) },
			handler: async () => {
				await new Promise((done) => setTimeout(done, 400));
				return { version: "slow" };
			},
		});
		expect(answer(await ask(r.socket, req("helper.ping", {})))).toMatchObject({
			ok: true,
			result: { version: "slow" },
		});
		// Another operation without its own timer still gets the default.
		const r2 = await rig({
			limits: { requestTimeoutMs: 100 },
			policy: { timeoutFor: (op) => (op === "helper.ping" ? 3000 : undefined) },
			handler: () => new Promise(() => {}),
		});
		const out = answer(
			await ask(r2.socket, req("qemu.log.tail", { domain: "a", lines: 1 })),
		);
		expect(out.error.message).toBe("The request took too long");
	});

	test("the default timer still covers a request that never completes its line", async () => {
		const r = await rig({
			limits: { requestTimeoutMs: 100 },
			policy: { timeoutFor: () => 5000 },
		});
		const out = answer(await ask(r.socket, '{"v":1,"id":"x"'));
		expect(out.error.message).toBe("The request took too long");
	});
});

describe("redaction of arguments in the journal", () => {
	const hide = (_op: string, args: unknown) => ({
		...(args as object),
		domain: "[hidden]",
	});

	test("a redaction hook rewrites the arguments of a successful request", async () => {
		const r = await rig({ policy: { redactArgs: hide } });
		await ask(
			r.socket,
			req("qemu.log.tail", { domain: "vm-secret", lines: 5 }),
		);
		expect(r.audit[0]).toContain('"domain":"[hidden]"');
		expect(r.audit[0]).not.toContain("vm-secret");
	});

	test("the UEFI and TPM state a stage carries never reaches the journal, not even its first bytes (fix round 3)", async () => {
		const r = await rig({ handler: async () => ({ ok: true }) });
		const nvram = Buffer.from("NVRAMSECRETNVRAMSECRET").toString("base64");
		const tpm = Buffer.from("TPMSECRETTPMSECRET").toString("base64");
		await ask(
			r.socket,
			req("vm.firmware.write", {
				name: "w",
				uuid: "0c6f3a52-9d41-4a4e-8d57-3f6e7b1c2a10",
				step: "stage",
				nvram,
				tpm: [{ name: "tpm2-00.permall", data: tpm }],
			}),
		);
		expect(r.audit).toHaveLength(1);
		expect(r.audit[0]).toContain("vm.firmware.write");
		for (const secret of [nvram, tpm])
			expect(r.audit[0]).not.toContain(secret.slice(0, 8));
	});

	test("the drive id of drive.health, which can hold the serial number, is in the journal as a hash only", async () => {
		const r = await rig({
			handler: async () => {
				throw new NeoError("CONFLICT", "That drive is being read already");
			},
		});
		await ask(
			r.socket,
			req("drive.health", { driveId: "Example-SERIAL123-500" }),
		);
		await ask(r.socket, req("drive.health", { driveId: "SERIAL123", x: 1 }));
		expect(r.audit).toHaveLength(2);
		for (const line of r.audit) {
			expect(line).toMatch(/op=drive\.health args=\{"drive":"[0-9a-f]{12}"\} /);
			expect(line).not.toContain("SERIAL");
		}
	});

	test("the other drive operations hash the id too and still say what they were asked to do", async () => {
		const r = await rig({
			handler: async () => {
				throw new NeoError("CONFLICT", "That drive is in use");
			},
		});
		const driveId = "Example-SERIAL123-500";
		const expectDigest = "a".repeat(32);
		const pinned = { driveId, expect: expectDigest };
		const calls = [
			["drive.mount", { partition: "/dev/sda1", ...pinned }],
			["drive.unmount", { partition: "/dev/sda1", ...pinned }],
			["drive.eject", pinned],
			[
				"drive.format",
				{ target: "/dev/sda1", fs: "ext4", label: "data", ...pinned },
			],
			[
				"drive.partition",
				{
					table: "gpt",
					parts: [{ sizeBytes: "rest", fs: "ext4", label: "data" }],
					...pinned,
				},
			],
		] as const;
		for (const [op, args] of calls) await ask(r.socket, req(op, args));
		expect(r.audit).toHaveLength(calls.length);
		for (const [i, line] of r.audit.entries()) {
			expect(line).toContain(`op=${calls[i]?.[0]} args={"drive":"`);
			expect(line).toMatch(/"drive":"[0-9a-f]{12}"/);
			expect(line).not.toContain("SERIAL");
		}
		expect(r.audit[0]).toContain('"partition":"/dev/sda1"');
		expect(r.audit[3]).toContain('"target":"/dev/sda1","fs":"ext4"');
	});

	test("also when the operation fails and when the arguments are refused", async () => {
		const r = await rig({
			policy: { redactArgs: hide },
			handler: async () => {
				throw new NeoError("NOT_FOUND", "Nothing there to read");
			},
		});
		await ask(
			r.socket,
			req("qemu.log.tail", { domain: "vm-secret", lines: 5 }),
		);
		await ask(
			r.socket,
			req("qemu.log.tail", { domain: "../vm-secret", lines: 5 }),
		);
		await ask(
			r.socket,
			req("qemu.log.tail", { domain: "vm-secret", lines: 5 }),
		);
		expect(r.audit).toHaveLength(3);
		for (const line of r.audit) expect(line).not.toContain("vm-secret");
	});

	test("a hook that throws leaves no arguments in the line, and the request still gets its answer", async () => {
		const r = await rig({
			policy: {
				redactArgs: () => {
					throw new Error("boom");
				},
			},
		});
		const out = answer(
			await ask(
				r.socket,
				req("qemu.log.tail", { domain: "vm-secret", lines: 5 }),
			),
		);
		expect(out.ok).toBe(true);
		expect(r.audit[0]).toMatch(
			/^neo-helper op=qemu\.log\.tail args=\? ok=true/,
		);
	});

	test("without a hook, text that looks like a secret is still masked in the line", async () => {
		const r = await rig();
		await ask(
			r.socket,
			req("qemu.log.tail", { domain: "x password=hunter2hunter2", lines: 5 }),
		);
		await ask(
			r.socket,
			req("qemu.log.tail", {
				domain:
					"-----BEGIN RSA PRIVATE KEY----- MIIEabc -----END RSA PRIVATE KEY-----",
				lines: 5,
			}),
		);
		for (const line of r.audit) {
			expect(line).not.toContain("hunter2hunter2");
			expect(line).not.toContain("MIIEabc");
			expect(line).toContain("[redacted]");
		}
	});
});

describe("sanitise", () => {
	test("control characters go, long values are cut", () => {
		// JSON escapes them as text, so no raw control character reaches the journal.
		expect(sanitise({ a: "x\ny\u0000" }, 80)).toBe('{"a":"x\\ny\\u0000"}');
		expect(sanitise("a\u0007b", 80)).toBe('"a\\u0007b"');
		expect(sanitise({ a: "q".repeat(500) }, 20)).toBe(
			`{"a":"${"q".repeat(20)}..."}`,
		);
		expect(sanitise(undefined, 80)).toBe("-");
	});
});

describe("the journal of a periodic read", () => {
	test("the process overview's look writes no journal line when it works (it runs every 10 s), a refused one does", async () => {
		const r = await rig({
			handler: async () => ({
				sampledAt: 1,
				monotonicMs: 1,
				cpuCount: 1,
				memTotalBytes: 1,
				totalProcesses: 0,
				truncated: false,
				processes: [],
				details: [],
			}),
		});
		expect(
			answer(await ask(r.socket, req("proc.sample", { describe: [] }))),
		).toMatchObject({ ok: true });
		expect(r.audit).toEqual([]);
		await ask(r.socket, req("proc.sample", { describe: [-1] }));
		expect(r.audit).toHaveLength(1);
		expect(r.audit[0]).toMatch(/op=proc\.sample .*ok=false code=INVALID/);
	});

	test("the look at the sockets writes no journal line when it works, and no socket number when it is refused", async () => {
		const r = await rig({
			handler: async () => ({ found: [], truncated: false }),
		});
		expect(
			answer(await ask(r.socket, req("proc.sockets", { inodes: [81234] }))),
		).toMatchObject({ ok: true });
		expect(r.audit).toEqual([]);
		await ask(r.socket, req("proc.sockets", { inodes: [81234, -1] }));
		expect(r.audit).toHaveLength(1);
		expect(r.audit[0]).toMatch(/op=proc\.sockets .*ok=false code=INVALID/);
		expect(r.audit[0]).toContain('args={"inodes":2}');
		expect(r.audit[0]).not.toContain("81234");
	});

	test("a successful power.read writes no journal line (it runs every round), a failing one and a refused one do", async () => {
		const state = { fail: false };
		const r = await rig({
			handler: async (op) => {
				if (op !== "power.read") throw new Error("not scripted");
				if (state.fail)
					throw new NeoError(
						"UNAVAILABLE",
						"The power counters could not be read",
					);
				return { domains: [] };
			},
		});
		const ok = answer(await ask(r.socket, req("power.read", {})));
		expect(ok).toMatchObject({ ok: true });
		expect(r.audit).toEqual([]);
		state.fail = true;
		expect(answer(await ask(r.socket, req("power.read", {})))).toMatchObject({
			ok: false,
		});
		expect(r.audit).toHaveLength(1);
		expect(r.audit[0]).toMatch(/op=power\.read .*ok=false code=UNAVAILABLE/);
		// an argument is refused before the operation runs: that is journaled too
		await ask(r.socket, req("power.read", { path: "/etc" }));
		expect(r.audit).toHaveLength(2);
		expect(r.audit[1]).toMatch(/ok=false code=INVALID/);
	});

	test("a successful disk.drives writes no journal line (the Drives page asks every 5 s), a failing one does", async () => {
		const state = { fail: false };
		const r = await rig({
			handler: async (op) => {
				if (op !== "disk.drives") throw new Error("not scripted");
				if (state.fail)
					throw new NeoError("UNAVAILABLE", "lsblk could not list the drives");
				return { drives: [], at: 1 };
			},
		});
		expect(answer(await ask(r.socket, req("disk.drives", {})))).toMatchObject({
			ok: true,
		});
		expect(r.audit).toEqual([]);
		state.fail = true;
		await ask(r.socket, req("disk.drives", {}));
		expect(r.audit).toHaveLength(1);
		expect(r.audit[0]).toMatch(/op=disk\.drives .*ok=false code=UNAVAILABLE/);
	});

	test("every other successful operation still writes its line", async () => {
		const r = await rig();
		await ask(r.socket, req("helper.ping", {}));
		await ask(r.socket, req("qemu.log.tail", { domain: "a", lines: 1 }));
		expect(r.audit).toHaveLength(2);
		expect(r.audit[0]).toMatch(/op=helper\.ping .*ok=true/);
	});
});

describe("the reader of the log writes nothing it would read next", () => {
	const PAGE = {
		entries: [],
		more: false,
		stopped: null,
		lookedTo: null,
		older: null,
		newer: null,
		own: 0,
	};
	const asking = (more: object = {}) =>
		`${JSON.stringify({
			v: 1,
			id: "r1",
			op: "journal.read",
			args: {
				source: "all",
				priority: 7,
				limit: 1,
				boot: 0,
				grep: "what-I-look-for",
				...more,
			},
		})}\n`;

	test("not when it answers, nor when it refuses", async () => {
		const ok = await rig({ handler: async () => PAGE });
		expect(answer(await ask(ok.socket, asking()))).toMatchObject({ ok: true });
		expect(ok.audit).toEqual([]);

		const busy = await rig({
			handler: async () => {
				throw new NeoError("UNAVAILABLE", "Too many log reads at once");
			},
		});
		expect(answer(await ask(busy.socket, asking()))).toMatchObject({
			error: { message: "Too many log reads at once" },
		});
		expect(
			answer(await ask(busy.socket, asking({ unit: "ssh.service" }))),
		).toMatchObject({ error: { code: "INVALID" } });
		expect(busy.audit).toEqual([]);
	});

	test("a bug in it is one line a minute, without what was looked for", async () => {
		let now = 1_000_000;
		const broken = await rig({
			handler: async () => {
				throw new Error("x");
			},
			policy: { clock: () => now },
		});
		for (let i = 0; i < 8; i++) {
			await ask(broken.socket, asking());
			now += 10_000;
		}
		expect(broken.audit).toHaveLength(2);
		expect(broken.audit[0]).toContain('args={"source":"all"}');
		expect(broken.audit.join()).not.toContain("what-I-look-for");
	});
});
