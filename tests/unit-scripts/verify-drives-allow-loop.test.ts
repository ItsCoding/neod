import { spawnSync } from "node:child_process";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh: the file /etc/neo/drives-allow-loop is a test aid (it makes loop devices count as removable drives that neo may format).
// A real install must not have it, so verify.sh FAILS when it exists (there is no precedent for a test-only file in verify.sh; a
// WARN would let a forgotten file pass). `drives_allow_loop_absent` is cut out of verify.sh and run for real on a temporary folder.
const verify = readFileSync(
	join(import.meta.dirname, "..", "..", "install", "verify.sh"),
	"utf8",
);
function fn(name: string): string {
	const m = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(
		verify,
	);
	if (!m) throw new Error(`${name} is not in verify.sh`);
	return m[0];
}

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-verify-loop-"));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

function absent(): boolean {
	const script = [
		`NEO_ETC='${dir}'`,
		fn("drives_allow_loop_absent"),
		"drives_allow_loop_absent",
	].join("\n");
	return spawnSync(TEST_BASH, ["-c", script]).status === 0;
}

describe("verify.sh and the loop-device test aid", () => {
	test("passes without the file", () => {
		expect(absent()).toBe(true);
	});
	test("fails with the file, whatever it holds", () => {
		writeFileSync(join(dir, "drives-allow-loop"), "");
		expect(absent()).toBe(false);
	});
	test("fails with a link of that name, also a dangling one", () => {
		symlinkSync(join(dir, "nowhere"), join(dir, "drives-allow-loop"));
		expect(absent()).toBe(false);
	});
	test("verify.sh runs it as a check (a FAIL, not a warning)", () => {
		expect(verify).toMatch(
			/^check "[^"]*drives-allow-loop[^"]*" "[^"]*" drives_allow_loop_absent$/m,
		);
	});
});
