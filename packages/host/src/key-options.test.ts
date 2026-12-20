import { describe, expect, test } from "vitest";
import {
	keyAllowsForwarding,
	keyPermissions,
	TERMINAL_KEY_OPTIONS,
} from "./key-options.js";

describe("key options, read the way OpenSSH reads them", () => {
	test("neod's options: a terminal and port forwarding, and nothing else", () => {
		expect(TERMINAL_KEY_OPTIONS).toBe("restrict,pty,port-forwarding");
		expect([...keyPermissions(TERMINAL_KEY_OPTIONS)].sort()).toEqual([
			"port-forwarding",
			"pty",
		]);
		const host = `from="127.0.0.1,::1",${TERMINAL_KEY_OPTIONS}`;
		expect([...keyPermissions(host)].sort()).toEqual([
			"port-forwarding",
			"pty",
		]);
		expect(keyAllowsForwarding(host)).toBe(true);
	});

	test("restrict switches forwarding off, a later port-forwarding switches it on", () => {
		expect(keyAllowsForwarding("restrict,pty")).toBe(false);
		expect(keyAllowsForwarding("restrict")).toBe(false);
		expect(keyAllowsForwarding("restrict,port-forwarding")).toBe(true);
		expect(keyAllowsForwarding("port-forwarding,restrict")).toBe(false);
		expect(
			keyAllowsForwarding("restrict,port-forwarding,no-port-forwarding"),
		).toBe(false);
		expect(keyAllowsForwarding("RESTRICT,Port-Forwarding")).toBe(true);
	});

	test("without restrict everything is allowed, until it is taken away", () => {
		expect(keyAllowsForwarding("")).toBe(true);
		expect(keyAllowsForwarding("pty")).toBe(true);
		expect(keyAllowsForwarding("no-port-forwarding")).toBe(false);
		expect([
			...keyPermissions("no-agent-forwarding,no-X11-forwarding"),
		]).not.toContain("agent-forwarding");
	});

	test("an escaped quote inside a quoted value does not end it", () => {
		// from="a\",port-forwarding" is one option whose value holds a comma
		expect(keyAllowsForwarding('from="a\\",port-forwarding",restrict')).toBe(
			false,
		);
		expect(keyAllowsForwarding('from="a\\"b",restrict,port-forwarding')).toBe(
			true,
		);
	});

	test("a comma inside quotes does not split an option", () => {
		expect(keyAllowsForwarding('from="a,port-forwarding",restrict')).toBe(
			false,
		);
	});
});
