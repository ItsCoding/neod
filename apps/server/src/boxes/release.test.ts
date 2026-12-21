import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	ownUpdateRunning,
	packedRelease,
	releaseArch,
	runningRelease,
	signedBuild,
} from "./release.js";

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

describe("signedBuild", () => {
	const VERSION = "0.2.0";
	const body = Buffer.from("signed release bytes");
	const manifestOf = (over: Record<string, unknown> = {}) =>
		`${JSON.stringify({
			format: "neo-release",
			v: 1,
			channel: "release",
			version: VERSION,
			arch: "amd64",
			file: `neo-${VERSION}-linux-amd64.tar.gz`,
			sha256: createHash("sha256").update(body).digest("hex"),
			size: body.length,
			unpackedBytes: 1000,
			published: "2027-01-12T10:04:11Z",
			commit: "a".repeat(40),
			security: false,
			minFrom: "0.0.0",
			migrations: 3,
			notes: "",
			...over,
		})}\n`;
	const keptEntry = (version = VERSION, arch = "amd64") => ({
		version,
		files: {
			tarball: `neo-${version}-linux-${arch}.tar.gz`,
			manifest: `neo-${version}-linux-${arch}.manifest.json`,
			signature: `neo-${version}-linux-${arch}.manifest.json.minisig2`,
		},
		sizes: { tarball: body.length, manifest: 1, signature: 1 },
	});
	/** The folder the helper keeps (`kept/<version>/`) with the three files. */
	const keep = (manifest = manifestOf(), tarball: Buffer = body) => {
		const folder = join(dir, VERSION);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, `neo-${VERSION}-linux-amd64.tar.gz`), tarball);
		writeFileSync(
			join(folder, `neo-${VERSION}-linux-amd64.manifest.json`),
			manifest,
		);
		writeFileSync(
			join(folder, `neo-${VERSION}-linux-amd64.manifest.json.minisig2`),
			"untrusted comment: sig\nRWQ=\n",
		);
	};
	const build = (kept = [keptEntry()], arch = "x64") =>
		signedBuild({
			kept: async () => kept,
			keptDir: dir,
			version: VERSION,
			arch,
		});

	test("gives the tarball, with the checksum and size of its signed manifest, and the manifest and signature as they are", async () => {
		keep();
		const found = await build();
		expect(found).toEqual({
			version: VERSION,
			path: join(dir, VERSION, `neo-${VERSION}-linux-amd64.tar.gz`),
			sha256: createHash("sha256").update(body).digest("hex"),
			bytes: body.length,
			manifest: manifestOf(),
			signature: "untrusted comment: sig\nRWQ=\n",
		});
	});

	test("is null for a host that kept no signed build (installed by hand)", async () => {
		expect(await build([])).toBeNull();
		// a build of another version or another processor is not this one
		keep();
		expect(await build([keptEntry("0.1.0")])).toBeNull();
		expect(await build([keptEntry(VERSION, "arm64")])).toBeNull();
		expect(await build(undefined, "ia32")).toBeNull();
	});

	test("is null when the helper cannot say, or the files do not fit the manifest", async () => {
		expect(
			await signedBuild({
				kept: async () => {
					throw new Error("no helper");
				},
				keptDir: dir,
				version: VERSION,
				arch: "x64",
			}),
		).toBeNull();
		// a tarball that is not the size the manifest says
		keep(manifestOf(), Buffer.concat([body, Buffer.from("x")]));
		expect(await build()).toBeNull();
		// a manifest of another version, another file name, or a shape that is not a manifest
		keep(manifestOf({ version: "0.3.0" }));
		expect(await build()).toBeNull();
		keep(manifestOf({ file: "neo-0.2.0-linux-arm64.tar.gz" }));
		expect(await build()).toBeNull();
		keep("{}");
		expect(await build()).toBeNull();
		keep("{not json");
		expect(await build()).toBeNull();
	});
});

describe("ownUpdateRunning", () => {
	const status = (state: string) =>
		JSON.stringify({
			runId: "0123456789abcdef",
			kind: "update",
			state,
			exitCode: null,
			version: "0.2.0",
			message: null,
			at: 1,
		});

	test("is true while the installer runs (starting or running), false after, and false when there is no file", async () => {
		const file = join(dir, "status.json");
		expect(await ownUpdateRunning(file)).toBe(false);
		for (const [state, running] of [
			["starting", true],
			["running", true],
			["succeeded", false],
			["failed", false],
			["rolled-back", false],
		] as const) {
			writeFileSync(file, status(state));
			expect(await ownUpdateRunning(file), state).toBe(running);
		}
		writeFileSync(file, "{not json");
		expect(await ownUpdateRunning(file)).toBe(false);
	});
});
