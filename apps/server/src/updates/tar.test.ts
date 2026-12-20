import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, test } from "vitest";
import {
	type FixtureEntry,
	gz,
	header,
	longNameRecord,
	paxRecord,
	tarBytes,
} from "./fixtures.js";
import { RELEASE_LIMITS, type TarEntry, walkTarGz } from "./tar.js";

const stream = (buffer: Buffer) => Readable.from([buffer]);

async function walk(
	entries: FixtureEntry[],
	options?: Parameters<typeof tarBytes>[1],
) {
	const seen: TarEntry[] = [];
	const result = await walkTarGz(
		stream(gz(tarBytes(entries, options))),
		(e) => {
			seen.push(e);
			return null;
		},
	);
	return { seen, result };
}

async function pathsOf(archive: Buffer): Promise<string[]> {
	const out: string[] = [];
	await walkTarGz(stream(gz(archive)), (e) => {
		out.push(e.path);
		return null;
	});
	return out;
}

const refused = (
	entries: FixtureEntry[],
	text: RegExp,
	options?: Parameters<typeof tarBytes>[1],
) =>
	expect(walk(entries, options)).rejects.toMatchObject({
		code: "INVALID",
		message: expect.stringMatching(text),
	});

const dir = (name: string): FixtureEntry => ({ name, type: "5" });
const file = (name: string, content = "x"): FixtureEntry => ({ name, content });
const link = (name: string, target: string): FixtureEntry => ({
	name,
	type: "2",
	linkname: target,
});
const hard = (name: string, target: string): FixtureEntry => ({
	name,
	type: "1",
	linkname: target,
});

describe("walkTarGz: what it accepts", () => {
	test("files, folders, symbolic links and hard links, with their content", async () => {
		const chunks: string[] = [];
		const seen: TarEntry[] = [];
		const result = await walkTarGz(
			stream(
				gz(
					tarBytes([
						dir("neo/"),
						dir("neo/a/"),
						file("neo/a/f.txt", "hello"),
						link("neo/a/l", "f.txt"),
						link("neo/up", "a/../a/f.txt"),
						hard("neo/a/h.txt", "neo/a/f.txt"),
						{ name: "neo/empty", content: "" },
					]),
				),
			),
			(e) => {
				seen.push(e);
				return e.path === "neo/a/f.txt"
					? { write: (c) => void chunks.push(c.toString()), end: () => {} }
					: null;
			},
		);
		expect(seen.map((e) => `${e.kind}:${e.path}`)).toEqual([
			"dir:neo",
			"dir:neo/a",
			"file:neo/a/f.txt",
			"symlink:neo/a/l",
			"symlink:neo/up",
			"hardlink:neo/a/h.txt",
			"file:neo/empty",
		]);
		expect(seen[5]?.target).toBe("neo/a/f.txt");
		expect(chunks.join("")).toBe("hello");
		expect(result).toEqual({ entries: 7, unpackedBytes: 5 });
	});

	test("a name longer than 100 bytes through a GNU long-name record, and through a pax record", async () => {
		const long = `neo/${"d".repeat(60)}/${"e".repeat(60)}/file.txt`;
		const data = Buffer.concat([Buffer.from("a"), Buffer.alloc(511)]);
		const withGnu = tarBytes([dir("neo/")], {
			extra: [
				longNameRecord(long),
				header({ name: long.slice(0, 99), content: "a" }),
				data,
			],
		});
		expect(await pathsOf(withGnu)).toEqual(["neo", long]);
		const withPax = tarBytes([dir("neo/")], {
			extra: [
				paxRecord({ path: long }),
				header({ name: "short", content: "a" }),
				data,
			],
		});
		expect(await pathsOf(withPax)).toEqual(["neo", long]);
	});

	test("a ustar prefix is joined to the name", async () => {
		const archive = tarBytes([
			dir("neo/"),
			{ name: "file.txt", prefix: "neo/sub", content: "a" },
		]);
		expect(await pathsOf(archive)).toEqual(["neo", "neo/sub/file.txt"]);
	});
});

describe("walkTarGz: what it refuses", () => {
	test.each([
		["an absolute name", [file("/etc/passwd")], /below neod|absolute/],
		[
			"a name that leaves with ..",
			[dir("neo/"), file("neo/../evil")],
			/"\." or "\.\."/,
		],
		["a . component", [dir("neo/"), file("neo/./x")], /"\." or "\.\."/],
		["an empty component", [dir("neo/"), file("neo//x")], /empty component/],
		[
			"a name outside the top folder",
			[dir("neo/"), file("other/x")],
			/not below neo/,
		],
		["a file at the top", [file("evil")], /not below neo/],
	])("%s", async (_what, entries, text) => {
		await refused(entries, text);
	});

	test("a control character, a NUL-free newline, and invalid UTF-8 in a name", async () => {
		await refused([dir("neo/"), file("neo/a\nb")], /control character/);
		await refused([dir("neo/"), file("neo/a\u0001b")], /control character/);
		await refused(
			[
				dir("neo/"),
				{
					name: "x",
					rawName: Buffer.from([0x6e, 0x65, 0x6f, 0x2f, 0xff, 0xfe]),
					content: "a",
				},
			],
			/not valid UTF-8/,
		);
	});

	test("a component over 255 bytes and a path nested too deep", async () => {
		const data = Buffer.concat([Buffer.from("a"), Buffer.alloc(511)]);
		const named = (name: string) =>
			tarBytes([dir("neo/")], {
				extra: [
					longNameRecord(name),
					header({ name: "x", content: "a" }),
					data,
				],
			});
		await expect(
			pathsOf(named(`neo/${"a".repeat(256)}`)),
		).rejects.toMatchObject({
			message: expect.stringMatching(/component that is too long/),
		});
		const deep = `neo/${Array.from({ length: 41 }, () => "d").join("/")}/f`;
		await expect(pathsOf(named(deep))).rejects.toMatchObject({
			message: expect.stringMatching(/nested too deep/),
		});
		await expect(
			pathsOf(named(`neo/${"a/".repeat(2100)}f`)),
		).rejects.toMatchObject({ message: expect.stringMatching(/too long/) });
	});

	test("a device, a fifo and a contiguous file", async () => {
		for (const type of ["3", "4", "6", "7"])
			await refused(
				[dir("neo/"), { name: "neo/x", type }],
				/kind neod does not unpack/,
			);
	});

	test("a folder or link that carries content", async () => {
		await refused(
			[dir("neo/"), { name: "neo/d/", type: "5", sizeField: 5 }],
			/folder or link has content/,
		);
	});

	test("the same path twice, even as another kind", async () => {
		await refused([dir("neo/"), file("neo/x"), file("neo/x")], /appears twice/);
		await refused([dir("neo/"), file("neo/x"), dir("neo/x/")], /appears twice/);
	});

	test("an entry written through a symbolic link, or below a file", async () => {
		await refused(
			[dir("neo/"), link("neo/l", "."), file("neo/l/evil")],
			/through a symbolic link/,
		);
		await refused(
			[dir("neo/"), link("neo/l", "sub"), dir("neo/l/"), file("neo/l/x")],
			/appears twice|through a symbolic link/,
		);
		await refused(
			[dir("neo/"), file("neo/f"), file("neo/f/x")],
			/below a file/,
		);
	});

	test("symbolic links that are absolute or leave the release", async () => {
		await refused([dir("neo/"), link("neo/l", "/etc/passwd")], /absolute/);
		await refused(
			[dir("neo/"), link("neo/l", "../outside")],
			/out of the release/,
		);
		await refused(
			[dir("neo/"), dir("neo/a/"), link("neo/a/l", "../../x")],
			/out of the release/,
		);
		await refused(
			[dir("neo/"), link("neo/l", "a/../../x")],
			/out of the release/,
		);
		await refused([dir("neo/"), link("neo/l", "")], /no target|empty/);
		await refused([dir("neo/"), link("neo/l", "a\nb")], /control character/);
	});

	test("a chain of links that leads out is refused: a target may not walk past another link, in either order", async () => {
		const chain = [
			dir("neo/"),
			dir("neo/a/"),
			dir("neo/a/b/"),
			dir("neo/a/b/c/"),
			dir("neo/a/b/c/d/"),
		];
		// every target is lexically inside, but the kernel resolves `..` after `sh` from where `sh` points: out to /etc
		const sh = link("neo/a/b/c/d/sh", "../../../..");
		const x = link("neo/x", "a/b/c/d/sh/../../../../../etc");
		await refused([...chain, sh, x], /through another symbolic link/);
		// the link it passes comes later in the archive
		await refused([...chain, x, sh], /through another symbolic link/);
		// a link to a link, and a link into a folder, are fine
		const { seen } = await walk([
			...chain,
			link("neo/a/one", "b"),
			link("neo/two", "a/one"),
			link("neo/three", "a/b/c"),
		]);
		expect(seen.filter((e) => e.kind === "symlink")).toHaveLength(3);
	});

	test("a pax size that differs from the header's decides how much content and padding follow", async () => {
		const data = Buffer.concat([
			Buffer.from("a".repeat(600)),
			Buffer.alloc(424),
		]);
		const archive = tarBytes([dir("neo/")], {
			extra: [
				paxRecord({ size: "600" }),
				header({ name: "neo/f.txt", sizeField: 5 }),
				data,
				// a file after it: only a right padding lets the reader find this header
				header({ name: "neo/g.txt", content: "b" }),
				Buffer.concat([Buffer.from("b"), Buffer.alloc(511)]),
			],
		});
		const files: { path: string; size: number }[] = [];
		await walkTarGz(stream(gz(archive)), (e) => {
			files.push({ path: e.path, size: e.size });
			return null;
		});
		expect(files).toEqual([
			{ path: "neo", size: 0 },
			{ path: "neo/f.txt", size: 600 },
			{ path: "neo/g.txt", size: 1 },
		]);
	});

	test("a link that stays inside is fine, also with .. in the middle", async () => {
		const { seen } = await walk([
			dir("neo/"),
			dir("neo/a/"),
			dir("neo/b/"),
			link("neo/a/l", "../b/x"),
			link("neo/m", "a/../b"),
		]);
		expect(seen).toHaveLength(5);
	});

	test("hard links: to an earlier file only, inside the tree, never through a link", async () => {
		await refused(
			[dir("neo/"), hard("neo/h", "neo/missing")],
			/not an earlier file/,
		);
		await refused(
			[dir("neo/"), hard("neo/h", "neo/later"), file("neo/later")],
			/not an earlier file/,
		);
		await refused(
			[dir("neo/"), dir("neo/d/"), hard("neo/h", "neo/d")],
			/not an earlier file/,
		);
		await refused(
			[dir("neo/"), link("neo/l", "x"), hard("neo/h", "neo/l")],
			/not an earlier file/,
		);
		await refused(
			[dir("neo/"), file("neo/f"), hard("neo/h", "/etc/passwd")],
			/absolute/,
		);
		await refused(
			[dir("neo/"), file("neo/f"), hard("neo/h", "neo/../../etc/passwd")],
			/"\." or "\.\."/,
		);
		await refused(
			[
				dir("neo/"),
				dir("neo/d/"),
				file("neo/d/f"),
				link("neo/l", "d"),
				hard("neo/h", "neo/l/f"),
			],
			/through a symbolic link|not an earlier file/,
		);
	});

	test("a wrong checksum, a truncated archive, a missing end marker, a size that lies", async () => {
		await refused(
			[dir("neo/"), { name: "neo/x", content: "a", badChecksum: true }],
			/checksum/,
		);
		await refused(
			[dir("neo/"), { name: "neo/x", sizeField: 100_000, content: "a" }],
			/ends in the middle|checksum|kind neo/,
		);
		await refused([dir("neo/"), file("neo/x")], /no end marker/, {
			endMarker: false,
		});
		const whole = tarBytes([dir("neo/"), file("neo/x", "z".repeat(2000))]);
		await expect(
			walkTarGz(stream(gz(whole.subarray(0, 700))), () => null),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("not gzip at all, and gzip that is cut off", async () => {
		await expect(
			walkTarGz(stream(Buffer.from("this is not a tarball")), () => null),
		).rejects.toBeTruthy();
		const whole = gz(tarBytes([dir("neo/"), file("neo/x", "z".repeat(5000))]));
		await expect(
			walkTarGz(stream(whole.subarray(0, whole.length - 12)), () => null),
		).rejects.toBeTruthy();
	});

	test("too many entries, and more unpacked bytes than allowed", async () => {
		const many = Array.from({ length: 6 }, (_, i) => file(`neo/f${i}`));
		await expect(
			walkTarGz(stream(gz(tarBytes([dir("neo/"), ...many]))), () => null, {
				...RELEASE_LIMITS,
				maxEntries: 5,
			}),
		).rejects.toMatchObject({
			message: expect.stringMatching(/too many entries/),
		});
		await expect(
			walkTarGz(
				stream(gz(tarBytes([dir("neo/"), file("neo/a", "x".repeat(600))]))),
				() => null,
				{
					...RELEASE_LIMITS,
					maxUnpackedBytes: 500,
				},
			),
		).rejects.toMatchObject({
			message: expect.stringMatching(/more than the allowed size/),
		});
	});

	test("a decompression bomb is stopped by what it unpacks to, not by its size", async () => {
		const zeros = Buffer.alloc(2 * 1024 * 1024);
		const padded = gzipSync(
			Buffer.concat([tarBytes([dir("neo/")], { endMarker: false }), zeros]),
		);
		await expect(
			walkTarGz(stream(padded), () => null, {
				...RELEASE_LIMITS,
				maxUnpackedBytes: 1000,
				maxEntries: 10,
			}),
		).rejects.toBeTruthy();
	});
});

describe("walkTarGz with an archive made by the system tar", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	});

	test("long names, symbolic links and hard links of a real tar are understood", async () => {
		const root = mkdtempSync(join(tmpdir(), "neo-tar-"));
		dirs.push(root);
		const deep = join(root, "neo", "a".repeat(80), "b".repeat(80));
		mkdirSync(deep, { recursive: true });
		writeFileSync(join(deep, "file.txt"), "content");
		writeFileSync(join(root, "neo", "VERSION"), "1\n");
		symlinkSync("VERSION", join(root, "neo", "link"));
		execFileSync("ln", [
			join(root, "neo", "VERSION"),
			join(root, "neo", "hard"),
		]);
		const archive = join(root, "out.tar.gz");
		execFileSync("tar", ["-czf", archive, "-C", root, "neo"]);
		const { createReadStream } = await import("node:fs");
		const seen: TarEntry[] = [];
		await walkTarGz(createReadStream(archive), (e) => {
			seen.push(e);
			return null;
		});
		const paths = seen.map((e) => e.path);
		expect(paths).toContain(`neo/${"a".repeat(80)}/${"b".repeat(80)}/file.txt`);
		expect(seen.find((e) => e.path === "neo/link")?.kind).toBe("symlink");
		const kinds = seen
			.filter((e) => e.path === "neo/VERSION" || e.path === "neo/hard")
			.map((e) => e.kind);
		expect(kinds.sort()).toEqual(["file", "hardlink"]);
	});
});
