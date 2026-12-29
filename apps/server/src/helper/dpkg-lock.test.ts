import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { dpkgLockHeld } from "./dpkg-lock.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-dpkg-"));
	writeFileSync(join(dir, "lock"), "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const held = (locks: string) => {
	writeFileSync(join(dir, "locks"), locks);
	return dpkgLockHeld({
		files: [join(dir, "none"), join(dir, "lock")],
		procLocks: join(dir, "locks"),
	});
};
/** The device as the kernel prints it. */
const place = () => {
	const { dev, ino } = statSync(join(dir, "lock"), { bigint: true });
	const hex = (n: bigint) => n.toString(16).padStart(2, "0");
	const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
	const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
	return `${hex(major)}:${hex(minor)}:${ino}`;
};

test("a package run holds the lock", async () => {
	expect(
		await held(
			`1: FLOCK  ADVISORY  WRITE 700 00:19:1234 0 EOF\n2: POSIX  ADVISORY  WRITE 812 ${place()} 0 EOF\n`,
		),
	).toBe(true);
});

test("nobody, somebody who only waits or reads, or a lock on another file", async () => {
	expect(await held("")).toBe(false);
	expect(
		await held(`2: -> POSIX  ADVISORY  WRITE 812 ${place()} 0 EOF\n`),
	).toBe(false);
	expect(await held(`2: POSIX  ADVISORY  READ  812 ${place()} 0 EOF\n`)).toBe(
		false,
	);
	expect(await held(`2: POSIX  ADVISORY  WRITE 812 ${place()}9 0 EOF\n`)).toBe(
		false,
	);
});

test("a list of locks that is not there forbids nothing", async () => {
	expect(await dpkgLockHeld({ procLocks: join(dir, "none") })).toBe(false);
});
