import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { packedRelease, releaseArch, runningRelease } from "./release.js";

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-box-release-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("packedRelease", () => {
	test("finds the package of this version and processor, with its SHA-256", async () => {
		writeFileSync(
			join(dir, "neo-1.2.3-abc-linux-amd64.tar.gz"),
			"release bytes",
		);
		const found = await packedRelease({
			dir,
			version: "1.2.3-abc",
			arch: "x64",
		});
		expect(found).toMatchObject({
			file: "neo-1.2.3-abc-linux-amd64.tar.gz",
			arch: "amd64",
			size: 13,
			sha256: createHash("sha256").update("release bytes").digest("hex"),
		});
	});

	test("hashes again when the file changed", async () => {
		const path = join(dir, "neo-1.0.0-linux-arm64.tar.gz");
		writeFileSync(path, "one");
		const first = await packedRelease({ dir, version: "1.0.0", arch: "arm64" });
		writeFileSync(path, "two!");
		const second = await packedRelease({
			dir,
			version: "1.0.0",
			arch: "arm64",
		});
		expect(second?.sha256).not.toBe(first?.sha256);
	});

	test("is null for no package, an empty one, a folder, another processor or a version that is no name", async () => {
		expect(
			await packedRelease({ dir, version: "1.0.0", arch: "x64" }),
		).toBeNull();
		writeFileSync(join(dir, "neo-1.0.0-linux-amd64.tar.gz"), "");
		expect(
			await packedRelease({ dir, version: "1.0.0", arch: "x64" }),
		).toBeNull();
		mkdirSync(join(dir, "neo-2.0.0-linux-amd64.tar.gz"));
		expect(
			await packedRelease({ dir, version: "2.0.0", arch: "x64" }),
		).toBeNull();
		writeFileSync(join(dir, "neo-3.0.0-linux-amd64.tar.gz"), "x");
		expect(
			await packedRelease({ dir, version: "3.0.0", arch: "riscv64" }),
		).toBeNull();
		expect(
			await packedRelease({ dir, version: "../x", arch: "x64" }),
		).toBeNull();
	});
});

describe("small helpers", () => {
	test("the processor types of the release names", () => {
		expect(releaseArch("x64")).toBe("amd64");
		expect(releaseArch("arm64")).toBe("arm64");
		expect(releaseArch("ia32")).toBeNull();
	});

	test("a source tree has no VERSION file above it", () => {
		expect(runningRelease()).toBeNull();
	});
});
