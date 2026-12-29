import { describe, expect, test } from "vitest";
import {
	AGENT_HELPER_OPS,
	AGENT_MAX_LINE_BYTES,
	AGENT_OPS,
	AgentControlOut,
	AgentHello,
	AgentOpen,
	AgentRequest,
	BOX_RELEASE_LIMITS,
	BoxId,
	BoxInfo,
	isCoreOp,
	parseWireLine,
	ReleasePutDone,
} from "./boxes.js";
import { NEO_RELEASE, NEO_UPDATE } from "./neo-update.js";

const hello = {
	v: 1,
	release: "2026.12.20-1",
	machineId: "0123456789abcdef0123456789abcdef",
	role: "worker",
};

describe("BoxId", () => {
	test("is local or box- plus 8 hex", () => {
		expect(BoxId.safeParse("local").success).toBe(true);
		expect(BoxId.safeParse("box-0a1b2c3d").success).toBe(true);
		for (const bad of [
			"box-0A1B2C3D",
			"box-0a1b2c3",
			"box-0a1b2c3d4",
			"box-",
			"Local",
			"box-0a1b2c3g",
			"",
		])
			expect(BoxId.safeParse(bad).success, bad).toBe(false);
	});
});

describe("AgentHello", () => {
	test("accepts a version 1 worker hello", () => {
		expect(AgentHello.safeParse(hello).success).toBe(true);
	});

	test("refuses another protocol version, role, extra key or odd release", () => {
		expect(AgentHello.safeParse({ ...hello, v: 2 }).success).toBe(false);
		expect(AgentHello.safeParse({ ...hello, role: "primary" }).success).toBe(
			false,
		);
		expect(AgentHello.safeParse({ ...hello, extra: 1 }).success).toBe(false);
		expect(AgentHello.safeParse({ ...hello, release: "a b" }).success).toBe(
			false,
		);
		expect(AgentHello.safeParse({ ...hello, machineId: "xyz" }).success).toBe(
			false,
		);
	});
});

describe("AgentOpen and AgentRequest", () => {
	test("each kind names its operation in the first line", () => {
		expect(AgentOpen.safeParse({ kind: "control" }).success).toBe(true);
		expect(
			AgentOpen.safeParse({ kind: "call", op: "helper.call", args: {} })
				.success,
		).toBe(true);
		expect(
			AgentOpen.safeParse({ kind: "stream", op: "x.y", args: null }).success,
		).toBe(true);
	});

	test("refuses a missing, odd or extra field", () => {
		expect(AgentOpen.safeParse({ kind: "call", args: {} }).success).toBe(false);
		expect(AgentOpen.safeParse({ kind: "call", op: "Bad Op" }).success).toBe(
			false,
		);
		expect(AgentOpen.safeParse({ kind: "shell" }).success).toBe(false);
		expect(
			AgentOpen.safeParse({ kind: "control", op: "box.ping" }).success,
		).toBe(false);
		expect(
			AgentRequest.safeParse({ id: -1, op: "box.ping", args: {} }).success,
		).toBe(false);
		expect(
			AgentRequest.safeParse({ id: 1, op: "../etc", args: {} }).success,
		).toBe(false);
	});
});

describe("AgentControlOut", () => {
	test("accepts replies, errors, events and a fatal reason", () => {
		for (const line of [
			{ id: 1, ok: true, result: { t: 1 } },
			{ id: 1, ok: false, error: { code: "NOT_FOUND", message: "no" } },
			{ event: { topic: "x.y", data: [1] } },
			{ fatal: { code: "INVALID", message: "line too long" } },
		])
			expect(AgentControlOut.safeParse(line).success).toBe(true);
	});

	test("refuses an unknown error code and a mixed shape", () => {
		expect(
			AgentControlOut.safeParse({
				id: 1,
				ok: false,
				error: { code: "NOPE", message: "x" },
			}).success,
		).toBe(false);
		expect(
			AgentControlOut.safeParse({
				id: 1,
				ok: true,
				error: { code: "INTERNAL", message: "x" },
			}).success,
		).toBe(false);
	});
});

describe("AGENT_OPS", () => {
	test("lists the operations of this milestone, core ones marked", () => {
		// the operations of the first phase; the vm.* ones (phase 2) are in box-vm.ts, the docker.*, stack.* and job.* ones
		// (phase 3) below
		expect(
			Object.keys(AGENT_OPS)
				.filter((op) => !op.startsWith("vm.") && !op.startsWith("docker."))
				.sort(),
		).toEqual([
			// Activity reads a box: nothing here changes anything there
			"activity.procs",
			"activity.read",
			"activity.sockets",
			"activity.tcp",
			"box.info",
			"box.ping",
			"disk.counters",
			// the walk of one file system, by the box's own helper: it reads names and sizes and changes nothing
			"disk.scan",
			"helper.call",
			"job.cancel",
			"job.forget",
			"job.list",
			"job.log",
			"job.status",
			"net.sink",
			"net.source",
			"ops.facts",
			"release.apply",
			"release.put",
			"release.rollback",
			"release.status",
			"stack.apply.start",
			"stack.check",
			"terminal.info",
		]);
		// a unit that runs while this server is updated is still followed and cancelled; an older box takes no new stack
		for (const op of Object.keys(AGENT_OPS))
			if (op.startsWith("job.")) expect(isCoreOp(op), op).toBe(true);
			else if (op.startsWith("stack.")) expect(isCoreOp(op), op).toBe(false);
		for (const op of Object.keys(AGENT_OPS))
			if (/^(vm|docker|activity)\./.test(op)) expect(isCoreOp(op)).toBe(false);
		// a fixed list: nothing runs a spec, builds an image, or creates a volume or a network on a box
		expect(
			Object.keys(AGENT_OPS)
				.filter((op) => op.startsWith("docker."))
				.sort(),
		).toEqual([
			"docker.container",
			"docker.container.action",
			"docker.containers",
			"docker.disk",
			"docker.exec",
			"docker.image.prune",
			"docker.image.pull",
			"docker.image.remove",
			"docker.images",
			"docker.info",
			"docker.logs",
			"docker.networks",
			"docker.shell",
			"docker.stats",
			"docker.volume.remove",
			"docker.volume.sizes",
			"docker.volumes",
		]);
		expect(isCoreOp("disk.scan")).toBe(false);
		expect(isCoreOp("box.info")).toBe(true);
		expect(isCoreOp("box.ping")).toBe(true);
		expect(isCoreOp("helper.call")).toBe(false);
		expect(isCoreOp("no.such")).toBe(false);
	});

	test("ops.facts is a plain request without arguments, not one an older release is asked for", () => {
		expect(AGENT_OPS["ops.facts"]).not.toHaveProperty("mode");
		expect(isCoreOp("ops.facts")).toBe(false);
		expect(
			AGENT_OPS["ops.facts"].args.safeParse({ units: ["ssh.service"] }).success,
		).toBe(false);
	});

	test("disk.counters is a plain request without arguments, not one an older release is asked for", () => {
		expect(AGENT_OPS["disk.counters"]).not.toHaveProperty("mode");
		expect(isCoreOp("disk.counters")).toBe(false);
		expect(
			AGENT_OPS["disk.counters"].args.safeParse({ root: "/" }).success,
		).toBe(false);
	});

	test("of the drive operations only the one that reads health is open to another box", () => {
		expect(AGENT_HELPER_OPS.filter((op) => op.startsWith("drive."))).toEqual([
			"drive.health",
		]);
		for (const op of [
			"drive.mount",
			"drive.unmount",
			"drive.eject",
			"drive.format",
			"drive.partition",
		])
			expect(AGENT_HELPER_OPS).not.toContain(op);
		// A second box has no data disks: none of their operations is open to the first one.
		expect(AGENT_HELPER_OPS.filter((op) => op.startsWith("datadisk."))).toEqual(
			[],
		);
	});

	test("the helper allow-list names the ping, reboot, switch off, a service's restart, the log, release, the terminal switch and the hardware check", () => {
		expect(AGENT_HELPER_OPS).toEqual([
			"helper.ping",
			"system.reboot",
			"system.poweroff",
			"service.restart",
			"journal.read",
			"journal.boots",
			"box.release",
			"box.terminal.set",
			"vm.firmware.read",
			"vm.firmware.write",
			"qemu.log.tail",
			"qemu-img.info",
			"hwcheck.start",
			"hwcheck.status",
			"hwcheck.cancel",
			"smart.read",
			"disk.drives",
			"drive.health",
		]);
	});

	test("box.info checks its result", () => {
		const info = {
			hostName: "box-2",
			os: "Debian GNU/Linux 13 (trixie)",
			kernel: "6.12.0",
			uptimeSeconds: 12,
			threads: 4,
			memoryBytes: 8_000_000_000,
			diskFreeBytes: 100_000_000,
			mac: "02:00:00:00:00:01",
			address: "192.168.1.20",
		};
		expect(BoxInfo.safeParse(info).success).toBe(true);
		expect(
			BoxInfo.safeParse({ ...info, mac: null, address: null }).success,
		).toBe(true);
		expect(BoxInfo.safeParse({ ...info, mac: "nope" }).success).toBe(false);
		expect(BoxInfo.safeParse({ ...info, threads: 0 }).success).toBe(false);
		expect(BoxInfo.safeParse({ ...info, secret: "x" }).success).toBe(false);
		// a box of an older release does not send the field
		expect(BoxInfo.parse(info).docker).toBeNull();
		const docker = { version: "28.5.1", compose: "2.40.3-desktop.1" };
		expect(BoxInfo.parse({ ...info, docker }).docker).toEqual(docker);
		expect(BoxInfo.parse({ ...info, docker: null }).docker).toBeNull();
		// a box whose owner left Docker out says so
		expect(BoxInfo.parse({ ...info, docker: "off" }).docker).toBe("off");
		expect(BoxInfo.safeParse({ ...info, docker: "on" }).success).toBe(false);
		for (const bad of [
			{ version: "28.5.1" },
			{ ...docker, extra: "x" },
			{ ...docker, version: "" },
			{ ...docker, version: `1${"0".repeat(64)}` },
			{ ...docker, compose: "2.40<script>" },
			{ ...docker, compose: "2.40\nmore" },
			"28.5.1",
		])
			expect(
				BoxInfo.safeParse({ ...info, docker: bad }).success,
				JSON.stringify(bad),
			).toBe(false);
	});
});

describe("parseWireLine", () => {
	test("returns the value of a valid line", () => {
		const r = parseWireLine(JSON.stringify(hello), AgentHello);
		expect(r).toEqual({ ok: true, value: hello });
	});

	test("refuses a line over the size limit without echoing it", () => {
		const big = JSON.stringify({
			...hello,
			release: "x".repeat(AGENT_MAX_LINE_BYTES),
		});
		const r = parseWireLine(big, AgentHello);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toBe("line too long");
	});

	test("counts bytes, not characters", () => {
		const wide = "\u00e9".repeat(AGENT_MAX_LINE_BYTES / 2 + 1);
		const r = parseWireLine(JSON.stringify(wide), AgentHello);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.reason).toBe("line too long");
	});

	test("refuses malformed JSON, a wrong shape and a wrong version", () => {
		const bad = parseWireLine("{nope", AgentHello);
		expect(bad).toEqual({ ok: false, reason: "not JSON" });
		const shape = parseWireLine('{"v":1}', AgentHello);
		expect(shape).toEqual({ ok: false, reason: "unexpected message" });
		const version = parseWireLine(
			JSON.stringify({ ...hello, v: 2 }),
			AgentHello,
		);
		expect(version).toEqual({ ok: false, reason: "unexpected message" });
	});
});

describe("the release operations", () => {
	const sha = "a".repeat(64);
	const put = {
		sha256: sha,
		bytes: 10,
		manifest: '{"format":"neo-release"}',
		signature: "untrusted comment: signature",
	};

	test("all four are core operations: a newer box must still be able to update an older one", () => {
		for (const op of [
			"release.put",
			"release.apply",
			"release.rollback",
			"release.status",
		])
			expect(isCoreOp(op), op).toBe(true);
		expect(AGENT_OPS["release.put"].mode).toBe("stream");
		expect(AGENT_OPS["release.apply"].mode).toBe("call");
		// each answer of the status comes from a session of its own: a new session runs the release that is installed now
		expect(AGENT_OPS["release.status"].mode).toBe("call");
	});

	test("the bounds of what is sent are the bounds of a release", () => {
		expect(BOX_RELEASE_LIMITS).toEqual({
			MANIFEST_MAX_BYTES: NEO_RELEASE.MANIFEST_MAX_BYTES,
			SIGNATURE_MAX_BYTES: NEO_RELEASE.SIGNATURE_MAX_BYTES,
			TARBALL_MAX_BYTES: NEO_UPDATE.MAX_BYTES,
		});
		// manifest and signature travel on the one line of the opening: they fit under the line limit together
		expect(
			BOX_RELEASE_LIMITS.MANIFEST_MAX_BYTES +
				BOX_RELEASE_LIMITS.SIGNATURE_MAX_BYTES,
		).toBeLessThan(AGENT_MAX_LINE_BYTES / 2);
	});

	test("release.put needs the signature and the manifest, a checksum and a size", () => {
		const args = AGENT_OPS["release.put"].args;
		expect(args.safeParse(put).success).toBe(true);
		for (const missing of [
			"sha256",
			"bytes",
			"manifest",
			"signature",
		] as const) {
			const { [missing]: _gone, ...rest } = put;
			expect(args.safeParse(rest).success, missing).toBe(false);
		}
		expect(args.safeParse({ ...put, signature: "" }).success).toBe(false);
		expect(args.safeParse({ ...put, bytes: 0 }).success).toBe(false);
		expect(args.safeParse({ ...put, sha256: "A".repeat(64) }).success).toBe(
			false,
		);
		expect(args.safeParse({ ...put, path: "/tmp/x" }).success).toBe(false);
	});

	test("release.rollback takes a version and nothing else", () => {
		const args = AGENT_OPS["release.rollback"].args;
		expect(args.safeParse({ version: "0.1.0-abc1234" }).success).toBe(true);
		expect(args.safeParse({ version: "../current" }).success).toBe(false);
		expect(
			args.safeParse({ version: "1.0.0", restoreDatabase: true }).success,
		).toBe(false);
	});

	test("the answer after the bytes says done, or why not", () => {
		expect(ReleasePutDone.safeParse({ done: true }).success).toBe(true);
		expect(
			ReleasePutDone.safeParse({
				failed: { code: "CONFLICT", message: "no room" },
			}).success,
		).toBe(true);
		expect(ReleasePutDone.safeParse({ done: false }).success).toBe(false);
	});
});
