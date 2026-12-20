import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

// neo-power.service is root's way to read the power button and run `neo device approve --button` as the neo user. These tests read the
// unit as it is installed, so that a later "tidy the sandbox" change cannot silently break the button again.

const INSTALL = fileURLToPath(new URL("../../../../install/", import.meta.url));
const text = readFileSync(join(INSTALL, "units", "neo-power.service"), "utf8");

/** The values of a key in a unit file (comments do not count). */
function directives(key: string): string[] {
	return text
		.split("\n")
		.filter((l) => l.startsWith(`${key}=`))
		.map((l) => l.slice(key.length + 1));
}

describe("neo-power.service", () => {
	test("keeps CAP_SETUID and CAP_SETGID in the ambient set and the bounding set (systemd drops CAP_SETUID otherwise: runuser gets EPERM)", () => {
		// With User= and a system call filter, systemd 257 drops CAP_SETUID from the permitted set after the change of user unless it
		// is ambient (exec-invoke.c, keep_seccomp_privileges). The bounding set alone is not enough.
		expect(directives("AmbientCapabilities")).toEqual([
			"CAP_SETUID CAP_SETGID",
		]);
		expect(directives("CapabilityBoundingSet")).toEqual([
			"CAP_SETUID CAP_SETGID",
		]);
	});

	test("the sandbox that the capability set depends on", () => {
		expect(directives("User")).toEqual(["root"]);
		expect(directives("NoNewPrivileges")).toEqual(["yes"]);
		expect(directives("SystemCallFilter")).toEqual(["@system-service"]);
	});

	test("stops quickly: the service exits on SIGTERM, and a hung one is killed after 10 s, not after the default 90 s", () => {
		expect(directives("TimeoutStopSec")).toEqual(["10"]);
		expect(directives("KillMode")).toEqual([]);
	});
});
