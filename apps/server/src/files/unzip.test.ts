import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	entryStream,
	normaliseEntryName,
	readCentralDirectory,
	type UnzipEntry,
	UnzipError,
} from "./unzip.js";
import { type BuildZipEntry, buildZip } from "./zip-test-support.js";

let dir = "";
const handles: FileHandle[] = [];

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-unzip-"));
});
afterEach(async () => {
	for (const handle of handles.splice(0)) await handle.close();
	rmSync(dir, { recursive: true, force: true });
});

const LIMITS = {
	maxEntries: 20_000,
	maxBytes: 64 * 1024 * 1024,
	maxDepth: 32,
	ratioMax: 100,
	ratioFloorBytes: 1024 * 1024,
};

let counter = 0;
async function openZip(zip: Buffer): Promise<FileHandle> {
	const path = join(dir, `z${counter++}.zip`);
	writeFileSync(path, zip);
	const handle = await open(path, "r");
	handles.push(handle);
	return handle;
}

async function read(
	zip: Buffer,
	limits: Partial<typeof LIMITS> = {},
): Promise<UnzipEntry[]> {
	const handle = await openZip(zip);
	return readCentralDirectory(handle, zip.length, { ...LIMITS, ...limits });
}

async function content(zip: Buffer, entry: UnzipEntry): Promise<Buffer> {
	const handle = await openZip(zip);
	const chunks: Buffer[] = [];
	for await (const chunk of entryStream(handle, entry)) {
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks);
}

const refuses = async (
	zip: Buffer,
	code: "INVALID" | "TOO_LARGE" = "INVALID",
	limits: Partial<typeof LIMITS> = {},
) => {
	await expect(read(zip, limits)).rejects.toMatchObject({
		name: "UnzipError",
		code,
	});
};

const file = (name: string, text = "x"): BuildZipEntry => ({
	name,
	data: Buffer.from(text),
});

describe("readCentralDirectory", () => {
	test("reads a stored and a deflated entry back with the right bytes", async () => {
		const zip = buildZip([
			{ name: "a.txt", data: Buffer.from("stored bytes") },
			{ name: "b.txt", data: Buffer.from("deflated ".repeat(50)), method: 8 },
		]);
		const entries = await read(zip);
		expect(entries.map((e) => [e.name, e.kind, e.method])).toEqual([
			["a.txt", "file", 0],
			["b.txt", "file", 8],
		]);
		expect(await content(zip, entries[0] as UnzipEntry)).toEqual(
			Buffer.from("stored bytes"),
		);
		expect(await content(zip, entries[1] as UnzipEntry)).toEqual(
			Buffer.from("deflated ".repeat(50)),
		);
	});

	test("reads a ZIP64 archive", async () => {
		const zip = buildZip([file("a.txt", "one"), file("d/b.txt", "two")], {
			zip64: true,
		});
		const entries = await read(zip);
		expect(entries.map((e) => e.name)).toEqual(["a.txt", "d/b.txt"]);
		expect(await content(zip, entries[1] as UnzipEntry)).toEqual(
			Buffer.from("two"),
		);
	});

	test("bytes between the central directory and the end record do no harm", async () => {
		const zip = buildZip([file("a.txt")], {
			extraBeforeEocd: Buffer.from("padding"),
		});
		expect((await read(zip)).map((e) => e.name)).toEqual(["a.txt"]);
	});

	test("folders come back without the trailing slash", async () => {
		const entries = await read(buildZip([{ name: "d/" }, file("d/f")]));
		expect(entries[0]).toMatchObject({ name: "d", kind: "dir", depth: 1 });
		expect(entries[1]).toMatchObject({ name: "d/f", kind: "file", depth: 2 });
	});

	test.each([
		["../a"],
		["/etc/x"],
		["C:x"],
		["//host/share"],
		["a/../../b"],
		["a\\..\\b"],
		["a\0b"],
		["x".repeat(256)],
		["./"],
	])("refuses the name %j", async (name) => {
		await refuses(buildZip([file(name)]));
	});

	test("refuses depth 33 and takes depth 32", async () => {
		await refuses(buildZip([file(`${"a/".repeat(32)}f`)]));
		const ok = await read(buildZip([file(`${"a/".repeat(31)}f`)]));
		expect(ok[0]?.depth).toBe(32);
	});

	test("a backslash is a separator and a leading ./ is dropped", async () => {
		const entries = await read(buildZip([file("./a\\b.txt")]));
		expect(entries[0]?.name).toBe("a/b.txt");
	});

	test("refuses duplicate names after normalisation", async () => {
		await refuses(buildZip([file("a/b"), file("a/b")]));
		await refuses(buildZip([file("a/b"), file("a//b")]));
	});

	test("refuses a file that is also a folder prefix of another entry", async () => {
		await refuses(buildZip([file("a"), file("a/b")]));
	});

	test("refuses a link that is also a folder prefix of another entry", async () => {
		await refuses(
			buildZip([
				{ name: "a", data: Buffer.from("/etc"), mode: 0o120777 },
				file("a/b"),
			]),
		);
	});

	test("a symlink and a character device come back as link and special", async () => {
		const entries = await read(
			buildZip([
				{ name: "l", data: Buffer.from("/etc"), mode: 0o120777 },
				{ name: "c", mode: 0o020666 },
				{ name: "f", data: Buffer.from("x") },
			]),
		);
		expect(entries.map((e) => e.kind)).toEqual(["link", "special", "file"]);
	});

	test("refuses more entries than the cap", async () => {
		const zip = buildZip([file("a"), file("b"), file("c"), file("d")]);
		await refuses(zip, "TOO_LARGE", { maxEntries: 3 });
	});

	// M-3: the directory is read into memory in one piece, so its size is bounded by about 2 KiB per entry, not 8 KiB
	test("refuses a directory far larger than 2 KiB an entry allows", async () => {
		const part = "a".repeat(250);
		const names = Array.from(
			{ length: 100 },
			(_, i) => `${String(i).padStart(3, "0")}${`/${part}`.repeat(15)}`,
		);
		const zip = buildZip(names.map((name) => file(name)));
		// 100 entries of about 3.9 KB: 390 KB, above 100 x 2 KiB + 64 KiB and far below 100 x 8 KiB
		await refuses(zip, "TOO_LARGE", { maxEntries: 100, maxDepth: 64 });
	});

	test("refuses more declared bytes than the cap", async () => {
		const zip = buildZip([file("a", "12345"), file("b", "12345")]);
		await refuses(zip, "TOO_LARGE", { maxBytes: 9 });
	});

	test("refuses a 2 MiB entry of zeros that deflates to a few KiB (a bomb)", async () => {
		const zip = buildZip([
			{ name: "z", data: Buffer.alloc(2 * 1024 * 1024), method: 8 },
		]);
		await refuses(zip, "TOO_LARGE");
	});

	test("lets a 900 KiB entry with a high ratio pass (under the floor)", async () => {
		const zip = buildZip([
			{ name: "z", data: Buffer.alloc(900 * 1024), method: 8 },
		]);
		expect(await read(zip)).toHaveLength(1);
	});

	test("refuses an encrypted entry", async () => {
		await refuses(buildZip([{ ...file("a"), flags: 0x0801 }]));
	});

	test("refuses a compression method that is not store or deflate", async () => {
		const zip = buildZip([file("a")]);
		// the central record's method field: the last 'PK\1\2' header
		const central = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
		zip.writeUInt16LE(12, central + 10);
		await refuses(zip);
	});

	test("refuses a local header whose name differs from the central record", async () => {
		const zip = buildZip([file("abc")]);
		zip[30] = "z".charCodeAt(0);
		await refuses(zip);
	});

	test("refuses an archive without an end record", async () => {
		await refuses(Buffer.from("not a zip file at all, no end record here"));
	});

	test("refuses a central directory outside the file", async () => {
		const zip = buildZip([file("a")]);
		zip.writeUInt32LE(0x7fffffff, zip.length - 6);
		await refuses(zip);
	});

	test("a Latin-1 name without the UTF-8 flag is a bad name and the rest reads fine", async () => {
		const entries = await read(
			buildZip([
				{ name: "x", rawName: Buffer.from([0x63, 0xe9, 0x2e, 0x74]), flags: 0 },
				file("ok.txt"),
			]),
		);
		expect(entries[0]?.kind).toBe("badname");
		expect(entries[0]?.name).toContain("�");
		expect(entries[1]).toMatchObject({ name: "ok.txt", kind: "file" });
	});

	test("a flagged name with invalid UTF-8 is a bad name", async () => {
		const entries = await read(
			buildZip([
				{ name: "x", rawName: Buffer.from([0x63, 0xff, 0xfe]), flags: 0x0800 },
			]),
		);
		expect(entries[0]?.kind).toBe("badname");
	});

	test("a plain ASCII name without the UTF-8 flag reads fine", async () => {
		const entries = await read(buildZip([{ ...file("plain.txt"), flags: 0 }]));
		expect(entries[0]).toMatchObject({ name: "plain.txt", kind: "file" });
	});

	test("a bad name still counts towards the entry cap", async () => {
		const zip = buildZip([
			{ name: "x", rawName: Buffer.from([0xe9]), flags: 0 },
			file("a"),
			file("b"),
		]);
		await refuses(zip, "TOO_LARGE", { maxEntries: 2 });
	});

	test("mode 0o100755 is executable, 0o104644 (setuid, no execute) is not", async () => {
		const entries = await read(
			buildZip([
				{ ...file("x"), mode: 0o100755 },
				{ ...file("y"), mode: 0o104644 },
				{ ...file("z"), mode: 0o100644 },
			]),
		);
		expect(entries.map((e) => e.executable)).toEqual([true, false, false]);
	});

	test("__MACOSX entries are marked", async () => {
		const entries = await read(
			buildZip([file("__MACOSX/._a"), file("a"), { name: "__MACOSX/" }]),
		);
		expect(entries.map((e) => e.macosMetadata)).toEqual([true, false, true]);
	});
});

describe("entryStream", () => {
	test("fails with TOO_LARGE the moment the output exceeds the declared size", async () => {
		const zip = buildZip([
			{
				name: "a",
				data: Buffer.from("0123456789".repeat(100)),
				method: 8,
				declaredSize: 10,
			},
		]);
		const entries = await read(zip);
		await expect(content(zip, entries[0] as UnzipEntry)).rejects.toMatchObject({
			name: "UnzipError",
			code: "TOO_LARGE",
		});
	});

	test("fails when the data is shorter than the declared size", async () => {
		const zip = buildZip([
			{
				name: "a",
				data: Buffer.from("0123456789"),
				method: 8,
				declaredSize: 50,
			},
		]);
		const entries = await read(zip);
		await expect(content(zip, entries[0] as UnzipEntry)).rejects.toMatchObject({
			name: "UnzipError",
			code: "INVALID",
		});
	});

	test("fails on a wrong CRC", async () => {
		const zip = buildZip([file("a", "hello world")]);
		const entries = await read(zip);
		// flip a data byte of the stored entry (the data follows the 30 byte header and the name)
		zip[31] = (zip[31] as number) ^ 0xff;
		await expect(content(zip, entries[0] as UnzipEntry)).rejects.toMatchObject({
			name: "UnzipError",
			code: "INVALID",
		});
	});

	test("fails on corrupt deflate data", async () => {
		const zip = buildZip([
			{ name: "a", data: Buffer.from("abc".repeat(100)), method: 8 },
		]);
		const entries = await read(zip);
		for (let i = 0; i < 6; i++) zip[31 + i] = 0xff;
		await expect(content(zip, entries[0] as UnzipEntry)).rejects.toBeInstanceOf(
			UnzipError,
		);
	});
});

describe("normaliseEntryName", () => {
	test("normalises and refuses", () => {
		expect(normaliseEntryName("a//b/./c/")).toBe("a/b/c");
		expect(() => normaliseEntryName("a/../b")).toThrow(UnzipError);
		expect(() => normaliseEntryName("")).toThrow(UnzipError);
		expect(() => normaliseEntryName("/a")).toThrow(UnzipError);
	});
});
