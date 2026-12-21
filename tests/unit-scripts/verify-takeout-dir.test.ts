import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// verify.sh on the folder of the Google Photos import: the same rules as the iCloud folder (see verify-icloud-dir.test.ts).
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

const base = mkdtempSync(join(tmpdir(), "neo-verify-takeout-"));
afterAll(() => {
	try {
		chmodSync(join(base, "readonly"), 0o700);
	} catch {
		// not made
	}
	rmSync(base, { recursive: true, force: true });
});

function verifyDir(dir: string) {
	const script = [
		"PASSED=0 FAILED=0",
		`NEO_TAKEOUT_DIR='${dir}' NEO_USER=neo NEO_STACKS_GROUP=neo-stacks`,
		'setsid() { shift; "$@"; }',
		'runuser() { shift 3; "$@"; }',
		fn("pass"),
		fn("fail"),
		fn("warn_check"),
		fn("check"),
		fn("takeout_dir_is_neos"),
		fn("takeout_dir_verify"),
		"takeout_dir_verify",
		'echo "failed=$FAILED"',
	].join("\n");
	return spawnSync(TEST_BASH, ["-c", script], { encoding: "utf8" })
		.stdout.split("\n")
		.filter(Boolean);
}

describe("verify.sh: the folder of the Google Photos import", () => {
	test("a folder neod can write passes", () => {
		const dir = join(base, "writable");
		mkdirSync(dir);
		expect(verifyDir(dir)).toEqual([
			expect.stringMatching(/^PASS /),
			"failed=0",
		]);
	});

	// a fresh install does not make it (docs/storage-order.md)
	test("an absent folder is not checked: nothing is said and nothing fails", () => {
		expect(verifyDir(join(base, "absent"))).toEqual(["failed=0"]);
	});

	test("a link is a warning, never a failure", () => {
		const link = join(base, "link");
		mkdirSync(join(base, "target"));
		symlinkSync(join(base, "target"), link);
		const out = verifyDir(link);
		expect(out[0]).toMatch(/^WARN .*left as it is.*chown neo:neo-stacks/);
		expect(out.at(-1)).toBe("failed=0");
	});

	test.skipIf(process.getuid?.() === 0)(
		"an owner's own folder that neod cannot write is a warning",
		() => {
			const dir = join(base, "readonly");
			mkdirSync(dir);
			chmodSync(dir, 0o500);
			const out = verifyDir(dir);
			expect(out[0]).toMatch(/^WARN .*left as it is/);
			expect(out.at(-1)).toBe("failed=0");
		},
	);

	test("verify.sh runs the folder check next to the iCloud one", () => {
		expect(verify).toMatch(/\ticloud_dir_verify\n\ttakeout_dir_verify\n/);
	});
});
