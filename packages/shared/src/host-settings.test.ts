import { describe, expect, test } from "vitest";
import { HELPER_OPS } from "./helper.js";
import {
	HostName,
	hostNameProblem,
	isKnownZone,
	TimeZoneName,
} from "./host-settings.js";

describe("a zone that times can be computed in", () => {
	test.each(["UTC", "Europe/Berlin", "Asia/Kolkata", "Etc/GMT+1"])(
		"%s is one",
		(zone) => {
			expect(isKnownZone(zone)).toBe(true);
		},
	);

	// tzdata lists `Factory` ("no zone set yet"); a newer tzdata may list zones this program does not know yet
	test.each(["Factory", "Etc/Unknown", "Mars/Olympus", ""])(
		"%j is none",
		(zone) => {
			expect(isKnownZone(zone)).toBe(false);
		},
	);
});

describe("a host name", () => {
	test.each(["a", "neo-host", "attic2", "2nd-attic", "x".repeat(63)])(
		"%s passes",
		(name) => {
			expect(hostNameProblem(name)).toBeNull();
			expect(HostName.safeParse(name).success).toBe(true);
		},
	);

	test.each([
		"",
		"-attic",
		"attic-",
		"Attic",
		"attic.lan",
		"at_tic",
		"at tic",
		"attic\n",
		"at\u0000tic",
		"../attic",
		"--help",
		"x".repeat(64),
		"localhost",
		"ip6-localhost",
		"ip6-loopback",
		"42",
		"0x1f",
	])("%j does not", (name) => {
		expect(hostNameProblem(name)).not.toBeNull();
		expect(HostName.safeParse(name).success).toBe(false);
	});

	test("says why in words for the owner", () => {
		expect(hostNameProblem("")).toBe("Give the server a name.");
		expect(hostNameProblem("localhost")).toBe(
			"That name already means this computer itself.",
		);
		expect(hostNameProblem("42")).toBe(
			"A name that is only a number does not work.",
		);
		expect(hostNameProblem("a_b")).toBe(
			"Use lower case letters, digits and hyphens, at most 63, with no hyphen at either end.",
		);
	});
});

describe("a time zone name", () => {
	test.each([
		"UTC",
		"Europe/Berlin",
		"America/Argentina/Buenos_Aires",
		"Etc/GMT+1",
		"America/Port-au-Prince",
	])("%s passes", (zone) => {
		expect(TimeZoneName.safeParse(zone).success).toBe(true);
	});

	test.each([
		["a path up", "../../etc/passwd"],
		["two dots inside", "Europe/../etc"],
		["a dot", "Europe/Berlin.bak"],
		["an absolute path", "/usr/share/zoneinfo/UTC"],
		["a trailing slash", "Europe/"],
		["four parts", "a/b/c/d"],
		["a space", "Europe/New Berlin"],
		["a newline", "UTC\n"],
		["a control character", "UTC\u0007"],
		["empty", ""],
		["too long", `Europe/${"a".repeat(64)}`],
	])("%s is refused", (_what, zone) => {
		expect(TimeZoneName.safeParse(zone).success).toBe(false);
	});
});

describe("the helper operations of the host settings", () => {
	const ok = (op: keyof typeof HELPER_OPS, args: unknown) =>
		HELPER_OPS[op].args.safeParse(args).success;

	test("each takes exactly its own argument", () => {
		expect(ok("host.settings.check", {})).toBe(true);
		expect(ok("host.settings.check", { more: 1 })).toBe(false);
		expect(ok("host.timezone.set", { zone: "UTC" })).toBe(true);
		expect(ok("host.timezone.set", { zone: "UTC", restart: false })).toBe(
			false,
		);
		expect(ok("host.timezone.set", { zone: "../UTC" })).toBe(false);
		expect(ok("host.ntp.set", { enabled: false })).toBe(true);
		expect(ok("host.ntp.set", { enabled: "no" })).toBe(false);
		expect(ok("host.name.set", { name: "attic" })).toBe(true);
		expect(ok("host.name.set", { name: "attic.lan" })).toBe(false);
		expect(ok("host.name.set", { name: "attic", force: true })).toBe(false);
	});
});
