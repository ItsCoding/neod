import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// notes_bind_unit_enabled of install/lib.sh (used by verify.sh and install stage 20). The bind unit has no [Install] section, so
// `systemctl is-enabled` prints "static" and exits 0: only the printed state counts. `systemctl` is a shell function here.
const lib = join(import.meta.dirname, "..", "..", "install", "lib.sh");

function enabled(state: string | null, exitCode: number) {
	const systemctl =
		state === null
			? `systemctl() { return ${exitCode}; }`
			: `systemctl() { printf '%s\\n' '${state}'; return ${exitCode}; }`;
	const r = spawnSync(
		"bash",
		[
			"-c",
			`. '${lib}'; ${systemctl}; if notes_bind_unit_enabled; then echo bad; else echo ok; fi`,
		],
		{ encoding: "utf8" },
	);
	return r.stdout.trim();
}

describe("notes_bind_unit_enabled", () => {
	test.each([
		["static", 0],
		["disabled", 1],
		["masked", 1],
		["indirect", 0],
		["generated", 0],
	])("%s (exit %i) is not enabled", (state, code) => {
		expect(enabled(state, code)).toBe("ok");
	});

	test("no unit at all (nothing printed, exit 1) is not enabled", () => {
		expect(enabled(null, 1)).toBe("ok");
	});

	test.each([
		["enabled", 0],
		["enabled-runtime", 0],
		["linked", 0],
		["linked-runtime", 0],
	])("%s is enabled", (state, code) => {
		expect(enabled(state, code)).toBe("bad");
	});
});
