import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	parseSums,
	renderSums,
	sha256File,
	verifyBackupDir,
} from "./manifest.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-manifest-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SHA = "a".repeat(64);

describe("SHA256SUMS", () => {
	test("renders sorted lines and parses them back", () => {
		const text = renderSums([
			{ file: "b", sha256: SHA },
			{ file: "a", sha256: "b".repeat(64) },
		]);
		expect(text).toBe(`${"b".repeat(64)}  a\n${SHA}  b\n`);
		expect([...parseSums(text)]).toEqual([
			["a", "b".repeat(64)],
			["b", SHA],
		]);
	});

	test("a line that is not a checksum, a path out of the folder and a duplicate are refused", () => {
		for (const bad of [
			"xyz  a\n",
			`${SHA} a\n`,
			`${SHA}  ../a\n`,
			`${SHA}  /etc/x\n`,
			`${SHA}  a\n${SHA}  a\n`,
		])
			expect(() => parseSums(bad), bad).toThrow();
	});
});

describe("verify", () => {
	const write = (name: string, text: string) => {
		mkdirSync(join(dir, name, ".."), { recursive: true });
		writeFileSync(join(dir, name), text);
	};

	test("a folder without a manifest is not ok", async () => {
		const result = await verifyBackupDir(dir);
		expect(result.ok).toBe(false);
		expect(result.problems[0]).toMatch(/no manifest/);
	});

	test("sha256File streams a file and refuses a symlink", async () => {
		write("f", "hello");
		expect(await sha256File(join(dir, "f"))).toBe(
			"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
		);
		symlinkSync(join(dir, "f"), join(dir, "link"));
		await expect(sha256File(join(dir, "link"))).rejects.toThrow();
	});
});
