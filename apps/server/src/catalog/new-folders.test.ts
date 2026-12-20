import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { CHOWN_SAME_FOLDER } from "./new-folders.js";

// What runs in the one container that gives a new folder away. Docker follows a link when it mounts, so a folder swapped
// for a link before the container starts would hand the link's target to the app: the script looks at what it got.

const bin = mkdtempSync(join(tmpdir(), "neo-chown-script-"));
afterAll(() => rmSync(bin, { recursive: true, force: true }));
for (const [name, body] of [
	["stat", 'echo "$MOUNTED"'],
	["chown", 'echo chown "$@"'],
] as const) {
	writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
	chmodSync(join(bin, name), 0o755);
}

const run = (mounted: string) =>
	spawnSync("sh", ["-c", CHOWN_SAME_FOLDER, "sh", "42:1000", "1000:100"], {
		encoding: "utf8",
		env: { PATH: `${bin}:/usr/bin:/bin`, MOUNTED: mounted },
	});

describe("the chown of a new folder", () => {
	test("gives away the folder that neod made", () => {
		const done = run("42:1000");
		expect([done.status, done.stdout]).toEqual([
			0,
			"chown -h 1000:100 /neo-folder\n",
		]);
	});

	test.each(["42:1001", "43:1000", ""])(
		"does nothing and fails when something else is mounted (%j)",
		(mounted) => {
			const done = run(mounted);
			expect(done.status).not.toBe(0);
			expect(done.stdout).toBe("");
		},
	);
});
