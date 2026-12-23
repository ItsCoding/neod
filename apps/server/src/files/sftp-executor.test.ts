import {
	chmodSync,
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
import { afterEach, describe, expect, test, vi } from "vitest";
import { FilesFailure, FilesService } from "./service.js";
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

	test("names that cannot be shown are left out and the listing says it is not whole", async () => {
		const t = setup();
		t.file("dir/good");
		t.file("dir/new\nline");
		const listing = await t.service.list("/dir");
		expect(listing.entries.map((e) => e.name)).toEqual(["good"]);
		expect(listing.truncated).toBe(true);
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
			"sub holds names that cannot be handled",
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
			"mnt is another file system",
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
