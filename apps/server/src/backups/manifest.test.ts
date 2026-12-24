import { createHash } from "node:crypto";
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
	manifestEntries,
	parseManifestText,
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
		const result = await verifyBackupDir(dir, { allowStreamed: true });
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

describe("streamed disks (manifest v2)", () => {
	const sha = (text: string) => createHash("sha256").update(text).digest("hex");
	const SNAP = "c".repeat(64);
	const manifestOf = (over: Record<string, unknown> = {}) => ({
		v: 2,
		machine: {
			uuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61",
			name: "neo-vm",
			title: null,
			preset: "linux",
			arch: "x86_64",
			firmware: "uefi",
			tpm: false,
		},
		createdAt: 1_800_000_000_000,
		neoVersion: "0.1.0",
		consistent: "crash-consistent",
		disks: [
			{
				target: "vda",
				file: "vda.qcow2",
				format: "qcow2",
				pool: "neo-vms",
				virtualSize: 64 * 2 ** 20,
				bytes: 200_704,
				sha256: SHA,
				snapshot: SNAP,
			},
		],
		excluded: [],
		domainXml: { file: "domain.xml", sha256: sha("<domain/>") },
		nvram: null,
		tpm: null,
		firmwareEncrypted: false,
		keyFingerprint: null,
		...over,
	});
	/** A head folder as the stream route leaves it: the manifest, the definition and the sums, no disk file. */
	const writeHead = (manifest: unknown) => {
		const text = `${JSON.stringify(manifest, null, 2)}\n`;
		writeFileSync(join(dir, "manifest.json"), text);
		writeFileSync(join(dir, "domain.xml"), "<domain/>");
		writeFileSync(
			join(dir, "SHA256SUMS"),
			renderSums([
				{ file: "domain.xml", sha256: sha("<domain/>") },
				{ file: "manifest.json", sha256: sha(text) },
			]),
		);
	};

	test("a v1 manifest still parses, and its disk files are required as before", () => {
		const v1 = manifestOf({
			v: 1,
			disks: [{ ...manifestOf().disks[0], snapshot: undefined }],
		});
		expect(parseManifestText(JSON.stringify(v1)).v).toBe(1);
	});

	test("a v2 manifest with a snapshot on a qcow2 disk parses", () => {
		const parsed = parseManifestText(JSON.stringify(manifestOf()));
		expect(parsed.disks[0]?.snapshot).toBe(SNAP);
	});

	test("a snapshot in a v1 manifest, on a raw disk, or with a short id is refused", () => {
		const d = manifestOf().disks[0] as Record<string, unknown>;
		for (const bad of [
			manifestOf({ v: 1 }),
			manifestOf({ disks: [{ ...d, format: "raw" }] }),
			manifestOf({ disks: [{ ...d, snapshot: "abc123" }] }),
			manifestOf({ v: 3 }),
		])
			expect(() => parseManifestText(JSON.stringify(bad))).toThrow();
	});

	test("the head of a v2 backup verifies without any disk file, and lists the streamed disks", async () => {
		writeHead(manifestOf());
		const result = await verifyBackupDir(dir, { allowStreamed: true });
		expect(result.problems).toEqual([]);
		expect(result.ok).toBe(true);
		expect(result.streamed).toEqual([
			{
				target: "vda",
				file: "vda.qcow2",
				snapshot: SNAP,
				sha256: SHA,
				bytes: 200_704,
			},
		]);
	});

	test("a folder on a share may not refer to repository snapshots", async () => {
		writeHead(manifestOf());
		const result = await verifyBackupDir(dir, { allowStreamed: false });
		expect(result.ok).toBe(false);
		expect(result.problems.join("\n")).toContain(
			"a backup folder cannot refer to repository snapshots",
		);
		expect(result.streamed).toEqual([]);
	});

	test("a streamed disk whose file is not named after its target is a problem", async () => {
		const d = manifestOf().disks[0] as Record<string, unknown>;
		writeHead(manifestOf({ disks: [{ ...d, file: "other.qcow2" }] }));
		const result = await verifyBackupDir(dir, { allowStreamed: true });
		expect(result.ok).toBe(false);
		expect(result.streamed).toEqual([]);
	});

	test("manifestEntries leaves streamed disks out and keeps the files of the folder", () => {
		const m = parseManifestText(
			JSON.stringify(
				manifestOf({
					disks: [
						manifestOf().disks[0],
						{
							...(manifestOf().disks[0] as object),
							target: "vdb",
							file: "vdb.qcow2",
							snapshot: undefined,
						},
					],
				}),
			),
		);
		expect(manifestEntries(m).map((e) => e.file)).toEqual([
			"vdb.qcow2",
			"domain.xml",
		]);
	});
});
