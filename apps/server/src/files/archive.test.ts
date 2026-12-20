import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	renameSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createOps, type Ops, type Reply } from "./ops.js";
import { readZip } from "./zip-test-support.js";

// The archive op of the file helper: a zip of the entries named in a folder, with the exact length known before the
// first byte. Real temporary folders, the in-process helper (the same code the real helper runs).

let base = "";
let ops: Ops;
const real = (path: string) => join(base, path);
const sha = (data: Buffer | string) =>
	createHash("sha256").update(data).digest("hex");
const none = async function* (): AsyncGenerator<Uint8Array> {};

const archive = (
	dir: string,
	names: string[],
	extra: Partial<{
		dryRun: boolean;
		maxEntries: number;
		maxBytes: number;
	}> = {},
	using: Ops = ops,
) =>
	using.run(
		{
			op: "archive",
			dir,
			names,
			dryRun: extra.dryRun ?? false,
			maxEntries: extra.maxEntries ?? 50_000,
			maxBytes: extra.maxBytes ?? 1024 ** 4,
		},
		none(),
	);

async function bytesOf(reply: Reply): Promise<Buffer> {
	const parts: Buffer[] = [];
	if (reply.body instanceof Uint8Array) parts.push(Buffer.from(reply.body));
	else if (reply.body) {
		for await (const chunk of reply.body) parts.push(Buffer.from(chunk));
	}
	return Buffer.concat(parts);
}

const entriesOf = async (reply: Reply) =>
	Object.fromEntries(readZip(await bytesOf(reply)).map((e) => [e.name, e]));

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-archive-"));
	mkdirSync(real("/data/tree/sub/deeper"), { recursive: true });
	mkdirSync(real("/data/tree/empty"));
	writeFileSync(real("/data/tree/a.txt"), "hello");
	writeFileSync(real("/data/tree/zero"), "");
	writeFileSync(real("/data/tree/big.bin"), Buffer.alloc(700_000, 3));
	writeFileSync(real("/data/tree/sub/b.txt"), "bee");
	writeFileSync(real("/data/tree/sub/deeper/c.txt"), "sea");
	writeFileSync(real("/data/one.txt"), "one");
	writeFileSync(real("/data/two.txt"), "two");
	mkdirSync(real("/outside"));
	writeFileSync(real("/outside/secret.txt"), "secret");
	ops = createOps({ root: base, user: "user" });
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("a folder as a zip", () => {
	test("round trip: every file comes back byte for byte, with the exact announced length", async () => {
		const reply = await archive("/data", ["tree"]);
		const zip = await bytesOf(reply);
		expect(reply.result.size).toBe(zip.length);
		expect(reply.result.name).toBe("tree.zip");
		expect(reply.result.entries).toBe(9);
		expect(reply.result.skipped).toEqual({
			links: 0,
			special: 0,
			mounts: 0,
			unreadable: 0,
		});
		const entries = Object.fromEntries(readZip(zip).map((e) => [e.name, e]));
		expect(Object.keys(entries).sort()).toEqual(
			[
				"tree/",
				"tree/a.txt",
				"tree/big.bin",
				"tree/empty/",
				"tree/sub/",
				"tree/sub/b.txt",
				"tree/sub/deeper/",
				"tree/sub/deeper/c.txt",
				"tree/zero",
			].sort(),
		);
		expect(sha(entries["tree/big.bin"]?.data as Buffer)).toBe(
			sha(Buffer.alloc(700_000, 3)),
		);
		expect(entries["tree/a.txt"]?.data.toString()).toBe("hello");
		expect(entries["tree/zero"]?.size).toBe(0);
		expect(entries["tree/empty/"]?.isDir).toBe(true);
		expect(reply.result.bytes).toBe(5 + 700_000 + 3 + 3);
	});

	test("several items of one folder make one zip named after the folder", async () => {
		const reply = await archive("/data", ["one.txt", "tree", "two.txt"]);
		expect(reply.result.name).toBe("data.zip");
		const entries = await entriesOf(reply);
		expect(entries["one.txt"]?.data.toString()).toBe("one");
		expect(entries["two.txt"]?.data.toString()).toBe("two");
		expect(entries["tree/sub/b.txt"]?.data.toString()).toBe("bee");
	});

	test("one file makes a zip with that file; the root folder is called files.zip", async () => {
		const single = await archive("/data", ["one.txt"]);
		expect(single.result.name).toBe("one.txt.zip");
		expect(Object.keys(await entriesOf(single))).toEqual(["one.txt"]);
		writeFileSync(real("/rootfile"), "r");
		const two = await archive("/", ["rootfile", "data"]);
		expect(two.result.name).toBe("files.zip");
	});

	test("a dry run answers with the same length and no body", async () => {
		const wet = await archive("/data", ["tree"]);
		const dry = await archive("/data", ["tree"], { dryRun: true });
		expect(dry.body).toBeUndefined();
		expect(dry.result.size).toBe((await bytesOf(wet)).length);
		expect(dry.result.entries).toBe(wet.result.entries);
	});
});

describe("a file this user cannot read", () => {
	// root reads everything: nothing to see there
	test.skipIf(process.getuid?.() === 0)(
		"is left out at the plan and counted, so the promised length is true (found on a real host)",
		async () => {
			writeFileSync(real("/data/tree/locked.txt"), "no one reads this");
			chmodSync(real("/data/tree/locked.txt"), 0o000);
			try {
				const reply = await archive("/data", ["tree"]);
				const zip = await bytesOf(reply);
				expect(reply.result.size).toBe(zip.length);
				expect(reply.result.skipped).toMatchObject({ unreadable: 1 });
				const names = readZip(zip).map((e) => e.name);
				expect(names).not.toContain("tree/locked.txt");
				expect(names).toContain("tree/a.txt");
			} finally {
				chmodSync(real("/data/tree/locked.txt"), 0o600);
			}
		},
	);
});

describe("links and special files", () => {
	beforeEach(() => {
		symlinkSync("a.txt", real("/data/tree/link-to-file"));
		symlinkSync("sub", real("/data/tree/link-to-dir"));
		symlinkSync(".", real("/data/tree/loop"));
		symlinkSync("../sub/deeper/..", real("/data/tree/sub/back"));
		symlinkSync("nowhere", real("/data/tree/dangling"));
		symlinkSync(real("/outside"), real("/data/tree/to-outside-dir"));
		symlinkSync(
			real("/outside/secret.txt"),
			real("/data/tree/to-outside-file"),
		);
		execFileSync("mkfifo", [real("/data/tree/pipe")]);
	});

	test("are left out and counted, and nothing outside the folder gets in", async () => {
		const reply = await archive("/data", ["tree"]);
		const zip = await bytesOf(reply);
		expect(reply.result.size).toBe(zip.length);
		expect(reply.result.skipped).toMatchObject({ links: 7, special: 1 });
		const names = readZip(zip).map((e) => e.name);
		expect(
			names.some((n) => /link|loop|back|dangling|outside|pipe/.test(n)),
		).toBe(false);
		expect(zip.includes(Buffer.from("secret"))).toBe(false);
		expect(names).toContain("tree/a.txt");
	});

	test("a chosen item that is a link has nothing to pack", async () => {
		await expect(archive("/data/tree", ["link-to-dir"])).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(archive("/data/tree", ["pipe"])).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a folder that is a link is not followed when it is the folder named", async () => {
		// the folder `dir` itself is the folder the person is looking at: it may be a link, its entries are not
		const reply = await archive("/data/tree/link-to-dir", ["b.txt"]);
		expect((await entriesOf(reply))["b.txt"]?.data.toString()).toBe("bee");
	});
});

describe("hostile names", () => {
	test("names with a backslash, a newline or a leading dash are made harmless in the archive", async () => {
		mkdirSync(real("/data/h"));
		writeFileSync(real("/data/h/..\\evil.txt"), "1");
		writeFileSync(real("/data/h/line\nbreak"), "2");
		writeFileSync(real("/data/h/-rf"), "3");
		writeFileSync(real('/data/h/it\'s "q" $(x) `y`'), "4");
		writeFileSync(real("/data/h/日本語.txt"), "5");
		const reply = await archive("/data", ["h"]);
		const zip = await bytesOf(reply);
		const names = readZip(zip).map((e) => e.name);
		expect(names).toContain("h/.._evil.txt");
		expect(names).toContain("h/line_break");
		expect(names).toContain("h/-rf");
		expect(names).toContain('h/it\'s "q" $(x) `y`');
		expect(names).toContain("h/日本語.txt");
		expect(names.every((n) => !n.includes("\\") && !n.includes("\n"))).toBe(
			true,
		);
		expect(
			names.every((n) => !n.startsWith("/") && !n.split("/").includes("..")),
		).toBe(true);
	});

	test("two names that become one are kept apart", async () => {
		mkdirSync(real("/data/c"));
		writeFileSync(real("/data/c/a_b"), "1");
		writeFileSync(real("/data/c/a\\b"), "2");
		const names = readZip(await bytesOf(await archive("/data", ["c"]))).map(
			(e) => e.name,
		);
		expect(names.filter((n) => n.startsWith("c/a_b")).sort()).toEqual([
			"c/a_b",
			"c/a_b~2",
		]);
	});

	test.each([
		[[".."]],
		[["."]],
		[["a/b"]],
		[[""]],
		[["x\u0000y"]],
		[["line\nbreak"]],
		[["x".repeat(256)]],
	])("the requested name %j is refused", async (names) => {
		await expect(archive("/data", names)).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("an empty list, a repeated name and more than 500 names are refused", async () => {
		await expect(archive("/data", [])).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(archive("/data", ["tree", "tree"])).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			archive(
				"/data",
				Array.from({ length: 501 }, (_, i) => `n${i}`),
			),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a bad folder path is refused", async () => {
		for (const dir of ["data", "/data/../etc", "/data//tree", "/data/"]) {
			await expect(archive(dir, ["tree"])).rejects.toMatchObject({
				code: "INVALID",
			});
		}
	});

	test.skipIf(process.platform !== "linux")(
		"a name that is not valid UTF-8 is packed under a readable name",
		async () => {
			writeFileSync(
				Buffer.concat([
					Buffer.from(base),
					Buffer.from("/data/tree/a"),
					Buffer.from([0xff]),
					Buffer.from("b"),
				]),
				"raw",
			);
			const names = readZip(
				await bytesOf(await archive("/data", ["tree"])),
			).map((e) => e.name);
			// the byte that is no text becomes U+FFFD, one character that takes three bytes in the archive
			expect(names).toContain("tree/a\u{FFFD}b");
		},
	);
});

describe("limits", () => {
	test("more entries than allowed are refused before a byte", async () => {
		await expect(
			archive("/data", ["tree"], { maxEntries: 8 }),
		).rejects.toMatchObject({ code: "TOO_LARGE" });
		await expect(
			archive("/data", ["tree"], { maxEntries: 9 }),
		).resolves.toBeDefined();
	});

	test("more bytes than allowed are refused before a byte", async () => {
		await expect(
			archive("/data", ["tree"], { maxBytes: 700_010 }),
		).rejects.toMatchObject({ code: "TOO_LARGE" });
		await expect(
			archive("/data", ["tree"], { maxBytes: 700_011 }),
		).resolves.toBeDefined();
	});

	test("folders nested too deeply are refused", async () => {
		let path = "/data/deep";
		for (let i = 0; i < 70; i++) path += "/d";
		mkdirSync(real(path), { recursive: true });
		await expect(archive("/data", ["deep"])).rejects.toMatchObject({
			code: "TOO_LARGE",
		});
	});

	test("a big folder is stopped while it is listed, not after it was read whole", async () => {
		mkdirSync(real("/data/many"));
		for (let i = 0; i < 300; i++) writeFileSync(real(`/data/many/f${i}`), "");
		await expect(
			archive("/data", ["many"], { maxEntries: 100 }),
		).rejects.toMatchObject({ code: "TOO_LARGE" });
	});
});

describe("a tree that changes while it is packed", () => {
	test("a file that shrank ends the stream with an error, never a short archive", async () => {
		const reply = await archive("/data", ["tree"]);
		truncateSync(real("/data/tree/big.bin"), 10);
		await expect(bytesOf(reply)).rejects.toMatchObject({ code: "INCOMPLETE" });
	});

	test("a file that grew is refused too", async () => {
		const reply = await archive("/data", ["tree"]);
		writeFileSync(real("/data/tree/a.txt"), "hello, and more");
		await expect(bytesOf(reply)).rejects.toMatchObject({ code: "INCOMPLETE" });
	});

	test("a file that was deleted ends the stream", async () => {
		const reply = await archive("/data", ["tree"]);
		rmSync(real("/data/tree/sub/b.txt"));
		await expect(bytesOf(reply)).rejects.toBeDefined();
	});

	test("a folder swapped for a link to somewhere else is not followed", async () => {
		const reply = await archive("/data", ["tree"]);
		rmSync(real("/data/tree/sub"), { recursive: true });
		symlinkSync(real("/outside"), real("/data/tree/sub"));
		const parts: Buffer[] = [];
		await expect(
			(async () => {
				for await (const chunk of reply.body as AsyncIterable<Uint8Array>) {
					parts.push(Buffer.from(chunk));
				}
			})(),
		).rejects.toBeDefined();
		expect(Buffer.concat(parts).includes(Buffer.from("secret"))).toBe(false);
	});

	test("the folder named replaced by another one is refused", async () => {
		const reply = await archive("/data/tree/sub", ["b.txt"]);
		// The old folder is moved aside, not deleted: a file system may hand a deleted folder's inode number to the next folder
		// made (ext4 does, at once), and the check is on the folder's identity, which a reused number would show as the same.
		renameSync(real("/data/tree/sub"), real("/data/tree/sub-old"));
		mkdirSync(real("/data/tree/sub"));
		writeFileSync(real("/data/tree/sub/b.txt"), "xyz");
		await expect(bytesOf(reply)).rejects.toMatchObject({ code: "INCOMPLETE" });
	});
});

describe("on the roots helper (the neo user, shares and stacks)", () => {
	let roots: Ops;
	beforeEach(() => {
		mkdirSync(real("/mnt/neo/share/docs"), { recursive: true });
		writeFileSync(real("/mnt/neo/share/docs/a.txt"), "doc");
		mkdirSync(real("/mnt/neo/share2"), { recursive: true });
		writeFileSync(real("/mnt/neo/share2/payroll.txt"), "payroll");
		mkdirSync(real("/etc"));
		writeFileSync(real("/etc/hostname"), "host");
		symlinkSync(real("/etc"), real("/mnt/neo/share/to-etc"));
		symlinkSync(real("/mnt/neo/share2"), real("/mnt/neo/share/to-share2"));
		symlinkSync(real("/mnt/neo/share"), real("/mnt/neo/alias"));
		roots = createOps({
			root: base,
			user: "neo",
			allow: ["/mnt/neo", "/srv/stacks"],
			split: ["/mnt/neo", "/srv/stacks"],
		});
	});

	test("packs a share and leaves out the links that lead elsewhere", async () => {
		const reply = await archive("/mnt/neo", ["share"], {}, roots);
		const zip = await bytesOf(reply);
		expect(reply.result.skipped).toMatchObject({ links: 2 });
		expect(zip.includes(Buffer.from("payroll"))).toBe(false);
		expect(zip.includes(Buffer.from("host"))).toBe(false);
		expect(readZip(zip).map((e) => e.name)).toContain("share/docs/a.txt");
	});

	test("a folder outside the served folders is not served", async () => {
		await expect(
			archive("/etc", ["hostname"], {}, roots),
		).rejects.toMatchObject({
			message: "That place is not served here",
		});
		await expect(archive("/mnt", ["neo"], {}, roots)).rejects.toMatchObject({
			message: "That place is not served here",
		});
	});

	test("the folder named may not be a link that leads out of its share", async () => {
		await expect(
			archive("/mnt/neo/share/to-etc", ["hostname"], {}, roots),
		).rejects.toMatchObject({
			message: "That link leads outside the served folders",
		});
		await expect(
			archive("/mnt/neo/share/to-share2", ["payroll.txt"], {}, roots),
		).rejects.toMatchObject({
			message: "That link leads outside the served folders",
		});
	});

	test("an item named in the shares folder that is a link to a share is left out", async () => {
		await expect(
			archive("/mnt/neo", ["alias"], {}, roots),
		).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});
