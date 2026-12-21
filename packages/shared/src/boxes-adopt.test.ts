import { describe, expect, test } from "vitest";
import {
	AGENT_HELPER_OPS,
	BoxAddStartInput,
	BoxCheck,
	BoxName,
	BoxReady,
	BoxRemoveInput,
	boxCheckMessage,
	boxReadyMessage,
} from "./boxes.js";
import { HELPER_OPS } from "./helper.js";

describe("BoxName", () => {
	test("takes letters, digits, spaces, dots and dashes, trimmed", () => {
		expect(BoxName.parse("  Box 2 ")).toBe("Box 2");
		expect(BoxName.parse("Küche-2.lab")).toBe("Küche-2.lab");
	});

	test.each([
		"",
		" ",
		"-box",
		"a/b",
		"a\nb",
		"a;b",
		"x".repeat(41),
		"local",
		"Local",
	])("refuses %j", (name) => {
		expect(BoxName.safeParse(name).success).toBe(false);
	});
});

describe("inputs", () => {
	test("a new box needs a name and one of the colours", () => {
		expect(
			BoxAddStartInput.safeParse({ name: "box-2", color: "teal" }).success,
		).toBe(true);
		expect(
			BoxAddStartInput.safeParse({ name: "box-2", color: "pink!" }).success,
		).toBe(false);
		expect(
			BoxAddStartInput.safeParse({ name: "box-2", color: "teal", x: 1 })
				.success,
		).toBe(false);
	});

	test("forget is off unless asked for", () => {
		expect(BoxRemoveInput.parse({ id: "box-0a1b2c3d" }).forget).toBe(false);
		expect(BoxRemoveInput.safeParse({ id: "local" }).success).toBe(true);
	});
});

describe("ready", () => {
	const ready = {
		machineId: "0123456789abcdef0123456789abcdef",
		port: 22,
		hostKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample",
		hmac: "a".repeat(64),
	};

	test("is strict", () => {
		expect(BoxReady.safeParse(ready).success).toBe(true);
		expect(BoxReady.safeParse({ ...ready, port: 0 }).success).toBe(false);
		expect(BoxReady.safeParse({ ...ready, hmac: "A".repeat(64) }).success).toBe(
			false,
		);
		expect(BoxReady.safeParse({ ...ready, extra: 1 }).success).toBe(false);
	});

	test("the message keeps each value on a line of its own", () => {
		expect(boxReadyMessage(ready)).toBe(
			`neo-box-ready\n${ready.machineId}\n22\n${ready.hostKey}`,
		);
	});
});

describe("helper operations of a box", () => {
	test("every one the agent passes on is a helper operation", () => {
		for (const op of AGENT_HELPER_OPS) expect(HELPER_OPS).toHaveProperty(op);
	});
});

describe("check", () => {
	const check = {
		machineId: "0123456789abcdef0123456789abcdef",
		hmac: "a".repeat(64),
	};

	test("is strict", () => {
		expect(BoxCheck.safeParse(check).success).toBe(true);
		expect(BoxCheck.safeParse({ ...check, machineId: "xyz" }).success).toBe(
			false,
		);
		expect(BoxCheck.safeParse({ ...check, extra: 1 }).success).toBe(false);
	});

	test("its message is not the one of ready", () => {
		expect(boxCheckMessage(check)).toBe(`neo-box-check\n${check.machineId}`);
		expect(boxCheckMessage(check)).not.toBe(
			boxReadyMessage({ ...check, port: 22, hostKey: "k" }),
		);
	});
});
