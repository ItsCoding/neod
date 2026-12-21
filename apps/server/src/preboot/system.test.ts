import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	appendAttempt,
	cryptsetupOutput,
	isReencrypting,
	mapperExists,
	runCryptsetup,
	writeOpened,
	writeResumeKey,
} from "./system.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-system-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A fake `cryptsetup` that records its argv and stdin and exits with the code in `rc`. */
function fakeCryptsetup(rc: number, stdout = ""): string {
	const bin = join(dir, "cryptsetup");
	writeFileSync(
		bin,
		`#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\ncat > "${dir}/stdin"\nprintf '%s' '${stdout}'\nexit ${rc}\n`,
	);
	chmodSync(bin, 0o755);
	return bin;
}

describe("runCryptsetup", () => {
	test("gives the text on stdin only and returns the exit code", async () => {
		const bin = fakeCryptsetup(2);
		const code = await runCryptsetup(
			["open", "--key-file=-", "/dev/x", "neo-root"],
			"s3cret-text",
			bin,
		);
		expect(code).toBe(2);
		expect(readFileSync(join(dir, "stdin"), "utf8")).toBe("s3cret-text");
		expect(readFileSync(join(dir, "argv"), "utf8")).not.toContain(
			"s3cret-text",
		);
	});
	test("a missing program is an error, not a crash", async () => {
		await expect(
			runCryptsetup(["x"], "y", join(dir, "absent")),
		).rejects.toThrow();
	});
});

describe("isReencrypting", () => {
	test("is true when the header says online-reencrypt", async () => {
		const bin = fakeCryptsetup(0, "Requirements:  online-reencrypt-v2");
		expect(await isReencrypting("/dev/x", bin)).toBe(true);
	});
	test("is false for an ordinary volume and when luksDump fails", async () => {
		expect(
			await isReencrypting("/dev/x", fakeCryptsetup(0, "Version: 2")),
		).toBe(false);
		expect(
			await isReencrypting("/dev/x", fakeCryptsetup(1, "online-reencrypt")),
		).toBe(false);
	});
	test("cryptsetupOutput passes the arguments", async () => {
		const bin = fakeCryptsetup(0, "hello");
		expect(await cryptsetupOutput(["luksDump", "/dev/x"], bin)).toEqual({
			code: 0,
			stdout: "hello",
		});
		expect(readFileSync(join(dir, "argv"), "utf8")).toBe("luksDump\n/dev/x\n");
	});
});

describe("files of /run/neo-preboot", () => {
	test("attempts: appended, 0600, the folder 0700", async () => {
		const file = join(dir, "run", "attempts");
		await appendAttempt('{"a":1}', file);
		await appendAttempt('{"a":2}', file);
		expect(readFileSync(file, "utf8")).toBe('{"a":1}\n{"a":2}\n');
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(statSync(join(dir, "run")).mode & 0o777).toBe(0o700);
	});
	test("the resume key: 0600, replaced, not appended", async () => {
		const file = join(dir, "run", "resume.key");
		await writeResumeKey("first-secret", file);
		await writeResumeKey("second-secret", file);
		expect(readFileSync(file, "utf8")).toBe("second-secret");
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});
	test("the opened marker: JSON, 0600", async () => {
		const file = join(dir, "run", "opened");
		await writeOpened(
			{ at: "2026-12-21T10:00:00.000Z", source: "console", recovered: false },
			file,
		);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			at: "2026-12-21T10:00:00.000Z",
			source: "console",
			recovered: false,
		});
		expect(statSync(file).mode & 0o777).toBe(0o600);
	});
	test("mapperExists", async () => {
		expect(await mapperExists(join(dir, "nope"))).toBe(false);
		writeFileSync(join(dir, "there"), "");
		expect(await mapperExists(join(dir, "there"))).toBe(true);
	});
});
