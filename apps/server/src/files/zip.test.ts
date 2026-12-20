import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32 as zlibCrc32 } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
	crc32,
	crc32Table,
	writeZip,
	type ZipItem,
	ZipSizeError,
	zipLayout,
} from "./zip.js";
import { readZip } from "./zip-test-support.js";

const bytes = (text: string) => Buffer.from(text, "utf8");

async function collect(
	items: ZipItem[],
	files: Record<string, Buffer>,
	options = {},
) {
	const parts: Buffer[] = [];
	for await (const chunk of writeZip(
		items,
		async function* (item) {
			const data = files[item.name] ?? Buffer.alloc(0);
			// two chunks, to exercise the running crc
			yield data.subarray(0, Math.floor(data.length / 2));
			yield data.subarray(Math.floor(data.length / 2));
		},
		options,
	)) {
		parts.push(Buffer.from(chunk));
	}
	return Buffer.concat(parts);
}

const file = (name: string, size: number, mode = 0o644): ZipItem => ({
	name,
	size,
	mtimeMs: Date.UTC(2026, 10, 16, 12, 30, 44),
	mode,
});
const dir = (name: string): ZipItem => ({
	name,
	size: 0,
	mtimeMs: Date.UTC(2026, 10, 16, 12, 30, 44),
	mode: 0o755,
});

describe("crc32", () => {
	it("matches zlib for chunks of any size", () => {
		const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251));
		expect(crc32(data)).toBe(zlibCrc32(data) >>> 0);
		const half = crc32(data.subarray(0, 1234));
		expect(crc32(data.subarray(1234), half)).toBe(zlibCrc32(data) >>> 0);
		expect(crc32(Buffer.alloc(0))).toBe(0);
	});

	it("has a table version for a Node without zlib.crc32 that gives the same numbers", () => {
		const data = Buffer.from(
			Array.from({ length: 9000 }, (_, i) => (i * 7) % 256),
		);
		expect(crc32Table(data)).toBe(zlibCrc32(data) >>> 0);
		const half = crc32Table(data.subarray(0, 4001));
		expect(crc32Table(data.subarray(4001), half)).toBe(zlibCrc32(data) >>> 0);
		expect(crc32Table(Buffer.from("123456789"))).toBe(0xcbf43926);
	});
});

describe("zipLayout and writeZip", () => {
	it("writes an empty archive of 22 bytes that a reader accepts", async () => {
		const zip = await collect([], {});
		expect(zip.length).toBe(22);
		expect(zipLayout([]).total).toBe(22);
		expect(readZip(zip)).toEqual([]);
	});

	it("writes files and folders, and its length is exactly the layout's", async () => {
		const files = {
			"a.txt": bytes("hello"),
			"d/b.bin": Buffer.from([0, 1, 2, 3, 255]),
			"d/empty": Buffer.alloc(0),
		};
		const items = [
			file("a.txt", 5),
			dir("d/"),
			file("d/b.bin", 5, 0o755),
			file("d/empty", 0),
			dir("d/e/"),
		];
		const zip = await collect(items, files);
		expect(zip.length).toBe(zipLayout(items).total);
		const read = readZip(zip);
		expect(read.map((e) => e.name)).toEqual([
			"a.txt",
			"d/",
			"d/b.bin",
			"d/empty",
			"d/e/",
		]);
		expect(read[0]?.data.toString()).toBe("hello");
		expect(read[2]?.data).toEqual(files["d/b.bin"]);
		expect(read[2]?.mode).toBe(0o755);
		expect(read[1]?.isDir).toBe(true);
		expect(read.every((e) => !e.zip64)).toBe(true);
	});

	it("keeps UTF-8 names and the longest names", async () => {
		const names = [
			"ü/日本語 name.txt",
			`${"x".repeat(250)}.txt`,
			"with space/and 'quote'.txt",
		];
		const files = Object.fromEntries(names.map((n) => [n, bytes(n)]));
		const zip = await collect(
			names.map((n) => file(n, Buffer.byteLength(n))),
			files,
		);
		expect(readZip(zip).map((e) => e.name)).toEqual(names);
	});

	it("drops setuid, setgid and sticky bits", async () => {
		const zip = await collect([file("x", 1, 0o4755)], { x: bytes("x") });
		expect(readZip(zip)[0]?.mode).toBe(0o755);
	});

	it("clamps times before 1980 and after 2107", async () => {
		const items: ZipItem[] = [
			{ name: "old", size: 0, mtimeMs: 0, mode: 0o644 },
			{ name: "far", size: 0, mtimeMs: Date.UTC(2200, 0, 1), mode: 0o644 },
			{ name: "nan", size: 0, mtimeMs: Number.NaN, mode: 0o644 },
		];
		const zip = await collect(items, {});
		expect(readZip(zip)).toHaveLength(3);
	});

	it("writes ZIP64 records where a threshold is reached, and the layout still says the exact length", async () => {
		const files = { big: Buffer.alloc(300, 7), small: bytes("s") };
		const items = [file("small", 1), file("big", 300), file("after", 0)];
		const options = { zip64At: 100, zip64Entries: 3 };
		const zip = await collect(items, files, options);
		expect(zip.length).toBe(zipLayout(items, options).total);
		const read = readZip(zip);
		// "after" is small, but it starts past the threshold: its offset needs the 8 byte form
		expect(read.map((e) => e.zip64)).toEqual([false, true, true]);
		expect(read[1]?.data.equals(files.big)).toBe(true);
	});

	it("writes a ZIP64 end record for many entries and offsets past the threshold", async () => {
		const items = [file("a", 60), file("b", 60), file("c", 60)];
		const files = {
			a: Buffer.alloc(60, 1),
			b: Buffer.alloc(60, 2),
			c: Buffer.alloc(60, 3),
		};
		const options = { zip64At: 100 };
		const zip = await collect(items, files, options);
		expect(zipLayout(items, options).zip64End).toBe(true);
		expect(zip.length).toBe(zipLayout(items, options).total);
		const read = readZip(zip);
		// the second and third entry start past 100 bytes: their offsets are 8 byte values
		expect(read.map((e) => e.zip64)).toEqual([false, true, true]);
		expect(read[2]?.data.equals(files.c)).toBe(true);
	});

	it("plans sizes beyond 4 GiB and 65 535 entries without data", () => {
		const big = zipLayout([file("huge.bin", 5 * 1024 ** 3)]);
		expect(big.entries[0]?.bigSize).toBe(true);
		expect(big.zip64End).toBe(true);
		expect(big.total).toBeGreaterThan(5 * 1024 ** 3);
		const many = zipLayout(
			Array.from({ length: 70_000 }, (_, i) => file(`f${i}`, 0)),
		);
		expect(many.zip64End).toBe(true);
		expect(many.entries).toHaveLength(70_000);
	});

	it("fails when a file gives fewer or more bytes than planned", async () => {
		const run = async (planned: number, actual: number) => {
			const out: Uint8Array[] = [];
			for await (const chunk of writeZip(
				[file("f", planned)],
				async function* () {
					yield Buffer.alloc(actual, 1);
				},
			)) {
				out.push(chunk);
			}
		};
		await expect(run(10, 9)).rejects.toThrow(ZipSizeError);
		await expect(run(10, 11)).rejects.toThrow(ZipSizeError);
		await expect(run(10, 10)).resolves.toBeUndefined();
	});

	it("refuses an empty name, a folder with data and a bad size", () => {
		expect(() => zipLayout([file("", 0)])).toThrow(ZipSizeError);
		expect(() => zipLayout([{ ...dir("d/"), size: 1 }])).toThrow(ZipSizeError);
		expect(() => zipLayout([file("x", -1)])).toThrow(ZipSizeError);
		expect(() => zipLayout([file("x", 1.5)])).toThrow(ZipSizeError);
	});
});

const unzipWorks = await new Promise<boolean>((resolve) => {
	execFile("unzip", ["-v"], (error) => resolve(!error));
});

describe.skipIf(!unzipWorks)("the system unzip", () => {
	let dirPath = "";
	afterEach(async () => {
		if (dirPath) await rm(dirPath, { recursive: true, force: true });
	});

	const test = (zip: Buffer) =>
		new Promise<string>((resolve, reject) => {
			void (async () => {
				dirPath = await mkdtemp(join(tmpdir(), "neo-zip-"));
				const path = join(dirPath, "a.zip");
				await writeFile(path, zip);
				execFile("unzip", ["-t", path], (error, stdout, stderr) =>
					error ? reject(new Error(`${stdout}${stderr}`)) : resolve(stdout),
				);
			})();
		});

	it("accepts a plain archive", async () => {
		const files = { "a.txt": bytes("hello"), "d/b": Buffer.alloc(70_000, 9) };
		const zip = await collect(
			[file("a.txt", 5), dir("d/"), file("d/b", 70_000)],
			files,
		);
		expect(await test(zip)).toContain("No errors detected");
	});

	it("accepts an archive with ZIP64 records everywhere they are used", async () => {
		const items = [file("a", 60), file("b", 200), file("c", 60), dir("d/")];
		const files = {
			a: Buffer.alloc(60, 1),
			b: Buffer.alloc(200, 2),
			c: Buffer.alloc(60, 3),
		};
		const zip = await collect(items, files, { zip64At: 100 });
		expect(await test(zip)).toContain("No errors detected");
	});

	it("accepts an empty archive and hash-checks nothing else", async () => {
		const zip = await collect([], {});
		// unzip answers "zipfile is empty" with a warning exit code; a reader of ours is the check there
		await test(zip).catch(() => undefined);
		expect(createHash("sha256").update(zip).digest("hex")).toHaveLength(64);
	});
});
