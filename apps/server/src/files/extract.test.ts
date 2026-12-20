import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createOps, type Ops } from "./ops.js";
import { type BuildZipEntry, buildZip } from "./zip-test-support.js";

// The extract op of the file helper. As with copy, the caller keeps the request's input open while it waits (its end is a
// hang-up), so the tests do the same. A zip made by `buildZip` can be as hostile as the test needs.

let base = "";
let ops: Ops;
const umask = process.umask();
const real = (path: string) => join(base, path);
const isRoot = process.getuid?.() === 0;

const file = (name: string, text = "x"): BuildZipEntry => ({
	name,
	data: Buffer.from(text),
});

function putZip(entries: BuildZipEntry[], path = "/data/site.zip"): string {
	writeFileSync(real(path), buildZip(entries));
	return path;
}

type Extra = Partial<{
	target: "folder" | "here";
	onConflict: "ask" | "replace" | "skip";
	removeZip: boolean;
	maxEntries: number;
	maxBytes: number;
	maxDepth: number;
}>;

async function extract(path: string, extra: Extra = {}, using: Ops = ops) {
	let end: () => void = () => {};
	const open = new Promise<void>((resolve) => {
		end = resolve;
	});
	async function* input(): AsyncGenerator<Uint8Array> {
		await open;
		yield* [];
	}
	try {
		return await using.run(
			{
				op: "extract",
				path,
				target: extra.target ?? "here",
				onConflict: extra.onConflict ?? "ask",
				removeZip: extra.removeZip ?? false,
				maxEntries: extra.maxEntries ?? 20_000,
				maxBytes: extra.maxBytes ?? 1024 ** 3,
				maxDepth: extra.maxDepth ?? 32,
			},
			input(),
		);
	} finally {
		end();
	}
}

const names = (path: string) => readdirSync(real(path)).sort();
const text = (path: string) => readFileSync(real(path), "utf8");
const modeOf = (path: string) => lstatSync(real(path)).mode & 0o7777;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-files-extract-"));
	mkdirSync(real("/data"));
	mkdirSync(real("/outside"));
	ops = createOps({ root: base, user: "user" });
});
afterEach(() => {
	process.umask(umask);
	try {
		chmodSync(real("/data/ro"), 0o755);
	} catch {
		// not there
	}
	rmSync(base, { recursive: true, force: true });
});

describe("extract: what is written", () => {
	test("here mode writes the entries next to the zip and counts them", async () => {
		const path = putZip([
			file("a.txt", "one"),
			{ name: "sub/" },
			file("sub/b.txt", "two"),
			file("implied/deep/c.txt", "three"),
		]);
		const reply = await extract(path);
		expect(reply.result).toMatchObject({
			status: "done",
			dir: "/data",
			files: 3,
			dirs: 3,
			replaced: 0,
			kept: 0,
			skipped: [],
			skippedTotal: 0,
		});
		expect(text("/data/a.txt")).toBe("one");
		expect(text("/data/sub/b.txt")).toBe("two");
		expect(text("/data/implied/deep/c.txt")).toBe("three");
	});

	test("folder mode makes <zip name>/ and returns it as dir", async () => {
		const path = putZip([file("a.txt", "one"), file("sub/b.txt", "two")]);
		const reply = await extract(path, { target: "folder" });
		expect(reply.result).toMatchObject({
			status: "done",
			dir: "/data/site",
			files: 2,
		});
		expect(text("/data/site/a.txt")).toBe("one");
		expect(text("/data/site/sub/b.txt")).toBe("two");
		expect(names("/data")).toEqual(["site", "site.zip"]);
	});

	test("the name of the zip is matched without regard to case", async () => {
		const path = putZip([file("a.txt")], "/data/Photos.ZIP");
		const reply = await extract(path, { target: "folder" });
		expect(reply.result).toMatchObject({ dir: "/data/Photos" });
	});

	test("folder mode into an existing folder behaves like here mode inside it", async () => {
		mkdirSync(real("/data/site"));
		writeFileSync(real("/data/site/a.txt"), "old");
		writeFileSync(real("/data/site/keep.txt"), "kept");
		const path = putZip([file("a.txt", "new"), file("b.txt", "bee")]);
		const asked = await extract(path, { target: "folder" });
		expect(asked.result).toEqual({
			status: "conflicts",
			conflicts: ["a.txt"],
			total: 1,
		});
		expect(text("/data/site/a.txt")).toBe("old");
		const done = await extract(path, {
			target: "folder",
			onConflict: "replace",
		});
		expect(done.result).toMatchObject({
			status: "done",
			replaced: 1,
			files: 2,
		});
		expect(text("/data/site/a.txt")).toBe("new");
		expect(text("/data/site/keep.txt")).toBe("kept");
		expect(names("/data/site")).toEqual(["a.txt", "b.txt", "keep.txt"]);
	});

	test("a folder mode extract onto a plain file of that name is refused", async () => {
		writeFileSync(real("/data/site"), "i am a file");
		const path = putZip([file("a.txt")]);
		await expect(extract(path, { target: "folder" })).rejects.toMatchObject({
			name: "FsError",
		});
		expect(text("/data/site")).toBe("i am a file");
	});

	test("links, devices, macOS metadata and bad names are skipped and listed", async () => {
		const path = putZip([
			{ name: "l", data: Buffer.from("/etc"), mode: 0o120777 },
			{ name: "c", mode: 0o020666 },
			file("__MACOSX/._f"),
			{ name: "x", rawName: Buffer.from([0x63, 0xe9]), flags: 0 },
			file("f", "fine"),
		]);
		const reply = await extract(path);
		const result = reply.result as {
			skipped: { name: string; reason: string }[];
			skippedTotal: number;
			files: number;
		};
		expect(result.files).toBe(1);
		expect(result.skippedTotal).toBe(4);
		expect(result.skipped.map((s) => s.reason)).toEqual([
			"link",
			"special",
			"macos-metadata",
			"name",
		]);
		expect(names("/data")).toEqual(["f", "site.zip"]);
	});
});

describe("extract: refusals write nothing", () => {
	const untouched = () => expect(names("/data")).toEqual(["site.zip"]);

	test.each([["../x"], ["/abs"], ["a/../../x"]])(
		"the name %j refuses the whole extract",
		async (name) => {
			const path = putZip([file("fine.txt"), file(name)]);
			await expect(extract(path)).rejects.toMatchObject({ code: "INVALID" });
			untouched();
			expect(existsSync(real("/x"))).toBe(false);
		},
	);

	test("an existing link in the target that leads out refuses the whole extract", async () => {
		symlinkSync(real("/outside"), real("/data/a"));
		const path = putZip([file("fine.txt"), file("a/x", "evil")]);
		await expect(extract(path)).rejects.toMatchObject({ code: "INVALID" });
		expect(names("/outside")).toEqual([]);
		expect(names("/data")).toEqual(["a", "site.zip"]);
	});

	test("the entry cap refuses", async () => {
		const path = putZip([file("a"), file("b"), file("c"), file("d")]);
		await expect(extract(path, { maxEntries: 3 })).rejects.toMatchObject({
			code: "TOO_LARGE",
		});
		untouched();
	});

	test("a compression bomb refuses", async () => {
		const path = putZip([
			{ name: "z", data: Buffer.alloc(3 * 1024 * 1024), method: 8 },
		]);
		await expect(extract(path)).rejects.toMatchObject({ code: "TOO_LARGE" });
		untouched();
	});

	test("a file where a folder is refuses", async () => {
		mkdirSync(real("/data/d"));
		const path = putZip([file("ok"), file("d", "file over folder")]);
		await expect(
			extract(path, { onConflict: "replace" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(names("/data")).toEqual(["d", "site.zip"]);
	});

	test("a folder where a file is refuses", async () => {
		writeFileSync(real("/data/f"), "a file");
		const path = putZip([file("ok"), file("f/inner", "x")]);
		await expect(
			extract(path, { onConflict: "replace" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(text("/data/f")).toBe("a file");
		expect(names("/data")).toEqual(["f", "site.zip"]);
	});

	test("a path outside the served folders refuses", async () => {
		const served = createOps({
			root: base,
			user: "user",
			allow: ["/srv/stacks"],
			split: ["/srv/stacks"],
		});
		putZip([file("a")]);
		await expect(extract("/data/site.zip", {}, served)).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a zip that is a link leading out of the served folder refuses", async () => {
		const served = createOps({
			root: base,
			user: "user",
			allow: ["/srv/stacks"],
			split: ["/srv/stacks"],
		});
		mkdirSync(real("/srv/stacks/web"), { recursive: true });
		writeFileSync(real("/outside/evil.zip"), buildZip([file("a")]));
		symlinkSync(real("/outside/evil.zip"), real("/srv/stacks/web/evil.zip"));
		await expect(
			extract("/srv/stacks/web/evil.zip", {}, served),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(names("/srv/stacks/web")).toEqual(["evil.zip"]);
	});

	test("something that is not a .zip refuses", async () => {
		writeFileSync(real("/data/notes.txt"), "text");
		await expect(extract("/data/notes.txt")).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a file that is not a zip archive refuses", async () => {
		writeFileSync(real("/data/fake.zip"), "this is not an archive at all");
		await expect(extract("/data/fake.zip")).rejects.toMatchObject({
			code: "INVALID",
		});
	});
});

describe("extract: conflicts", () => {
	beforeEach(() => {
		writeFileSync(real("/data/a.txt"), "old a");
		writeFileSync(real("/data/b.txt"), "old b");
	});

	test("ask answers with the names that exist and writes nothing", async () => {
		const path = putZip([
			file("a.txt", "new a"),
			file("b.txt", "new b"),
			file("c.txt", "new c"),
		]);
		const reply = await extract(path, { onConflict: "ask" });
		expect(reply.result).toEqual({
			status: "conflicts",
			conflicts: ["a.txt", "b.txt"],
			total: 2,
		});
		expect(text("/data/a.txt")).toBe("old a");
		expect(existsSync(real("/data/c.txt"))).toBe(false);
	});

	test("replace overwrites the files that exist", async () => {
		const path = putZip([file("a.txt", "new a"), file("c.txt", "new c")]);
		const reply = await extract(path, { onConflict: "replace" });
		expect(reply.result).toMatchObject({
			status: "done",
			files: 2,
			replaced: 1,
			kept: 0,
		});
		expect(text("/data/a.txt")).toBe("new a");
		expect(text("/data/b.txt")).toBe("old b");
		expect(names("/data")).toEqual(["a.txt", "b.txt", "c.txt", "site.zip"]);
	});

	test("skip keeps the files that exist and counts them", async () => {
		const path = putZip([file("a.txt", "new a"), file("c.txt", "new c")]);
		const reply = await extract(path, { onConflict: "skip" });
		expect(reply.result).toMatchObject({
			status: "done",
			files: 1,
			replaced: 0,
			kept: 1,
		});
		expect(text("/data/a.txt")).toBe("old a");
		expect(text("/data/c.txt")).toBe("new c");
	});

	test("an existing link is replaced by the file, not followed", async () => {
		writeFileSync(real("/outside/target.txt"), "outside");
		symlinkSync(real("/outside/target.txt"), real("/data/l.txt"));
		const path = putZip([file("l.txt", "inside")]);
		await extract(path, { onConflict: "replace" });
		expect(text("/outside/target.txt")).toBe("outside");
		expect(lstatSync(real("/data/l.txt")).isSymbolicLink()).toBe(false);
		expect(text("/data/l.txt")).toBe("inside");
	});
});

describe("extract: failures leave nothing behind", () => {
	const bad: BuildZipEntry = {
		name: "bad.txt",
		data: Buffer.from("0123456789".repeat(10)),
		method: 8,
		declaredSize: 5,
	};

	test("folder mode removes everything it made, the temporary folder included", async () => {
		const path = putZip([file("ok.txt"), file("sub/deep.txt"), bad]);
		await expect(extract(path, { target: "folder" })).rejects.toMatchObject({
			code: "TOO_LARGE",
		});
		expect(names("/data")).toEqual(["site.zip"]);
	});

	test("here mode with nothing written yet takes away the folders it made", async () => {
		const path = putZip([{ ...bad, name: "sub/deep/bad.txt" }]);
		await expect(extract(path)).rejects.toMatchObject({ code: "TOO_LARGE" });
		expect(names("/data")).toEqual(["site.zip"]);
	});

	test.skipIf(isRoot)(
		"here mode that fails after some files ends INCOMPLETE and names what was written",
		async () => {
			mkdirSync(real("/data/ro"));
			chmodSync(real("/data/ro"), 0o500);
			const path = putZip([
				file("a.txt"),
				file("b.txt"),
				file("ro/c.txt"),
				file("d.txt"),
			]);
			const error = await extract(path).then(
				() => null,
				(e: unknown) => e as { code: string; message: string },
			);
			expect(error?.code).toBe("INCOMPLETE");
			expect(error?.message).toContain("2");
			expect(error?.message).toContain("a.txt");
			expect(error?.message).toContain("b.txt");
			expect(text("/data/a.txt")).toBe("x");
			expect(existsSync(real("/data/d.txt"))).toBe(false);
		},
	);

	test("a hang-up stops the extract and leaves no temporary folder", async () => {
		const path = putZip([file("a.txt"), file("b.txt")]);
		async function* hungUp(): AsyncGenerator<Uint8Array> {
			yield* [];
		}
		await expect(
			ops.run(
				{
					op: "extract",
					path,
					target: "folder",
					onConflict: "ask",
					removeZip: false,
					maxEntries: 20_000,
					maxBytes: 1024 ** 3,
					maxDepth: 32,
				},
				hungUp(),
			),
		).rejects.toMatchObject({ code: "INCOMPLETE" });
		expect(names("/data")).toEqual(["site.zip"]);
	});
});

describe("extract: removing the zip", () => {
	test("removeZip deletes the zip after a done result", async () => {
		const path = putZip([file("a.txt")]);
		await extract(path, { removeZip: true });
		expect(existsSync(real("/data/site.zip"))).toBe(false);
		expect(existsSync(real("/data/a.txt"))).toBe(true);
	});

	test("it keeps the zip after a conflicts answer and after a failure", async () => {
		writeFileSync(real("/data/a.txt"), "old");
		const path = putZip([file("a.txt")]);
		await extract(path, { removeZip: true, onConflict: "ask" });
		expect(existsSync(real("/data/site.zip"))).toBe(true);
		writeFileSync(real("/data/site.zip"), buildZip([{ name: "../evil" }]));
		await expect(extract(path, { removeZip: true })).rejects.toBeTruthy();
		expect(existsSync(real("/data/site.zip"))).toBe(true);
	});

	test("it keeps the zip when removeZip is off", async () => {
		const path = putZip([file("a.txt")]);
		await extract(path);
		expect(existsSync(real("/data/site.zip"))).toBe(true);
	});
});

describe("extract: permission bits", () => {
	const entries: BuildZipEntry[] = [
		file("plain.txt"),
		{ ...file("run.sh", "#!/bin/sh\n"), mode: 0o100755 },
		{ ...file("setid", "x"), mode: 0o106755 },
		{ name: "dir/" },
		file("dir/inner.txt"),
	];

	test("under a group-writable root: files 0664, executable files 0775, no setuid, folders 2775", async () => {
		mkdirSync(real("/stacks/web"), { recursive: true });
		const stacks = createOps({
			root: base,
			user: "neo",
			allow: ["/stacks"],
			split: ["/stacks"],
			groupWrite: ["/stacks"],
		});
		const path = putZip(entries, "/stacks/web/bundle.zip");
		await extract(path, { target: "here" }, stacks);
		expect(modeOf("/stacks/web/plain.txt")).toBe(0o664);
		expect(modeOf("/stacks/web/run.sh")).toBe(0o775);
		expect(modeOf("/stacks/web/setid")).toBe(0o775);
		expect(modeOf("/stacks/web/dir")).toBe(0o2775);
		expect(modeOf("/stacks/web/dir/inner.txt")).toBe(0o664);
	});

	test("elsewhere: 0666 and 0777 less the umask, never setuid", async () => {
		process.umask(0o022);
		const path = putZip(entries);
		await extract(path);
		expect(modeOf("/data/plain.txt")).toBe(0o644);
		expect(modeOf("/data/run.sh")).toBe(0o755);
		expect(modeOf("/data/setid")).toBe(0o755);
		expect(modeOf("/data/dir") & 0o7000).toBe(0);
		expect(statSync(real("/data/dir")).isDirectory()).toBe(true);
	});
});
