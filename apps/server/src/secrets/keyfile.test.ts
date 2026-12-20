import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { generateKeyFile, KeyFileError, loadKeyFile } from "./keyfile.js";

const key = randomBytes(32);

function writeKeyFile(contents: string, mode: number): string {
	const dir = mkdtempSync(join(tmpdir(), "neo-key-"));
	const path = join(dir, "secret.key");
	writeFileSync(path, contents);
	chmodSync(path, mode);
	return path;
}

describe("loadKeyFile", () => {
	it("loads a 32 byte hex key with 0600 permissions", () => {
		const path = writeKeyFile(key.toString("hex"), 0o600);
		expect(loadKeyFile(path)).toEqual(key);
	});

	it("rejects a key file readable by group or other", () => {
		const path = writeKeyFile(key.toString("hex"), 0o644);
		expect(() => loadKeyFile(path)).toThrow(KeyFileError);
	});

	it("rejects a key of the wrong length", () => {
		const path = writeKeyFile("abcd", 0o600);
		expect(() => loadKeyFile(path)).toThrow(KeyFileError);
	});
});

describe("generateKeyFile", () => {
	it("writes a key file that loadKeyFile accepts", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-key-"));
		const path = join(dir, "secret.key");
		generateKeyFile(path);
		expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(loadKeyFile(path)).toHaveLength(32);
	});

	it("never overwrites an existing key", () => {
		const path = writeKeyFile(key.toString("hex"), 0o600);
		expect(() => generateKeyFile(path)).toThrow();
		expect(loadKeyFile(path)).toEqual(key);
	});
});
