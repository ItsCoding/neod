import { describe, expect, test } from "vitest";
import {
	AGENT_HELPER_OPS,
	AGENT_MAX_LINE_BYTES,
	AGENT_OPS,
	AgentControlOut,
	AgentHello,
	AgentOpen,
	AgentRequest,
	BoxId,
	BoxInfo,
	isCoreOp,
	parseWireLine,
} from "./boxes.js";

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
		expect(Object.keys(AGENT_OPS).sort()).toEqual([
			"box.info",
			"box.ping",
			"helper.call",
		]);
		expect(isCoreOp("box.info")).toBe(true);
		expect(isCoreOp("box.ping")).toBe(true);
		expect(isCoreOp("helper.call")).toBe(false);
		expect(isCoreOp("no.such")).toBe(false);
	});

	test("the helper allow-list names reboot, switch off and release", () => {
		expect(AGENT_HELPER_OPS).toEqual([
			"system.reboot",
			"system.poweroff",
			"box.release",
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
