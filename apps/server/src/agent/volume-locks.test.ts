import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { fileOf, LOCK_SCRIPT, lockDir, memoryLocks } from "./volume-locks.js";

describe("the volume locks", () => {
	test("a volume that is held makes the next one wait, then turns it away", async () => {
		const locks = memoryLocks({ waitMs: 60, pollMs: 5 });
		let release = (): void => {};
		const held = locks.hold(
			["neo-vms/a"],
			() => new Promise<void>((done) => (release = done)),
		);
		await expect(
			locks.hold(["neo-vms/a"], async () => 1),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		// another volume is free
		expect(await locks.hold(["neo-vms/b"], async () => 2)).toBe(2);
		release();
		await held;
		expect(await locks.hold(["neo-vms/a"], async () => 3)).toBe(3);
	});

	test("a waiting call gets the volume as soon as it is let go", async () => {
		const locks = memoryLocks({ waitMs: 2000, pollMs: 5 });
		const order: string[] = [];
		const first = locks.hold(["neo-vms/a"], async () => {
			order.push("first in");
			await new Promise((done) => setTimeout(done, 40));
			order.push("first out");
		});
		await new Promise((done) => setTimeout(done, 5));
		const second = locks.hold(["neo-vms/a"], async () => {
			order.push("second in");
		});
		await Promise.all([first, second]);
		expect(order).toEqual(["first in", "first out", "second in"]);
	});

	test("a failing job lets go, and two calls that need the same two volumes do not wait for each other", async () => {
		const locks = memoryLocks({ waitMs: 2000, pollMs: 5 });
		await expect(
			locks.hold(["neo-vms/a"], async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await locks.hold(["neo-vms/a"], async () => "free again")).toBe(
			"free again",
		);
		const done = await Promise.all([
			locks.hold(["neo-vms/a", "neo-vms/b"], async () => "x"),
			locks.hold(["neo-vms/b", "neo-vms/a"], async () => "y"),
		]);
		expect(done).toEqual(["x", "y"]);
	});

	test("a key given twice is taken once", async () => {
		const locks = memoryLocks({ waitMs: 50, pollMs: 5 });
		expect(await locks.hold(["neo-vms/a", "neo-vms/a"], async () => "ok")).toBe(
			"ok",
		);
	});
});

describe("the lock files", () => {
	// m-g: a volume name may be 200 bytes; the file name of its lock must stay a file name
	test("the file of a key has one short name, whatever the volume is called", () => {
		const long = `neo-vms/${"a".repeat(200)}`;
		expect(fileOf(long)).toMatch(/^vol-[0-9a-f]{64}\.lock$/);
		expect(fileOf(long)).not.toBe(fileOf(`neo-vms/${"a".repeat(199)}`));
	});

	// m-h: not a directory that another local account can make first in the shared temporary folder
	test("the files are in the account's runtime directory, else in a directory of the account's own", () => {
		expect(lockDir({ XDG_RUNTIME_DIR: "/run/user/1000" }, 1000)).toBe(
			"/run/user/1000/neo-agent-locks",
		);
		expect(lockDir({}, 1000)).toBe(join(tmpdir(), "neo-agent-locks-1000"));
		expect(lockDir({ XDG_RUNTIME_DIR: "relative" }, 7)).toBe(
			join(tmpdir(), "neo-agent-locks-7"),
		);
	});

	test("the lock refuses a directory that is a link, and makes its own 0700", () => {
		const root = mkdtempSync(join(tmpdir(), "neo-lockdir-"));
		try {
			const elsewhere = join(root, "elsewhere");
			mkdirSync(elsewhere, { mode: 0o755 });
			const link = join(root, "link");
			symlinkSync(elsewhere, link);
			const run = (dir: string) =>
				spawnSync("sh", ["-c", LOCK_SCRIPT, "sh", dir, join(dir, "x.lock")], {
					input: "",
				}).status;
			expect(run(link)).toBe(2);
			const own = join(root, "own");
			mkdirSync(own, { mode: 0o755 });
			// past the checks (flock itself may not be there off Linux)
			expect(run(own)).not.toBe(2);
			expect(statSync(own).mode & 0o777).toBe(0o700);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
