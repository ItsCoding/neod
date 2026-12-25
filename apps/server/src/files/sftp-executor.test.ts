import {
	chmodSync,
	chownSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import {
	createFakeSftpServer,
	type FakeSftpOptions,
	type FakeSftpServer,
	type HostileMode,
	type RemoteExit,
	type RemoteProcess,
	SftpConnectionError,
	SftpStatusError,
} from "@neo/host";
import {
	FileEntry,
	FileFsStats,
	FileInfo,
	FileListResult,
	FileReadResult,
	FileSaveResult,
	FilesHome,
	NeoError,
} from "@neo/shared";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import {
	FilesFailure,
	FilesService,
	type FilesServiceOptions,
} from "./service.js";
import {
	createSftpExecutor,
	type SftpExecutor,
	type SftpExecutorOptions,
} from "./sftp-executor.js";

// The real SFTP client over the fake server, which serves a temporary folder; every result goes through `FilesService`, which
// checks its shape, and through the schemas the router answers with.

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

const NOTHING = {
	zip: false,
	extract: false,
	copy: false,
	search: false,
	folderSize: false,
};

function remoteOf(fake: FakeSftpServer): RemoteProcess {
	const exited = new Promise<RemoteExit>((resolve) => {
		fake.io.stdout.once("close", () => resolve({ code: 0, stderr: "" }));
	});
	return { ...fake.io, exited, kill: () => fake.close() };
}

function setup(
	over: {
		fake?: Omit<FakeSftpOptions, "root">;
		executor?: Partial<SftpExecutorOptions>;
		service?: Partial<FilesServiceOptions>;
	} = {},
) {
	const root = mkdtempSync(join(tmpdir(), "neo-sftp-exec-"));
	const servers: FakeSftpServer[] = [];
	/** Read at every new connection: a test changes it to change the server. */
	const state = { fake: over.fake ?? {} };
	const open = vi.fn(async () => {
		const fake = createFakeSftpServer({ root, ...state.fake });
		servers.push(fake);
		return remoteOf(fake);
	});
	const executor: SftpExecutor = createSftpExecutor({
		open,
		name: "web-02",
		user: "user",
		...over.executor,
	});
	const service = new FilesService({
		executor,
		user: "user",
		machine: "web-02",
		capabilities: NOTHING,
		maxUploadBytes: 64 * 1024 * 1024,
		maxQuick: 4,
		maxTransfers: 2,
		...over.service,
	});
	cleanup.push(async () => {
		await executor.close();
		for (const fake of servers) fake.close();
		rmSync(root, { recursive: true, force: true });
	});
	const at = (name: string) => join(root, name);
	const file = (name: string, content: string | Buffer = "x") => {
		mkdirSync(join(at(name), ".."), { recursive: true });
		writeFileSync(at(name), content);
	};
	/** Every name under the folder. */
	const all = () => (readdirSync(root, { recursive: true }) as string[]).sort();
	const upload = (
		name: string,
		content: Buffer | string,
		options: {
			dir?: string;
			overwrite?: boolean;
			size?: number;
			stream?: Readable;
			signal?: AbortSignal;
		} = {},
	) => {
		const data = Buffer.from(content);
		return service.upload({
			dir: options.dir ?? "/",
			name,
			size: options.size ?? data.length,
			overwrite: options.overwrite ?? false,
			stream: options.stream ?? Readable.from([data]),
			signal: options.signal,
		});
	};
	const download = async (path: string) => {
		const got = await service.download(path);
		try {
			return await bytesOf(got.body);
		} finally {
			got.done();
		}
	};
	return {
		root,
		at,
		file,
		all,
		servers,
		state,
		open,
		executor,
		service,
		upload,
		download,
		/** The requests of the newest connection, as their type numbers and extension names. */
		requests: () => servers.at(-1)?.requests ?? [],
	};
}

async function bytesOf(stream: Readable): Promise<Buffer> {
	const parts: Buffer[] = [];
	for await (const chunk of stream) parts.push(chunk as Buffer);
	return Buffer.concat(parts);
}

const codeOf = async (call: Promise<unknown>): Promise<string> => {
	const error = await call.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(FilesFailure);
	return (error as FilesFailure).filesCode;
};

const messageOf = async (call: Promise<unknown>): Promise<string> => {
	const error = await call.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(NeoError);
	return (error as Error).message;
};

/** Bytes that do not repeat at the client's chunk size. */
const pattern = (size: number): Buffer =>
	Buffer.from(
		Uint32Array.from({ length: size / 4 }, (_, i) => i * 2654435761).buffer,
	);

const leftovers = (names: string[]) =>
	names.filter((name) => name.includes(".neo-"));

describe("looking at a server's files", () => {
	test("home names the account and says what a server cannot do", async () => {
		const t = setup({ fake: { home: "/home/user" } });
		t.file("home/user/a");
		const home = FilesHome.parse(await t.service.home());
		expect(home).toMatchObject({
			home: "/home/user",
			user: "user",
			machine: "web-02",
			capabilities: NOTHING,
		});
		expect(home.places.map((p) => [p.label, p.available])).toEqual([
			["Home", true],
			["web-02 (/)", true],
		]);
	});

	test("a listing with files, folders, links and what they lead to", async () => {
		const t = setup();
		t.file("dir/a.txt", "hello");
		mkdirSync(t.at("dir/sub"));
		symlinkSync("sub", t.at("dir/to-folder"));
		symlinkSync("a.txt", t.at("dir/to-file"));
		symlinkSync("nowhere", t.at("dir/broken"));
		const listing = FileListResult.parse(await t.service.list("/dir"));
		expect(listing.truncated).toBe(false);
		const byName = Object.fromEntries(listing.entries.map((e) => [e.name, e]));
		expect(byName["a.txt"]).toMatchObject({
			type: "file",
			size: 5,
			link: null,
			mtime: Math.floor(statSync(t.at("dir/a.txt")).mtimeMs / 1000) * 1000,
		});
		expect(byName.sub).toMatchObject({ type: "dir", link: null });
		expect(byName["to-folder"]).toMatchObject({
			type: "symlink",
			link: { target: "sub", kind: "dir" },
		});
		expect(byName["to-file"]?.link).toEqual({ target: "a.txt", kind: "file" });
		expect(byName.broken?.link).toEqual({
			target: "nowhere",
			kind: "broken",
		});
	});

	test("names that cannot be shown are left out and counted", async () => {
		const t = setup();
		t.file("dir/good");
		t.file("dir/new\nline");
		const listing = await t.service.list("/dir");
		expect(listing.entries.map((e) => e.name)).toEqual(["good"]);
		// not "there are more than are shown": the listing was not too long
		expect(listing.truncated).toBe(false);
		expect(FileListResult.parse(listing).skipped).toBe(1);
	});

	test("a listing that is too long says so, and counts no name as left out", async () => {
		const t = setup({ fake: { hostile: { mode: "endless-readdir" } } });
		t.file("dir/a");
		const listing = FileListResult.parse(await t.service.list("/dir"));
		expect(listing.truncated).toBe(true);
		expect(listing.skipped).toBeUndefined();
	});

	test("a listing of a file, and of nothing", async () => {
		const t = setup();
		t.file("a");
		expect(await codeOf(t.service.list("/a"))).toBe("NOT_DIR");
		expect(await codeOf(t.service.list("/none"))).toBe("NOT_FOUND");
	});

	test("stat and info say what the entry is, a link as itself", async () => {
		const t = setup();
		t.file("a.txt", "abc");
		chmodSync(t.at("a.txt"), 0o640);
		symlinkSync("a.txt", t.at("l"));
		expect(FileEntry.parse(await t.service.stat("/a.txt"))).toMatchObject({
			name: "a.txt",
			type: "file",
			size: 3,
			mode: 0o640,
		});
		expect(await t.service.stat("/l")).toMatchObject({
			type: "symlink",
			link: { target: "a.txt", kind: "file" },
		});
		const info = FileInfo.parse(await t.service.info("/a.txt"));
		expect(info).toMatchObject({
			uid: statSync(t.at("a.txt")).uid,
			owner: null,
			group: null,
		});
		expect((await t.service.stat("/")).name).toBe("/");
	});

	test("reading: text, binary, not UTF-8, too large, a folder, a link", async () => {
		const t = setup();
		t.file("a.txt", "héllo\n");
		t.file("bin", Buffer.from([1, 0, 2]));
		t.file("latin", Buffer.from([0x68, 0xff]));
		t.file("big", Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
		t.file("empty", "");
		symlinkSync("a.txt", t.at("l"));
		const read = FileReadResult.parse(await t.service.read("/a.txt"));
		expect(read).toMatchObject({ kind: "text", content: "héllo\n", size: 7 });
		expect(await t.service.read("/l")).toMatchObject({ kind: "text" });
		expect(await t.service.read("/empty")).toMatchObject({
			kind: "text",
			content: "",
		});
		expect((await t.service.read("/bin")).kind).toBe("binary");
		expect((await t.service.read("/latin")).kind).toBe("encoding");
		expect((await t.service.read("/big")).kind).toBe("toolarge");
		expect(await codeOf(t.service.read("/"))).toBe("IS_DIR");
		expect(await codeOf(t.service.read("/l", { noFollow: true }))).toBe(
			"INVALID",
		);
		// a large file is not fetched to be told that it is one
		expect(t.requests().filter((r) => r.type === 5).length).toBeLessThan(10);
	});

	test("downloading: whole, a range, the last bytes, a range outside the file", async () => {
		const t = setup();
		const data = pattern(10 * 1024 * 1024);
		t.file("big", data);
		t.file("empty", "");
		expect((await t.download("/big")).equals(data)).toBe(true);
		expect((await t.download("/empty")).length).toBe(0);
		const part = await t.service.preview("/big", { start: 100, end: 199 });
		expect(part).toMatchObject({
			size: 100,
			total: data.length,
			start: 100,
			unsatisfiable: false,
			name: "big",
		});
		expect((await bytesOf(part.body)).equals(data.subarray(100, 200))).toBe(
			true,
		);
		const last = await t.service.preview("/big", { last: 10 });
		expect((await bytesOf(last.body)).equals(data.subarray(-10))).toBe(true);
		const outside = await t.service.preview("/big", {
			start: data.length,
			end: null,
		});
		expect(outside).toMatchObject({ unsatisfiable: true, size: 0 });
		await bytesOf(outside.body);
		expect(await codeOf(t.service.download("/"))).toBe("IS_DIR");
	});

	test("free space, from the server's file system", async () => {
		const t = setup();
		const space = FileFsStats.parse(await t.service.statfs("/"));
		expect(space.totalBytes).toBeGreaterThan(0);
		const none = setup({ fake: { extensions: { statvfs: false } } });
		expect(await codeOf(none.service.statfs("/"))).toBe("UNSUPPORTED");
	});

	test("what a server's files do not have says so, and opens no connection", async () => {
		const t = setup();
		const s = t.service;
		for (const call of [
			() => s.copy("/a", "/b"),
			() =>
				s.extract({
					path: "/a.zip",
					target: "here",
					onConflict: "ask",
					removeZip: false,
				}),
			() => s.tree("/", 1, 10),
			() =>
				s.grep({
					path: "/",
					pattern: "a",
					literal: true,
					glob: null,
					skip: [],
					maxMatches: 1,
				}),
			() => s.count("/"),
			() => s.archive({ dir: "/", names: ["a"] }),
			() => s.archivePlan({ dir: "/", names: ["a"] }),
		]) {
			const error = await call().then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(error).toMatchObject({
				filesCode: "UNSUPPORTED",
				message: "Not available for files on servers yet.",
			});
		}
		expect(t.open).not.toHaveBeenCalled();
	});

	test("a path that is not one is refused", async () => {
		const t = setup();
		for (const path of ["a", "/a/../b", "/a\0b", "//a", `/${"x".repeat(5000)}`])
			expect(await codeOf(t.service.stat(path))).toBe("INVALID");
		expect(await codeOf(t.upload("../out", "x"))).toBe("INVALID");
		expect(await codeOf(t.upload("a/b", "x"))).toBe("INVALID");
	});
});

describe("saving", () => {
	const token = async (t: ReturnType<typeof setup>, path: string) => {
		const read = await t.service.read(path);
		if (read.kind !== "text") throw new Error("text expected");
		return read.token;
	};

	test("a save replaces the file whole, keeps its mode and leaves no file of its own", async () => {
		const t = setup();
		t.file("a", "one");
		chmodSync(t.at("a"), 0o640);
		const saved = FileSaveResult.parse(
			await t.service.save({
				path: "/a",
				content: "two",
				token: await token(t, "/a"),
			}),
		);
		expect(saved).toMatchObject({ status: "saved", size: 3, atomic: true });
		expect(readFileSync(t.at("a"), "utf8")).toBe("two");
		expect(statSync(t.at("a")).mode & 0o777).toBe(0o640);
		expect(leftovers(t.all())).toEqual([]);
		// the token of the save is the one the next save starts from
		if (saved.status !== "saved") throw new Error("saved expected");
		expect(
			await t.service.save({ path: "/a", content: "3", token: saved.token }),
		).toMatchObject({ status: "saved" });
	});

	test("another change in the same second, of the same size, is still a conflict", async () => {
		const t = setup();
		t.file("a", "one");
		const before = await token(t, "/a");
		const { atime, mtime } = statSync(t.at("a"));
		writeFileSync(t.at("a"), "uno");
		utimesSync(t.at("a"), atime, mtime);
		const answer = await t.service.save({
			path: "/a",
			content: "two",
			token: before,
		});
		expect(answer).toMatchObject({ status: "conflict", reason: "modified" });
		expect(readFileSync(t.at("a"), "utf8")).toBe("uno");
		expect(
			await t.service.save({
				path: "/a",
				content: "two",
				token: before,
				force: true,
			}),
		).toMatchObject({ status: "saved" });
	});

	test("a file that was deleted is a conflict, and is made again when forced", async () => {
		const t = setup();
		expect(
			await t.service.save({ path: "/a", content: "x", token: "1:1:" }),
		).toEqual({ status: "conflict", reason: "deleted", token: null });
		expect(existsSync(t.at("a"))).toBe(false);
		expect(
			await t.service.save({
				path: "/a",
				content: "x",
				token: "1:1:",
				force: true,
			}),
		).toMatchObject({ status: "saved" });
		expect(readFileSync(t.at("a"), "utf8")).toBe("x");
	});

	test("through a link the target changes and the link stays", async () => {
		const t = setup();
		t.file("real/a", "one");
		symlinkSync("real/a", t.at("l"));
		symlinkSync("nowhere", t.at("broken"));
		await t.service.save({
			path: "/l",
			content: "two",
			token: await token(t, "/l"),
		});
		expect(lstatSync(t.at("l")).isSymbolicLink()).toBe(true);
		expect(readFileSync(t.at("real/a"), "utf8")).toBe("two");
		expect(
			await codeOf(
				t.service.save({
					path: "/broken",
					content: "x",
					token: "",
					force: true,
				}),
			),
		).toBe("NOT_FOUND");
		expect(lstatSync(t.at("broken")).isSymbolicLink()).toBe(true);
	});

	test("without rename-over on the server the file is written in place", async () => {
		const t = setup({ fake: { extensions: { posixRename: false } } });
		t.file("a", "one");
		const inode = statSync(t.at("a")).ino;
		expect(
			await t.service.save({
				path: "/a",
				content: "two",
				token: await token(t, "/a"),
			}),
		).toMatchObject({ status: "saved", atomic: false });
		expect(statSync(t.at("a")).ino).toBe(inode);
		expect(leftovers(t.all())).toEqual([]);
	});

	// root may write into a folder whatever its mode says
	test.skipIf(process.getuid?.() === 0)(
		"in a folder that may not be written the file itself is written",
		async () => {
			const t = setup();
			t.file("locked/a", "one");
			const was = await token(t, "/locked/a");
			chmodSync(t.at("locked"), 0o555);
			cleanup.push(() => chmodSync(t.at("locked"), 0o755));
			expect(
				await t.service.save({ path: "/locked/a", content: "two", token: was }),
			).toMatchObject({ status: "saved", atomic: false });
			expect(readFileSync(t.at("locked/a"), "utf8")).toBe("two");
		},
	);
});

describe("creating and renaming", () => {
	test("never replaces", async () => {
		const t = setup();
		await t.service.create("/dir", "dir");
		await t.service.create("/dir/a", "file");
		expect(statSync(t.at("dir/a")).size).toBe(0);
		t.file("b", "keep");
		expect(await codeOf(t.service.create("/b", "file"))).toBe("EXISTS");
		expect(await codeOf(t.service.create("/dir", "dir"))).toBe("EXISTS");
		expect(await codeOf(t.service.rename("/dir/a", "/b"))).toBe("EXISTS");
		expect(readFileSync(t.at("b"), "utf8")).toBe("keep");
		await t.service.rename("/b", "/dir/c");
		expect(readFileSync(t.at("dir/c"), "utf8")).toBe("keep");
		expect(await codeOf(t.service.rename("/dir", "/dir/in"))).toBe("INVALID");
		expect(await codeOf(t.service.rename("/none", "/x"))).toBe("NOT_FOUND");
	});

	test("a link is renamed, not what it points at", async () => {
		const t = setup();
		t.file("a", "x");
		symlinkSync("a", t.at("l"));
		await t.service.rename("/l", "/m");
		expect(readlinkSync(t.at("m"))).toBe("a");
		expect(readFileSync(t.at("a"), "utf8")).toBe("x");
	});
});

describe("deleting", () => {
	test("a file, a link without what it points at, a folder with something in it only when asked", async () => {
		const t = setup();
		t.file("a");
		t.file("kept/k", "keep");
		symlinkSync("kept", t.at("l"));
		t.file("dir/x");
		await t.service.remove("/a", false);
		await t.service.remove("/l", true);
		expect(await codeOf(t.service.remove("/dir", false))).toBe("NOT_EMPTY");
		await t.service.remove("/dir", true);
		mkdirSync(t.at("empty"));
		await t.service.remove("/empty", false);
		expect(t.all()).toEqual(["kept", "kept/k"]);
		expect(await codeOf(t.service.remove("/", true))).toBe("INVALID");
	});

	test("links inside the folder go, what they lead to stays", async () => {
		const t = setup();
		t.file("outside/precious", "keep");
		t.file("tree/sub/a");
		symlinkSync("../outside", t.at("tree/to-folder"));
		symlinkSync("../../outside", t.at("tree/sub/to-folder"));
		symlinkSync("../outside/precious", t.at("tree/to-file"));
		await t.service.remove("/tree", true);
		expect(t.all()).toEqual(["outside", "outside/precious"]);
	});

	test("a folder reached through a link is deleted where it is, and the link stays", async () => {
		const t = setup();
		t.file("real/tree/a");
		symlinkSync("real", t.at("via"));
		await t.service.remove("/via/tree", true);
		expect(t.all()).toEqual(["real", "via"]);
	});

	test("more entries than the limit: nothing is deleted", async () => {
		const t = setup({ executor: { removeMaxEntries: 5 } });
		for (const name of ["a", "b", "c", "sub/d", "sub/e"])
			t.file(`tree/${name}`);
		const before = t.all();
		expect(await codeOf(t.service.remove("/tree", true))).toBe("TOO_LARGE");
		expect(t.all()).toEqual(before);
		rmSync(t.at("tree/a"));
		await t.service.remove("/tree", true);
		expect(t.all()).toEqual([]);
	});

	test("a name that cannot be handled: nothing is deleted", async () => {
		const t = setup();
		t.file("tree/a");
		t.file("tree/sub/new\nline");
		const before = t.all();
		expect(await messageOf(t.service.remove("/tree", true))).toContain(
			"A folder inside tree holds names that cannot be handled",
		);
		expect(t.all()).toEqual(before);
	});

	test("a mount point below the folder, or the folder itself: nothing is deleted", async () => {
		const mounts = new Set(["/tree/mnt"]);
		const t = setup({ fake: { fsidOf: (p) => (mounts.has(p) ? 7 : 1) } });
		t.file("tree/a");
		t.file("tree/mnt/on-another-disk");
		const before = t.all();
		expect(await messageOf(t.service.remove("/tree", true))).toContain(
			"A folder inside tree is another file system",
		);
		expect(await messageOf(t.service.remove("/tree/mnt", true))).toContain(
			"mnt is another file system",
		);
		expect(t.all()).toEqual(before);
	});

	test.each([
		["before it is listed", "/tree/b", "tree/b"],
		["after the whole tree was looked at", "/tree/b", "tree/a"],
	])(
		"a folder swapped for a link %s is not followed",
		async (_name, when, swapped) => {
			let swap = () => {};
			const t = setup({
				fake: {
					fsidOf: (p) => {
						if (p === when) swap();
						return 1;
					},
				},
			});
			t.file("outside/same-name", "keep");
			t.file("tree/a/same-name");
			t.file("tree/b/same-name");
			let done = false;
			swap = () => {
				if (done) return;
				done = true;
				renameSync(t.at(swapped), t.at("moved-away"));
				symlinkSync("../outside", t.at(swapped));
			};
			expect(await messageOf(t.service.remove("/tree", true))).toContain(
				"was changed while it was deleted",
			);
			expect(readFileSync(t.at("outside/same-name"), "utf8")).toBe("keep");
		},
	);
});

describe("uploading", () => {
	test("a new file is in place when it is whole, with no file of neod's left", async () => {
		const t = setup();
		const data = pattern(3 * 1024 * 1024);
		expect(await t.upload("a.bin", data)).toEqual({
			size: data.length,
			name: "a.bin",
		});
		expect(readFileSync(t.at("a.bin")).equals(data)).toBe(true);
		expect(t.all()).toEqual(["a.bin"]);
	});

	test("the file is flushed and closed before it is given its name", async () => {
		const t = setup();
		await t.upload("a", "data");
		const seen = t.requests().map((r) => ("name" in r ? r.name : r.type));
		const fsync = seen.indexOf("fsync@openssh.com");
		const close = seen.indexOf(4, fsync);
		const rename = seen.indexOf(18);
		expect(fsync).toBeGreaterThan(0);
		expect(close).toBeGreaterThan(fsync);
		expect(rename).toBeGreaterThan(close);
	});

	test("writes that were answered but cannot be flushed are no upload", async () => {
		const t = setup({ fake: { hostile: { mode: "fail-flush" } } });
		t.file("a", "old");
		expect(await codeOf(t.upload("a", "new!", { overwrite: true }))).toBe("IO");
		expect(await codeOf(t.upload("b", "data"))).toBe("IO");
		expect(readFileSync(t.at("a"), "utf8")).toBe("old");
		expect(t.all()).toEqual(["a"]);
	});

	test("an existing file is only replaced when asked, keeping its mode, through a link too", async () => {
		const t = setup();
		t.file("a", "old");
		chmodSync(t.at("a"), 0o640);
		symlinkSync("a", t.at("l"));
		mkdirSync(t.at("dir"));
		expect(await codeOf(t.upload("a", "new"))).toBe("EXISTS");
		expect(await codeOf(t.upload("dir", "new", { overwrite: true }))).toBe(
			"IS_DIR",
		);
		expect(readFileSync(t.at("a"), "utf8")).toBe("old");
		await t.upload("l", "new", { overwrite: true });
		expect(readlinkSync(t.at("l"))).toBe("a");
		expect(readFileSync(t.at("a"), "utf8")).toBe("new");
		expect(statSync(t.at("a")).mode & 0o777).toBe(0o640);
		expect(leftovers(t.all())).toEqual([]);
	});

	test("a file of the owner's called like a part file is not touched", async () => {
		const t = setup();
		t.file("a.part", "mine");
		await t.upload("a", "data");
		expect(readFileSync(t.at("a.part"), "utf8")).toBe("mine");
	});

	test("a name that was taken while the file was on its way is not replaced", async () => {
		const t = setup();
		const stream = new PassThrough();
		const uploading = t.upload("a", "", { size: 4, stream });
		uploading.catch(() => {});
		await vi.waitFor(() =>
			expect(leftovers(t.all())).toEqual([expect.stringContaining("upload")]),
		);
		t.file("a", "mine");
		stream.end("data");
		expect(await codeOf(uploading)).toBe("EXISTS");
		expect(readFileSync(t.at("a"), "utf8")).toBe("mine");
		expect(t.all()).toEqual(["a"]);
	});

	test("a server that cannot rename over a file refuses a replacement before anything is sent", async () => {
		const t = setup({ fake: { extensions: { posixRename: false } } });
		t.file("a", "old");
		expect(await codeOf(t.upload("a", "new", { overwrite: true }))).toBe(
			"UNSUPPORTED",
		);
		expect(t.requests().some((r) => r.type === 6)).toBe(false);
		await t.upload("b", "data", { overwrite: true });
		expect(t.all()).toEqual(["a", "b"]);
	});

	test.each([
		["shorter", 10, "INCOMPLETE"],
		["longer", 2, "INVALID"],
	])("a body %s than announced leaves nothing", async (_n, size, code) => {
		const t = setup();
		expect(await codeOf(t.upload("a", "data", { size }))).toBe(code);
		await vi.waitFor(() => expect(t.all()).toEqual([]));
	});

	test("a cancelled upload leaves nothing, and gives its slot and handle back", async () => {
		const t = setup();
		for (let i = 0; i < 3; i++) {
			const stop = new AbortController();
			const stream = new PassThrough();
			const uploading = t.upload("a", "", {
				size: 1024 * 1024,
				stream,
				signal: stop.signal,
			});
			uploading.catch(() => {});
			stream.write(Buffer.alloc(100_000));
			await vi.waitFor(() => expect(leftovers(t.all())).toHaveLength(1));
			stop.abort();
			await expect(uploading).rejects.toBeInstanceOf(NeoError);
			await vi.waitFor(() => expect(t.all()).toEqual([]));
		}
		expect(t.servers[0]?.stats.openHandles).toBe(0);
		expect(t.open).toHaveBeenCalledTimes(1);
	});

	test("a lost connection leaves the part file, which the next connection removes", async () => {
		const t = setup({ fake: { hostile: { mode: "drop-during-write" } } });
		await expect(t.upload("a", pattern(1024 * 1024))).rejects.toThrow(
			"The connection to web-02 dropped",
		);
		expect(leftovers(t.all())).toHaveLength(1);
		expect(existsSync(t.at("a"))).toBe(false);
		t.state.fake = {};
		await t.service.list("/");
		await vi.waitFor(() => expect(t.all()).toEqual([]));
	});
});

describe("the connection", () => {
	test("one for all calls, closed when unused, opened again by the next call", async () => {
		const t = setup({ executor: { idleMs: 40 } });
		t.file("a");
		await Promise.all([
			t.service.list("/"),
			t.service.stat("/a"),
			t.service.read("/a"),
		]);
		expect(t.open).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(t.servers[0]?.closed()).toBe(true));
		await t.service.list("/");
		expect(t.open).toHaveBeenCalledTimes(2);
	});

	test("it is not closed while a call still runs", async () => {
		const t = setup({ executor: { idleMs: 20 } });
		const stream = new PassThrough();
		const uploading = t.upload("a", "", { size: 4, stream });
		await t.service.list("/");
		await new Promise((resolve) => setTimeout(resolve, 80));
		stream.end("data");
		await uploading;
		expect(t.open).toHaveBeenCalledTimes(1);
	});

	test("an open that fails fails the calls that wait for it, once; the next call opens again", async () => {
		const t = setup();
		t.open.mockRejectedValueOnce(
			new NeoError(
				"UNAVAILABLE",
				"web-02 refused the saved password for user.",
			),
		);
		const answers = await Promise.all(
			[t.service.list("/"), t.service.stat("/")].map(messageOf),
		);
		expect(answers).toEqual(
			Array(2).fill("web-02 refused the saved password for user."),
		);
		expect(t.open).toHaveBeenCalledTimes(1);
		await t.service.list("/");
		expect(t.open).toHaveBeenCalledTimes(2);
	});

	test("what ssh says wins over the dropped stream", async () => {
		const t = setup();
		t.open.mockImplementationOnce(async () => {
			const stdout = new PassThrough();
			stdout.end();
			return {
				stdin: new PassThrough(),
				stdout,
				exited: Promise.resolve({
					code: 255,
					stderr: "",
					failure: new NeoError("UNAVAILABLE", "web-02 has no SFTP service."),
				}),
				kill: () => {},
			};
		});
		expect(await messageOf(t.service.list("/"))).toBe(
			"web-02 has no SFTP service.",
		);
	});

	test("closed for good, it takes no more calls", async () => {
		const t = setup();
		await t.service.list("/");
		await t.executor.close();
		expect(t.servers[0]?.closed()).toBe(true);
		expect(await messageOf(t.service.list("/"))).toBe(
			"The connection to web-02 is closed",
		);
		expect(t.open).toHaveBeenCalledTimes(1);
	});
});

describe("a server that lies, stalls or drops", () => {
	const modes: HostileMode[] = [
		"no-hello",
		"garbage-at-start",
		"version-4",
		"version-2",
		"oversized-packet",
		"huge-length",
		"zero-length",
		"truncated-packet",
		"unknown-type",
		"unknown-id",
		"duplicate-reply",
		"wrong-type",
		"endless-readdir",
		"endless-readdir-dup",
		"endless-readdir-dots",
		"names-slash",
		"names-dotdot",
		"names-nul",
		"names-control",
		"names-long",
		"names-invalid-utf8",
		"names-empty",
		"names-duplicate",
		"zero-names",
		"huge-name-count",
		"data-too-long",
		"data-empty",
		"endless-read",
		"lying-size",
		"huge-handle",
		"same-handle",
		"long-status-text",
		"limits-tiny",
		"stall",
		"stall-reads",
		"stall-writes",
		"drop-during-read",
		"drop-during-write",
	];

	test.each(modes)(
		"%s: every call ends, with an error neod words",
		async (mode) => {
			const t = setup({
				fake: { hostile: { mode } },
				executor: { timeoutMs: 300 },
			});
			t.file("dir/a", "text");
			t.file("big", pattern(1024 * 1024));
			const downloaded = () => t.download("/big");
			for (const call of [
				() => t.service.home(),
				() => t.service.list("/dir"),
				() => t.service.read("/dir/a"),
				downloaded,
				() => t.upload("up", pattern(1024 * 1024)),
				() => t.service.remove("/dir", true),
			]) {
				const outcome = await call().then(
					() => undefined,
					(e: unknown) => e,
				);
				if (outcome === undefined) continue;
				// what the service words; only the bytes of a download that has started end with the client's own error
				expect(
					outcome instanceof NeoError ||
						(call === downloaded &&
							(outcome instanceof SftpConnectionError ||
								outcome instanceof SftpStatusError)),
					String(outcome),
				).toBe(true);
				// nothing a server wrote is in the words
				const said = (outcome as Error).message;
				expect(said).not.toMatch(/xxxx|evil|\n/);
				expect(said).not.toContain(String.fromCharCode(27));
			}
		},
		30_000,
	);
});

// ---------------------------------------------------------------------------------------------------------------------
// What a server says, what a save leaves behind, what happens after an answer

/** The request types of SFTP 3, for a server that misbehaves at one of them. */
const FXP = {
	OPEN: 3,
	CLOSE: 4,
	READ: 5,
	WRITE: 6,
	LSTAT: 7,
	SETSTAT: 9,
	FSETSTAT: 10,
	OPENDIR: 11,
	READDIR: 12,
	REMOVE: 13,
	MKDIR: 14,
	RMDIR: 15,
	REALPATH: 16,
	STAT: 17,
	RENAME: 18,
	READLINK: 19,
	EXTENDED: 200,
} as const;
type Request = Parameters<NonNullable<FakeSftpOptions["intercept"]>>[0];
const isExtended = (req: Request, name: string) =>
	"name" in req && req.name.startsWith(name);
const opensToWrite = (req: Request) =>
	req.type === FXP.OPEN && "pflags" in req && (req.pflags & 2) !== 0;
const opensToRead = (req: Request) =>
	req.type === FXP.OPEN && "pflags" in req && (req.pflags & 2) === 0;
const offsetOf = (req: Request) => ("offset" in req ? Number(req.offset) : 0);

function gate() {
	let open!: () => void;
	const shut = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { shut, open };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/**
 * For a case about a time limit: the limit passes only when the test says so, once the server has what the case is about.
 * On a loaded machine a real one may pass before that was even asked for.
 */
const fakeLimits = () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	onTestFinished(() => void vi.useRealTimers());
};
/** What `call` fails with when its limit of `ms` passes, which is not before `reached`. Needs `fakeLimits()`. */
const cutOff = async (
	call: Promise<unknown>,
	reached: Promise<void>,
	ms: number,
): Promise<string> => {
	const failed = errorOf(call);
	await reached;
	await vi.advanceTimersByTimeAsync(ms);
	return (await failed).message;
};
const tokenFor = async (t: ReturnType<typeof setup>, path: string) => {
	const read = await t.service.read(path);
	if (read.kind !== "text") throw new Error("text expected");
	return read.token;
};
const errorOf = async (call: Promise<unknown>): Promise<Error> => {
	const error = await call.then(
		() => undefined,
		(e: unknown) => e,
	);
	expect(error).toBeInstanceOf(Error);
	return error as Error;
};

describe("a server's own words", () => {
	const PLANTED = "pw-PLANTED-7f3a9c";

	test.each([1, 2, 3, 4, 5, 6, 8, 77])(
		"status %i with a text: the text is in no answer and no error, whichever request it answers",
		async (code) => {
			let refused = 0;
			const t = setup({
				fake: {
					intercept: (req) =>
						req.type === refused ? { code, message: PLANTED } : undefined,
				},
			});
			const seed = () => {
				for (const name of readdirSync(t.root))
					rmSync(t.at(name), { recursive: true, force: true });
				t.file("a", "text");
				t.file("tree/sub/x");
				symlinkSync("a", t.at("l"));
			};
			const calls: Array<() => Promise<unknown>> = [
				() => t.service.home(),
				() => t.service.list("/"),
				() => t.service.stat("/l"),
				() => t.service.info("/a"),
				() => t.service.statfs("/"),
				() => t.service.read("/l"),
				() =>
					t.service.save({
						path: "/l",
						content: "new",
						token: "",
						force: true,
					}),
				() => t.service.create("/dir", "dir"),
				() => t.service.create("/file", "file"),
				() => t.service.rename("/a", "/b"),
				() => t.service.remove("/tree", true),
				() => t.service.remove("/tree", false),
				() => t.service.remove("/a", false),
				() => t.upload("up", "data"),
				() => t.upload("a", "data", { overwrite: true }),
				() => t.download("/a"),
				async () => {
					const got = await t.service.preview("/a", null);
					await bytesOf(got.body);
				},
			];
			const said: string[] = [];
			for (const type of Object.values(FXP)) {
				for (const call of calls) {
					refused = 0;
					seed();
					refused = type;
					await call().then(
						(answer) => said.push(JSON.stringify(answer) ?? ""),
						(error: Error) => said.push(`${error.message}\n${error.stack}`),
					);
				}
			}
			expect(said.filter((text) => text.includes(PLANTED))).toEqual([]);
		},
		60_000,
	);

	test("a server that says it cannot do something is told of in neod's words", async () => {
		const t = setup({
			fake: { intercept: () => ({ code: 8, message: PLANTED }) },
		});
		const error = await errorOf(t.service.list("/"));
		expect(error.message).toBe("web-02 does not support that");
		expect((error as FilesFailure).filesCode).toBe("UNSUPPORTED");
	});

	test("a refusal in the middle of a download ends it with neod's own sentence", async () => {
		const t = setup({
			fake: {
				intercept: (req) =>
					req.type === FXP.READ && offsetOf(req) > 0
						? { code: 4, message: PLANTED }
						: undefined,
			},
		});
		t.file("big", pattern(1024 * 1024));
		for (const open of [
			() => t.service.download("/big"),
			() => t.service.preview("/big", null),
		]) {
			const got = await open();
			const error = await errorOf(bytesOf(got.body));
			got.done();
			expect(error.message).toBe("The operation failed on web-02");
			expect(
				`${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`,
			).not.toContain(PLANTED);
		}
	});

	test("the name of a folder the server made up is in no message", async () => {
		const t = setup({ fake: { fsidOf: (p) => (p.endsWith("9c") ? 7 : 1) } });
		t.file(`tree/${PLANTED}/a`);
		expect((await errorOf(t.service.remove("/tree", true))).message).toBe(
			"A folder inside tree is another file system (a mount point), so nothing was deleted",
		);
		rmSync(t.at("tree"), { recursive: true });
		t.file(`tree/${PLANTED}x/new\nline`);
		expect(
			(await errorOf(t.service.remove("/tree", true))).message,
		).not.toContain(PLANTED);
	});
});

describe("a save that cannot replace the file whole", () => {
	/** Each way into writing in place, and the moment after neod looked at the file at which somebody else changes it. */
	const ways: Array<
		[string, (change: () => void) => Omit<FakeSftpOptions, "root">]
	> = [
		[
			"the file has another group",
			(change) => ({
				statAs: (p) => (p === "/a" ? { gid: 4242 } : undefined),
				intercept: (req) => {
					if (isExtended(req, "fsync")) change();
					if (req.type === FXP.SETSTAT && "attrs" in req && req.attrs.gid)
						return { code: 3 };
					return undefined;
				},
			}),
		],
		[
			"the folder is closed",
			(change) => ({
				intercept: (req) => {
					if (!("path" in req) || !String(req.path).includes(".neo-save-"))
						return undefined;
					change();
					return { code: 3 };
				},
			}),
		],
		[
			"the server cannot rename over a file",
			(change) => ({
				extensions: { posixRename: false },
				intercept: (req) => {
					if (req.type === FXP.CLOSE) change();
					return undefined;
				},
			}),
		],
	];

	test.each(ways)(
		"%s: a change made meanwhile is a conflict, not written over",
		async (_why, fake) => {
			// armed for one change, which comes while neod is at work and not before it looked
			let armed = false;
			const t = setup({
				fake: fake(() => {
					if (!armed) return;
					armed = false;
					writeFileSync(t.at("a"), "somebody else's");
				}),
			});
			t.file("a", "one");
			const token = await tokenFor(t, "/a");
			armed = true;
			const answer = await t.service.save({
				path: "/a",
				content: "two",
				token,
			});
			expect(answer).toMatchObject({ status: "conflict", reason: "modified" });
			expect(readFileSync(t.at("a"), "utf8")).toBe("somebody else's");
			expect(leftovers(t.all())).toEqual([]);
			// forced, it is written over what is there now
			expect(
				await t.service.save({
					path: "/a",
					content: "two",
					token,
					force: true,
				}),
			).toMatchObject({ status: "saved", atomic: false });
			expect(readFileSync(t.at("a"), "utf8")).toBe("two");
		},
	);

	const inPlace = (
		intercept: NonNullable<FakeSftpOptions["intercept"]>,
	): Omit<FakeSftpOptions, "root"> => ({
		extensions: { posixRename: false },
		intercept,
	});
	const HALF =
		"The file on web-02 may be incomplete now: keep your text (do not reload the file) and save it again.";

	test.each([
		[
			"the connection drops",
			"drop" as const,
			`The connection to web-02 dropped. ${HALF}`,
		],
		[
			"the disk is full",
			{ code: 4, message: "Failure" },
			`The operation failed on web-02. ${HALF}`,
		],
	])(
		"%s while it writes: the answer says the file may be incomplete",
		async (_why, does, message) => {
			let arm = false;
			const t = setup({
				fake: inPlace((req) =>
					arm && req.type === FXP.WRITE && offsetOf(req) > 0 ? does : undefined,
				),
			});
			t.file("a", "x".repeat(500_000));
			const token = await tokenFor(t, "/a");
			arm = true;
			const error = await errorOf(
				t.service.save({ path: "/a", content: "y".repeat(500_000), token }),
			);
			expect(error.message).toBe(message);
		},
	);

	test("refused before anything was written: just the refusal, and the file is whole", async () => {
		const t = setup({
			fake: inPlace((req) => (opensToWrite(req) ? { code: 3 } : undefined)),
		});
		t.file("a", "one");
		const token = await tokenFor(t, "/a");
		const error = await errorOf(
			t.service.save({ path: "/a", content: "two", token }),
		);
		expect(error.message).toBe("Permission denied for user");
		expect(readFileSync(t.at("a"), "utf8")).toBe("one");
	});

	test("saved, but the server is gone before it says how: the answer says it was saved", async () => {
		let flushed = false;
		const t = setup({
			fake: inPlace((req) => {
				if (isExtended(req, "fsync")) flushed = true;
				return flushed && req.type === FXP.STAT ? "drop" : undefined;
			}),
		});
		t.file("a", "one");
		const token = await tokenFor(t, "/a");
		const error = await errorOf(
			t.service.save({ path: "/a", content: "two", token }),
		);
		expect(error.message).toBe(
			"The connection to web-02 dropped. The file was saved: reload it before you change it again.",
		);
		expect(readFileSync(t.at("a"), "utf8")).toBe("two");
	});

	test("the connection drops as the new file is moved into place: it may or may not be saved", async () => {
		const t = setup({
			fake: {
				intercept: (req) =>
					isExtended(req, "posix-rename") ? "drop" : undefined,
			},
		});
		t.file("a", "one");
		const token = await tokenFor(t, "/a");
		const error = await errorOf(
			t.service.save({ path: "/a", content: "two", token }),
		);
		expect(error.message).toBe(
			"The connection to web-02 dropped. The file may or may not have been saved: look at it before you save again.",
		);
	});

	// needs an account with a second group (a change of group neod may make)
	const second = process
		.getgroups?.()
		.find((group) => group !== process.getgid?.());

	test.skipIf(second === undefined)(
		"a file of another group of the account is replaced whole and keeps the group",
		async () => {
			const t = setup();
			t.file("a", "one");
			chownSync(t.at("a"), -1, second as number);
			const saved = await t.service.save({
				path: "/a",
				content: "two",
				token: await tokenFor(t, "/a"),
			});
			expect(saved).toMatchObject({ status: "saved", atomic: true });
			expect(statSync(t.at("a")).gid).toBe(second);
			await t.upload("a", "three", { overwrite: true });
			expect(statSync(t.at("a")).gid).toBe(second);
		},
	);

	test("an upload over a file of another group asks for that group, and goes on when refused", async () => {
		const t = setup({
			fake: {
				statAs: (p) => (p === "/a" ? { gid: 4242 } : undefined),
				intercept: (req) =>
					req.type === FXP.SETSTAT && "attrs" in req && req.attrs.gid
						? { code: 3 }
						: undefined,
			},
		});
		t.file("a", "old");
		await t.upload("a", "new", { overwrite: true });
		expect(readFileSync(t.at("a"), "utf8")).toBe("new");
		expect(
			t
				.requests()
				.flatMap((r) => ("attrs" in r && r.attrs.gid ? [r.attrs] : [])),
		).toEqual([{ uid: statSync(t.at("a")).uid, gid: 4242 }]);
	});
});

describe("after a call was answered as timed out", () => {
	const LATE = "web-02 did not answer in time";
	const quick = {
		quickTimeoutMs: 60,
		removeTimeoutMs: 60,
		writeTimeoutMs: 60,
		uploadAnswerMs: 60,
	};

	test.each([
		[
			"a save",
			(req: Request) => req.type === FXP.LSTAT,
			(t: ReturnType<typeof setup>) =>
				t.service.save({ path: "/a", content: "two", token: "", force: true }),
		],
		[
			"a rename",
			(req: Request) => req.type === FXP.LSTAT,
			(t: ReturnType<typeof setup>) => t.service.rename("/a", "/b"),
		],
		[
			"a delete",
			(req: Request) => req.type === FXP.LSTAT,
			(t: ReturnType<typeof setup>) => t.service.remove("/a", false),
		],
		[
			"a delete of an empty folder",
			(req: Request) => req.type === FXP.LSTAT,
			(t: ReturnType<typeof setup>) => t.service.remove("/empty", false),
		],
		[
			"a delete of a folder",
			(req: Request) => req.type === FXP.READDIR,
			(t: ReturnType<typeof setup>) => t.service.remove("/tree", true),
		],
	])("%s that had not changed anything yet does not", async (_w, at, call) => {
		fakeLimits();
		const held = gate();
		const reached = gate();
		let armed = true;
		const t = setup({
			fake: {
				intercept: (req) => {
					if (!armed || !at(req)) return undefined;
					armed = false;
					reached.open();
					return held.shut;
				},
			},
			service: quick,
		});
		t.file("a", "one");
		t.file("tree/x");
		mkdirSync(t.at("empty"));
		const before = t.all();
		expect(await cutOff(call(t), reached.shut, 60)).toBe(LATE);
		vi.useRealTimers();
		held.open();
		await pause(150);
		expect(t.all()).toEqual(before);
		expect(readFileSync(t.at("a"), "utf8")).toBe("one");
	});

	test.each(["dir", "file"] as const)(
		"a new %s is not made when the connection took too long",
		async (kind) => {
			fakeLimits();
			const held = gate();
			const reached = gate();
			const t = setup({ service: quick });
			const open =
				t.open.getMockImplementation() as () => Promise<RemoteProcess>;
			t.open.mockImplementation(async () => {
				reached.open();
				await held.shut;
				return open();
			});
			expect(
				await cutOff(t.service.create("/new", kind), reached.shut, 60),
			).toBe(LATE);
			vi.useRealTimers();
			held.open();
			await pause(150);
			expect(t.all()).toEqual([]);
		},
	);

	test.each([
		[
			"a new folder",
			(req: Request) => req.type === FXP.MKDIR,
			(t: ReturnType<typeof setup>) => t.service.create("/new", "dir"),
			"It may still be made: look before you try again.",
		],
		[
			"a rename",
			(req: Request) => req.type === FXP.RENAME,
			(t: ReturnType<typeof setup>) => t.service.rename("/a", "/b"),
			"It may still be renamed: look before you try again.",
		],
		[
			"a delete",
			(req: Request) => req.type === FXP.REMOVE,
			(t: ReturnType<typeof setup>) => t.service.remove("/a", false),
			"It may still be deleted: look before you try again.",
		],
		[
			"a save",
			(req: Request) => isExtended(req, "posix-rename"),
			(t: ReturnType<typeof setup>) =>
				t.service.save({ path: "/a", content: "two", token: "", force: true }),
			"The file may or may not have been saved: look at it before you save again.",
		],
		[
			"an upload",
			(req: Request) => req.type === FXP.RENAME,
			(t: ReturnType<typeof setup>) => t.upload("new", "data"),
			"It may or may not have been uploaded: look in the folder before you try again.",
		],
	])(
		"%s that was asked for and not answered says it may still happen",
		async (_w, at, call, doubt) => {
			fakeLimits();
			const held = gate();
			const reached = gate();
			const t = setup({
				fake: {
					intercept: (req) => {
						if (!at(req)) return undefined;
						reached.open();
						return held.shut;
					},
				},
				service: quick,
			});
			t.file("a", "one");
			expect(await cutOff(call(t), reached.shut, 60)).toBe(`${LATE}. ${doubt}`);
			vi.useRealTimers();
			held.open();
			await pause(50);
		},
	);

	test("a save that is still writing in place says so, and the next save waits for it", async () => {
		fakeLimits();
		const held = gate();
		const reached = gate();
		let armed = false;
		const t = setup({
			fake: {
				extensions: { posixRename: false },
				intercept: (req) => {
					if (!armed || req.type !== FXP.WRITE) return undefined;
					armed = false;
					reached.open();
					return held.shut;
				},
			},
			service: { writeTimeoutMs: 300 },
		});
		t.file("a", "one");
		armed = true;
		const save = (content: string) =>
			t.service.save({ path: "/a", content, token: "", force: true });
		expect(await cutOff(save("older"), reached.shut, 300)).toBe(
			`${LATE}. The save is still going on and may be completed: keep your text and look at the file before you save again.`,
		);
		const next = save("newer");
		// its limit is set while the timers are still the test's, so it never passes
		await vi.advanceTimersByTimeAsync(0);
		vi.useRealTimers();
		await pause(60);
		held.open();
		await next;
		await pause(60);
		expect(readFileSync(t.at("a"), "utf8")).toBe("newer");
	});

	test("a save has longer than a quick call", async () => {
		fakeLimits();
		const held = gate();
		const reached = gate();
		let armed = true;
		const t = setup({
			fake: {
				intercept: (req) => {
					if (!armed || req.type !== FXP.LSTAT) return undefined;
					armed = false;
					reached.open();
					return held.shut;
				},
			},
			service: { quickTimeoutMs: 60, writeTimeoutMs: 2000 },
		});
		t.file("a", "one");
		const saved = t.service.save({
			path: "/a",
			content: "two",
			token: "",
			force: true,
		});
		saved.catch(() => {});
		await reached.shut;
		// longer than a quick call may take, well within what a save may
		await vi.advanceTimersByTimeAsync(200);
		held.open();
		expect(await saved).toMatchObject({ status: "saved" });
	});
});

describe("a delete that is cut", () => {
	const folders = (t: ReturnType<typeof setup>) => {
		for (let i = 0; i < 20; i++) t.file(`tree/d${i}/x`);
	};
	const after = (count: number, does: "drop" | Promise<void>) => {
		let removed = 0;
		return (req: Request) =>
			req.type === FXP.REMOVE && ++removed > count ? does : undefined;
	};

	test("by a lost connection says that part of the folder may be gone", async () => {
		const t = setup({ fake: { intercept: after(1, "drop") } });
		folders(t);
		expect((await errorOf(t.service.remove("/tree", true))).message).toBe(
			"The connection to web-02 dropped; the folder may be partly deleted",
		);
	});

	test("by its time limit says so too, and deletes no more", async () => {
		// the limit passes when the test says so, once a removal is held: on a loaded machine a real one may pass before
		// anything was removed
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		onTestFinished(() => void vi.useRealTimers());
		const held = gate();
		const reached = gate();
		const hold = after(1, held.shut);
		const t = setup({
			fake: {
				intercept: (req) => {
					const does = hold(req);
					if (does) reached.open();
					return does;
				},
			},
			service: { removeTimeoutMs: 100 },
		});
		folders(t);
		const failed = errorOf(t.service.remove("/tree", true));
		await reached.shut;
		await vi.advanceTimersByTimeAsync(100);
		expect((await failed).message).toBe(
			"web-02 did not answer in time. The folder may be partly deleted.",
		);
		vi.useRealTimers();
		const left = t.all().length;
		held.open();
		await pause(150);
		// the one request that was on its way may have been done
		expect(t.all().length).toBeGreaterThanOrEqual(left - 1);
	});
});

describe("a file that may not be read", () => {
	const unreadable = () =>
		setup({
			fake: {
				intercept: (req) =>
					opensToRead(req)
						? { code: 3, message: "Permission denied" }
						: undefined,
			},
		});

	test.each([
		["a download", (t: ReturnType<typeof setup>) => t.service.download("/a")],
		[
			"a preview",
			(t: ReturnType<typeof setup>) => t.service.preview("/a", null),
		],
		[
			"a range",
			(t: ReturnType<typeof setup>) =>
				t.service.preview("/a", { start: 1, end: 2 }),
		],
		[
			"a range outside the file",
			(t: ReturnType<typeof setup>) =>
				t.service.preview("/a", { start: 100, end: null }),
		],
		[
			"a download of an empty file",
			(t: ReturnType<typeof setup>) => t.service.download("/empty"),
		],
		["the editor", (t: ReturnType<typeof setup>) => t.service.read("/a")],
		[
			"the editor on an empty file",
			(t: ReturnType<typeof setup>) => t.service.read("/empty"),
		],
		[
			"the editor on a file too large for it",
			(t: ReturnType<typeof setup>) => t.service.read("/large"),
		],
	])("%s is refused before anything is answered", async (_what, call) => {
		const t = unreadable();
		t.file("a", "secret");
		t.file("empty", "");
		t.file("large", Buffer.alloc(3 * 1024 * 1024, "a"));
		const error = await errorOf(call(t));
		expect(error.message).toBe("Permission denied for user");
		expect((error as FilesFailure).filesCode).toBe("PERMISSION");
		await vi.waitFor(() => expect(t.servers[0]?.stats.openHandles).toBe(0));
	});

	test("one whose first bytes the server will not give is refused the same way", async () => {
		const t = setup({
			fake: {
				intercept: (req) => (req.type === FXP.READ ? { code: 3 } : undefined),
			},
		});
		t.file("a", "secret");
		expect(await codeOf(t.service.download("/a"))).toBe("PERMISSION");
	});

	test("an empty file that may be read is downloaded", async () => {
		const t = setup();
		t.file("empty", "");
		expect(await t.download("/empty")).toEqual(Buffer.alloc(0));
	});
});

describe("a connection that ends under a call", () => {
	test("one that broke while it was opened is not kept", async () => {
		const t = setup();
		const open = t.open.getMockImplementation() as () => Promise<RemoteProcess>;
		t.open.mockImplementationOnce(async () => {
			const remote = await open();
			const stdout = new PassThrough();
			let chunks = 0;
			remote.stdout.on("data", (chunk: Buffer) => {
				// the second answer is the one about the limits: an answer nobody asked for comes with it
				const stray = Buffer.from([
					0, 0, 0, 17, 101, 0, 0, 39, 15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
				]);
				stdout.write(++chunks === 2 ? Buffer.concat([chunk, stray]) : chunk);
			});
			return { ...remote, stdout };
		});
		await errorOf(t.service.list("/"));
		await t.service.list("/");
		expect(t.open).toHaveBeenCalledTimes(2);
	});

	test("an upload whose browser has stalled ends with it", async () => {
		const t = setup();
		const stream = new PassThrough();
		const uploading = t.upload("a", "", { size: 1024 * 1024, stream });
		uploading.catch(() => {});
		stream.write(Buffer.alloc(100_000));
		await vi.waitFor(() => expect(leftovers(t.all())).toHaveLength(1));
		t.servers[0]?.close();
		expect((await errorOf(uploading)).message).toContain("web-02");
	}, 3000);

	test("closing during an upload takes its part file away first", async () => {
		const t = setup({ fake: { latencyMs: 5 } });
		const stream = new PassThrough();
		const uploading = t.upload("a", "", { size: 1024 * 1024, stream });
		uploading.catch(() => {});
		stream.write(Buffer.alloc(100_000));
		await vi.waitFor(() => expect(leftovers(t.all())).toHaveLength(1));
		await t.executor.close();
		expect(t.all()).toEqual([]);
		expect((await errorOf(uploading)).message).toBe(
			"The connection to web-02 is closed",
		);
	});
});

describe("what is remembered for later is neod's own", () => {
	const theirs = async (t: ReturnType<typeof setup>) => {
		writeFileSync(t.at("notes.txt"), "the owner's");
		await t.service.list("/");
		await pause(100);
		expect(readFileSync(t.at("notes.txt"), "utf8")).toBe("the owner's");
	};

	test("a new file that failed, and could not be taken away, is never removed later", async () => {
		let broken = true;
		const leftovers = new Set<string>();
		const t = setup({
			executor: { leftovers },
			fake: {
				intercept: (req) => {
					if (!broken) return undefined;
					if (isExtended(req, "fsync")) return { code: 4 };
					if (req.type !== FXP.REMOVE) return undefined;
					broken = false;
					return "drop";
				},
			},
		});
		await errorOf(t.service.create("/notes.txt", "file"));
		expect([...leftovers]).toEqual([]);
		await theirs(t);
	});

	test("a new file that failed after the answer was given is left alone", async () => {
		fakeLimits();
		const held = gate();
		const reached = gate();
		const t = setup({
			fake: {
				intercept: (req) => {
					if (!isExtended(req, "fsync")) return undefined;
					reached.open();
					return held.shut.then(() => ({ code: 4 }));
				},
			},
			service: { quickTimeoutMs: 60 },
		});
		await cutOff(t.service.create("/notes.txt", "file"), reached.shut, 60);
		vi.useRealTimers();
		writeFileSync(t.at("notes.txt"), "the owner's");
		held.open();
		await pause(100);
		expect(t.requests().some((r) => r.type === FXP.REMOVE)).toBe(false);
		await theirs(t);
	});

	test("a new file that failed is taken away while the call still runs", async () => {
		const t = setup({ fake: { hostile: { mode: "fail-flush" } } });
		const error = await errorOf(t.service.create("/notes.txt", "file"));
		expect(t.all()).toEqual([]);
		expect(error.message).not.toContain("may have stayed");
	});

	test.each([
		["refused", { code: 3 }],
		["lost", "drop"],
	] as const)(
		"a new file that may have stayed behind is said so: the removal is %s",
		async (_how, answer) => {
			const t = setup({
				fake: {
					intercept: (req) => {
						if (isExtended(req, "fsync")) return { code: 4 };
						return req.type === FXP.REMOVE ? answer : undefined;
					},
				},
			});
			const error = await errorOf(t.service.create("/notes.txt", "file"));
			expect(error.message).toContain(
				"An empty file may have stayed under that name.",
			);
			expect(t.all()).toEqual(["notes.txt"]);
		},
	);

	test("a new file that failed does not take away what was put at its name", async () => {
		const held = gate();
		const t = setup({
			fake: {
				intercept: (req) =>
					isExtended(req, "fsync")
						? held.shut.then(() => ({ code: 4 }))
						: undefined,
			},
		});
		const failed = errorOf(t.service.create("/notes.txt", "file"));
		await vi.waitFor(() =>
			expect(
				t.requests().some((r) => "name" in r && r.name.startsWith("fsync")),
			).toBe(true),
		);
		writeFileSync(t.at("notes.txt"), "the owner's");
		held.open();
		const error = await failed;
		expect(readFileSync(t.at("notes.txt"), "utf8")).toBe("the owner's");
		expect(error.message).not.toContain("may have stayed");
	});
});

describe("files that are not what their listing says", () => {
	test("one that says it is empty and is not opens in the editor", async () => {
		const t = setup({
			fake: { statAs: (p) => (p === "/proc-like" ? { size: 0 } : undefined) },
		});
		t.file("proc-like", "made up as it is read");
		expect(await t.service.read("/proc-like")).toMatchObject({
			kind: "text",
			content: "",
			size: 0,
		});
	});

	const second = process
		.getgroups?.()
		.find((group) => group !== process.getgid?.());

	test.skipIf(second === undefined || process.getuid?.() === 0)(
		"an upload over another account's file keeps the group the account may give",
		async () => {
			const mine = process.getuid?.() as number;
			const t = setup({
				fake: {
					statAs: (p) =>
						p === "/a" ? { uid: 4242, gid: second as number } : undefined,
					intercept: (req) =>
						req.type === FXP.FSETSTAT &&
						"attrs" in req &&
						req.attrs.uid !== undefined &&
						req.attrs.uid !== mine
							? { code: 3 }
							: undefined,
				},
			});
			t.file("a", "old");
			await t.upload("a", "new", { overwrite: true });
			expect(statSync(t.at("a")).gid).toBe(second);
		},
	);
});
