import { execFile } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { crc32 } from "node:zlib";
import { describe, expect, test } from "vitest";
import {
	type TarEntry,
	tarEntries,
	type ZipItem,
	zipNameProblem,
	zipStream,
} from "./tar-zip.js";

// ---- a small ustar/PAX writer for the tests ----

const octal = (n: number, len: number): string =>
	`${n.toString(8).padStart(len - 1, "0")}\0`;

function header(
	name: string,
	size: number,
	flag: string,
	mtime = 1_700_000_000,
): Buffer {
	const h = Buffer.alloc(512);
	h.write(name.slice(0, 100), 0);
	h.write(octal(0o644, 8), 100);
	h.write(octal(0, 8), 108);
	h.write(octal(0, 8), 116);
	h.write(octal(size, 12), 124);
	h.write(octal(mtime, 12), 136);
	h.write("        ", 148);
	h.write(flag, 156);
	h.write("ustar\0", 257);
	h.write("00", 263);
	let sum = 0;
	for (const b of h) sum += b;
	h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
	return h;
}

const padTo512 = (b: Buffer): Buffer =>
	Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);

function paxHeader(records: Record<string, string>): Buffer {
	let body = "";
	for (const [k, v] of Object.entries(records)) {
		const rest = ` ${k}=${v}\n`;
		let len = rest.length + 1;
		while (String(len).length + rest.length !== len)
			len = String(len).length + rest.length;
		body += `${len}${rest}`;
	}
	const data = Buffer.from(body);
	return Buffer.concat([header("PaxHeader", data.length, "x"), padTo512(data)]);
}

function tar(
	entries: { name: string; data?: string; dir?: boolean; long?: boolean }[],
): Buffer {
	const parts: Buffer[] = [];
	for (const e of entries) {
		if (e.long) parts.push(paxHeader({ path: e.name }));
		if (e.dir) parts.push(header(`${e.name}/`, 0, "5"));
		else {
			const data = Buffer.from(e.data ?? "");
			parts.push(header(e.name, data.length, "0"), padTo512(data));
		}
	}
	parts.push(Buffer.alloc(1024));
	return Buffer.concat(parts);
}

async function* chunks(b: Buffer, size: number): AsyncGenerator<Buffer> {
	for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

async function collect(source: AsyncIterable<Buffer>): Promise<Buffer> {
	const out: Buffer[] = [];
	for await (const c of source) out.push(c);
	return Buffer.concat(out);
}

async function readEntries(
	source: AsyncIterable<Buffer>,
): Promise<{ entry: Omit<TarEntry, "body">; text: string }[]> {
	const out: { entry: Omit<TarEntry, "body">; text: string }[] = [];
	for await (const e of tarEntries(source)) {
		const { body, ...rest } = e;
		out.push({ entry: rest, text: (await collect(body)).toString() });
	}
	return out;
}

// ---- a zip reader for the tests (ZIP64 aware) ----

function readZip(zip: Buffer): { name: string; data: Buffer; crc: number }[] {
	const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
	expect(eocd).toBeGreaterThan(0);
	const loc = eocd - 20;
	expect(zip.readUInt32LE(loc)).toBe(0x07064b50);
	const e64 = Number(zip.readBigUInt64LE(loc + 8));
	expect(zip.readUInt32LE(e64)).toBe(0x06064b50);
	const count = Number(zip.readBigUInt64LE(e64 + 32));
	let at = Number(zip.readBigUInt64LE(e64 + 48));
	const out: { name: string; data: Buffer; crc: number }[] = [];
	for (let i = 0; i < count; i++) {
		expect(zip.readUInt32LE(at)).toBe(0x02014b50);
		const crc = zip.readUInt32LE(at + 16);
		const nameLen = zip.readUInt16LE(at + 28);
		const extraLen = zip.readUInt16LE(at + 30);
		const name = zip.subarray(at + 46, at + 46 + nameLen).toString("utf8");
		const extra = zip.subarray(at + 46 + nameLen, at + 46 + nameLen + extraLen);
		expect(extra.readUInt16LE(0)).toBe(1);
		const size = Number(extra.readBigUInt64LE(4));
		const off = Number(extra.readBigUInt64LE(20));
		expect(zip.readUInt32LE(off)).toBe(0x04034b50);
		const ln = zip.readUInt16LE(off + 26);
		const le = zip.readUInt16LE(off + 28);
		const start = off + 30 + ln + le;
		out.push({ name, data: zip.subarray(start, start + size), crc });
		at += 46 + nameLen + extraLen;
	}
	return out;
}

describe("tarEntries", () => {
	test("files and folders in order, however the bytes arrive", async () => {
		const archive = tar([
			{ name: "d", dir: true },
			{ name: "d/a.txt", data: "hello" },
			{ name: "d/b.bin", data: "x".repeat(1500) },
			{ name: "d/empty", data: "" },
		]);
		for (const size of [1, 7, 512, 100_000]) {
			const got = await readEntries(chunks(archive, size));
			expect(
				got.map((g) => [g.entry.name, g.entry.type, g.entry.size]),
			).toEqual([
				["d", "dir", 0],
				["d/a.txt", "file", 5],
				["d/b.bin", "file", 1500],
				["d/empty", "file", 0],
			]);
			expect(got[1]?.text).toBe("hello");
			expect(got[2]?.text).toBe("x".repeat(1500));
			expect(got[1]?.entry.mtime).toBe(1_700_000_000_000);
		}
	});

	test("a long name from a PAX header, a leading slash is dropped", async () => {
		const long = `/${"deep/".repeat(40)}file.txt`;
		const got = await readEntries(
			chunks(tar([{ name: long, data: "x", long: true }]), 300),
		);
		expect(got[0]?.entry.name).toBe(long.slice(1));
		expect(got[0]?.text).toBe("x");
	});

	test("an entry the consumer does not read is skipped", async () => {
		const archive = tar([
			{ name: "a", data: "A".repeat(2000) },
			{ name: "b", data: "B" },
		]);
		const names: string[] = [];
		for await (const e of tarEntries(chunks(archive, 333))) names.push(e.name);
		expect(names).toEqual(["a", "b"]);
	});

	test("a cut archive is an error, not a short file", async () => {
		const archive = tar([{ name: "a", data: "A".repeat(2000) }]).subarray(
			0,
			900,
		);
		await expect(readEntries(chunks(archive, 100))).rejects.toThrow(
			/too early/,
		);
	});
});

describe("zipNameProblem", () => {
	test.each([
		["a/b.txt", null],
		["a/ü.txt", null],
		["../x", "leads out"],
		["a/../x", "leads out"],
		["/etc/x", "absolute"],
		["a//b", "empty part"],
		["a\\b", "bad character"],
		["", "no name"],
	])("%s", (name, problem) => {
		const got = zipNameProblem(name);
		if (problem === null) expect(got).toBeNull();
		else expect(got).toContain(problem);
	});
});

describe("zipStream", () => {
	async function* items(list: ZipItem[]): AsyncGenerator<ZipItem> {
		for (const i of list) yield i;
	}

	test("a zip that a reader opens: names, bytes, CRCs and folders", async () => {
		const zip = await collect(
			zipStream(
				items([
					{ name: "docs", dir: true },
					{ name: "docs/a.txt", body: chunks(Buffer.from("alpha"), 2) },
					{ name: "ü ñ/日本.txt", body: chunks(Buffer.from("beta"), 100) },
					{ name: "empty", body: chunks(Buffer.alloc(0), 10) },
				]),
			),
		);
		const files = readZip(zip);
		expect(files.map((f) => f.name)).toEqual([
			"docs/",
			"docs/a.txt",
			"ü ñ/日本.txt",
			"empty",
		]);
		expect(files[1]?.data.toString()).toBe("alpha");
		expect(files[1]?.crc).toBe(crc32(Buffer.from("alpha")));
		expect(files[2]?.data.toString()).toBe("beta");
		expect(files[3]?.data.length).toBe(0);
	});

	test("a name that leads out of the folder stops the zip", async () => {
		await expect(
			collect(
				zipStream(
					items([{ name: "../evil", body: chunks(Buffer.from("x"), 1) }]),
				),
			),
		).rejects.toThrow(/leads out/);
	});

	test("a folder as a tar stream becomes entries below the folder's own name", async () => {
		const archive = tar([
			{ name: "proj", dir: true },
			{ name: "proj/src", dir: true },
			{ name: "proj/src/main.ts", data: "code" },
		]);
		async function* fromTar(): AsyncGenerator<ZipItem> {
			for await (const e of tarEntries(chunks(archive, 64))) {
				if (e.type === "other") continue;
				yield {
					name: e.name,
					dir: e.type === "dir",
					mtime: e.mtime,
					body: e.body,
				};
			}
		}
		const files = readZip(await collect(zipStream(fromTar())));
		expect(files.map((f) => f.name)).toEqual([
			"proj/",
			"proj/src/",
			"proj/src/main.ts",
		]);
		expect(files[2]?.data.toString()).toBe("code");
	});

	const unzip = "/usr/bin/unzip";
	test.runIf(existsSync(unzip))("the system's unzip accepts it", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-zip-"));
		try {
			const zip = await collect(
				zipStream(
					items([
						{ name: "x", dir: true },
						{ name: "x/one.txt", body: chunks(Buffer.from("1"), 1) },
						{ name: "two.bin", body: chunks(Buffer.alloc(70_000, 7), 4096) },
					]),
				),
			);
			const file = join(dir, "t.zip");
			writeFileSync(file, zip);
			const run = promisify(execFile);
			const { stdout } = await run(unzip, ["-t", file]);
			expect(stdout).toContain("No errors detected");
			await run(unzip, ["-q", file, "-d", join(dir, "out")]);
			expect(readFileSync(join(dir, "out", "x", "one.txt"), "utf8")).toBe("1");
			expect(readFileSync(join(dir, "out", "two.bin")).length).toBe(70_000);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
