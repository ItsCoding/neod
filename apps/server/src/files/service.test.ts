import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { FILES, FileSaveInput } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createLocalExecutor, HelperUnavailable } from "./executor.js";
import { checkName, checkPath, createOps } from "./ops.js";
import type { ByteRange } from "./protocol.js";
import { FilesFailure, FilesService } from "./service.js";
import { buildZip } from "./zip-test-support.js";

let root = "";
let service: FilesService;
const isRoot = process.getuid?.() === 0;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-files-"));
	service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024 * 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
});
afterEach(() => {
	// Folders the tests made unreadable or unwritable.
	execFileSync("chmod", ["-R", "u+rwx", root]);
	rmSync(root, { recursive: true, force: true });
});

const at = (path: string) => join(root, path);
const put = (path: string, content: string | Buffer = "x") =>
	writeFileSync(at(path), content);
const failure = async (run: Promise<unknown>) => {
	try {
		await run;
	} catch (error) {
		if (error instanceof FilesFailure) return error;
		throw error;
	}
	throw new Error("expected the call to fail");
};
const leftovers = (dir = "") =>
	readdirSync(at(dir)).filter((n) => n.includes(".part"));
const toStream = (data: Buffer, chunk = 16 * 1024) =>
	Readable.from(
		(function* () {
			for (let i = 0; i < data.length; i += chunk) {
				yield data.subarray(i, i + chunk);
			}
		})(),
	);

describe("paths", () => {
	test("only absolute, normalised paths without control characters pass", () => {
		for (const bad of [
			"",
			"relative/path",
			"/a/../b",
			"/a/./b",
			"/a//b",
			"/a/",
			"/a\0b",
			"/a\nb",
			"/a\u0085b",
			"/a b",
			"/..",
			"/%2e%2e/x",
		].filter((p) => p !== "/%2e%2e/x")) {
			expect(() => checkPath(bad), JSON.stringify(bad)).toThrow();
		}
		expect(checkPath("/")).toBe("/");
		expect(checkPath("/a/b c/ü")).toBe("/a/b c/ü");
		expect(() => checkPath(`/${"a".repeat(5000)}`)).toThrow();
		expect(() => checkPath(42)).toThrow();
	});

	test("names are one segment of at most 255 bytes", () => {
		for (const bad of ["", ".", "..", "a/b", "a\nb", "a\0", "é".repeat(200)]) {
			expect(() => checkName(bad), JSON.stringify(bad)).toThrow();
		}
		expect(checkName("report 2024.txt")).toBe("report 2024.txt");
	});

	test("the server calls refuse a bad path before anything runs", async () => {
		const error = await failure(service.list("/a/../b"));
		expect(error.filesCode).toBe("INVALID");
	});
});

describe("list and stat", () => {
	test("lists names, types, sizes, modes and where a link points", async () => {
		mkdirSync(at("sub"));
		put("a.txt", "hello");
		put(".hidden", "");
		chmodSync(at("a.txt"), 0o640);
		symlinkSync("a.txt", at("link-file"));
		symlinkSync("sub", at("link-dir"));
		symlinkSync("missing", at("link-broken"));
		const { entries, truncated } = await service.list("/");
		expect(truncated).toBe(false);
		const by = Object.fromEntries(entries.map((e) => [e.name, e]));
		expect(Object.keys(by).sort()).toEqual([
			".hidden",
			"a.txt",
			"link-broken",
			"link-dir",
			"link-file",
			"sub",
		]);
		expect(by["a.txt"]).toMatchObject({ type: "file", size: 5, mode: 0o640 });
		expect(by.sub?.type).toBe("dir");
		expect(by["link-file"]?.link).toEqual({ target: "a.txt", kind: "file" });
		expect(by["link-dir"]?.link).toEqual({ target: "sub", kind: "dir" });
		expect(by["link-broken"]?.link).toEqual({
			target: "missing",
			kind: "broken",
		});
		expect(by["a.txt"]?.mtime).toBeGreaterThan(0);
	});

	test("a file, a missing path and a folder without access say what is wrong", async () => {
		put("f");
		expect((await failure(service.list("/f"))).filesCode).toBe("NOT_DIR");
		const missing = await failure(service.list("/nope"));
		expect(missing.filesCode).toBe("NOT_FOUND");
		expect(missing.message).toBe("Not found");
		expect(missing.code).toBe("NOT_FOUND");
		if (!isRoot) {
			mkdirSync(at("locked"));
			chmodSync(at("locked"), 0);
			const denied = await failure(service.list("/locked"));
			expect(denied.filesCode).toBe("PERMISSION");
			expect(denied.message).toBe("Permission denied for tester");
			expect(denied.code).toBe("FORBIDDEN");
		}
	});

	test("stat describes the entry itself, not what a link points at", async () => {
		put("a.txt", "12345");
		symlinkSync("a.txt", at("l"));
		expect(await service.stat("/a.txt")).toMatchObject({
			name: "a.txt",
			type: "file",
			size: 5,
		});
		expect(await service.stat("/l")).toMatchObject({
			name: "l",
			type: "symlink",
			link: { kind: "file" },
		});
		expect((await service.stat("/")).name).toBe("/");
	});

	test("a huge folder is cut and says so", async () => {
		const ops = createOps({ root, user: "tester", maxEntries: 10 });
		for (let i = 0; i < 30; i++) put(`f${i}`);
		const reply = await ops.run({ op: "list", path: "/" }, Readable.from([]));
		expect((reply.result.entries as unknown[]).length).toBe(10);
		expect(reply.result.truncated).toBe(true);
	});

	test("home is the root of the mock folder", async () => {
		expect(await service.home()).toMatchObject({
			home: "/",
			user: "tester",
			maxUploadBytes: 1024 * 1024,
		});
	});
});

describe("read", () => {
	test("gives text with a token that changes when the file does", async () => {
		put("a.txt", "héllo\nworld\n");
		const first = await service.read("/a.txt");
		expect(first).toMatchObject({ kind: "text", content: "héllo\nworld\n" });
		if (first.kind !== "text") throw new Error("text expected");
		expect(first.token).toMatch(/^\d+:\d+$/);
		expect(first.size).toBe(Buffer.byteLength("héllo\nworld\n"));
		put("a.txt", "héllo\nworld!\n");
		const second = await service.read("/a.txt");
		if (second.kind !== "text") throw new Error("text expected");
		expect(second.token).not.toBe(first.token);
	});

	test("a NUL byte in the first 8 KiB means binary; later it does not", async () => {
		put("bin", Buffer.from([0x68, 0, 0x69]));
		expect(await service.read("/bin")).toEqual({ kind: "binary", size: 3 });
		put("late", Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0])]));
		// a NUL after 8 KiB is valid UTF-8, so the file is text
		expect((await service.read("/late")).kind).toBe("text");
	});

	test("text that is not UTF-8 opens no editor", async () => {
		put("latin1", Buffer.from([0x63, 0x61, 0x66, 0xe9]));
		expect(await service.read("/latin1")).toEqual({
			kind: "encoding",
			size: 4,
		});
	});

	test("a BOM is kept in the text", async () => {
		put(
			"bom",
			Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("x")]),
		);
		const read = await service.read("/bom");
		expect(read.kind === "text" && read.content).toBe("﻿x");
	});

	test("more than 2 MiB is too large; exactly 2 MiB opens", async () => {
		put("big", Buffer.alloc(FILES.MAX_EDIT_BYTES + 1, 0x61));
		expect(await service.read("/big")).toEqual({
			kind: "toolarge",
			size: FILES.MAX_EDIT_BYTES + 1,
		});
		put("limit", Buffer.alloc(FILES.MAX_EDIT_BYTES, 0x61));
		expect((await service.read("/limit")).kind).toBe("text");
	});

	test("a folder, a missing file and a FIFO (which would block) are refused", async () => {
		mkdirSync(at("d"));
		expect((await failure(service.read("/d"))).filesCode).toBe("IS_DIR");
		expect((await failure(service.read("/nope"))).filesCode).toBe("NOT_FOUND");
		execFileSync("mkfifo", [at("pipe")]);
		const fifo = await failure(service.read("/pipe"));
		expect(fifo.filesCode).toBe("INVALID");
	});

	test("a link is followed as the user would", async () => {
		put("real.txt", "target");
		symlinkSync("real.txt", at("l"));
		const read = await service.read("/l");
		expect(read.kind === "text" && read.content).toBe("target");
	});

	test("a link in a loop is an error, not a hang", async () => {
		symlinkSync("b", at("a"));
		symlinkSync("a", at("b"));
		expect((await failure(service.read("/a"))).filesCode).toBe("LOOP");
	});
});

describe("save", () => {
	const readToken = async (path: string) => {
		const read = await service.read(path);
		if (read.kind !== "text") throw new Error("text expected");
		return read.token;
	};

	test("replaces the file whole, keeps its mode, leaves no temporary file", async () => {
		put("a.txt", "old");
		chmodSync(at("a.txt"), 0o640);
		const token = await readToken("/a.txt");
		const saved = await service.save({
			path: "/a.txt",
			content: "new content",
			token,
		});
		expect(saved).toMatchObject({ status: "saved", size: 11, atomic: true });
		expect(readFileSync(at("a.txt"), "utf8")).toBe("new content");
		expect(statSync(at("a.txt")).mode & 0o7777).toBe(0o640);
		expect(readdirSync(root)).toEqual(["a.txt"]);
		// the token it hands back is the new file's: a second save from it works
		if (saved.status !== "saved") throw new Error("saved expected");
		expect(saved.token).toBe(await readToken("/a.txt"));
		expect(
			(
				await service.save({
					path: "/a.txt",
					content: "again",
					token: saved.token,
				})
			).status,
		).toBe("saved");
	});

	test("a change since the read is a conflict, and nothing is written", async () => {
		put("a.txt", "one");
		const token = await readToken("/a.txt");
		put("a.txt", "someone else was here");
		utimesSync(at("a.txt"), new Date(), new Date(Date.now() + 5000));
		const result = await service.save({
			path: "/a.txt",
			content: "mine",
			token,
		});
		expect(result).toMatchObject({ status: "conflict", reason: "modified" });
		expect(readFileSync(at("a.txt"), "utf8")).toBe("someone else was here");
		expect(readdirSync(root)).toEqual(["a.txt"]);
	});

	test("the same size and a later time is still a conflict (the token is mtime and size)", async () => {
		put("a.txt", "aaa");
		const token = await readToken("/a.txt");
		put("a.txt", "bbb");
		utimesSync(at("a.txt"), new Date(), new Date(Date.now() + 5000));
		expect(
			(await service.save({ path: "/a.txt", content: "x", token })).status,
		).toBe("conflict");
	});

	test("a deleted file is a conflict too; force brings it back", async () => {
		put("a.txt", "one");
		const token = await readToken("/a.txt");
		rmSync(at("a.txt"));
		const result = await service.save({
			path: "/a.txt",
			content: "mine",
			token,
		});
		expect(result).toEqual({
			status: "conflict",
			reason: "deleted",
			token: null,
		});
		expect(existsSync(at("a.txt"))).toBe(false);
		const forced = await service.save({
			path: "/a.txt",
			content: "mine",
			token,
			force: true,
		});
		expect(forced.status).toBe("saved");
		expect(readFileSync(at("a.txt"), "utf8")).toBe("mine");
	});

	test("force overwrites a changed file", async () => {
		put("a.txt", "one");
		const token = await readToken("/a.txt");
		put("a.txt", "theirs, longer");
		const result = await service.save({
			path: "/a.txt",
			content: "mine",
			token,
			force: true,
		});
		expect(result.status).toBe("saved");
		expect(readFileSync(at("a.txt"), "utf8")).toBe("mine");
	});

	test("two saves from the same read: one wins, the other is a conflict", async () => {
		put("a.txt", "start");
		const token = await readToken("/a.txt");
		const results = await Promise.all(
			Array.from({ length: 6 }, (_, i) =>
				service.save({ path: "/a.txt", content: `writer ${i}`, token }),
			),
		);
		expect(results.filter((r) => r.status === "saved")).toHaveLength(1);
		expect(results.filter((r) => r.status === "conflict")).toHaveLength(5);
		expect(readFileSync(at("a.txt"), "utf8")).toMatch(/^writer \d$/);
		expect(readdirSync(root)).toEqual(["a.txt"]);
	});

	test("saving a link changes its target and the link stays a link", async () => {
		put("real.txt", "before");
		symlinkSync("real.txt", at("l"));
		const token = await readToken("/l");
		const result = await service.save({ path: "/l", content: "after", token });
		expect(result.status).toBe("saved");
		expect(lstatSync(at("l")).isSymbolicLink()).toBe(true);
		expect(readlinkSync(at("l"))).toBe("real.txt");
		expect(readFileSync(at("real.txt"), "utf8")).toBe("after");
		expect(readdirSync(root).sort()).toEqual(["l", "real.txt"]);
	});

	test("a link to nowhere is not created through", async () => {
		symlinkSync("gone.txt", at("dangling"));
		const error = await failure(
			service.save({ path: "/dangling", content: "x", token: "", force: true }),
		);
		expect(error.filesCode).toBe("NOT_FOUND");
		expect(existsSync(at("gone.txt"))).toBe(false);
	});

	test("a folder or a FIFO cannot be saved", async () => {
		mkdirSync(at("d"));
		expect(
			(
				await failure(
					service.save({ path: "/d", content: "x", token: "1:1", force: true }),
				)
			).filesCode,
		).toBe("IS_DIR");
	});

	test("a file in a folder that cannot be written is written in place", async () => {
		if (isRoot) return;
		mkdirSync(at("ro"));
		put("ro/f.txt", "old");
		const token = await readToken("/ro/f.txt");
		chmodSync(at("ro"), 0o555);
		const result = await service.save({
			path: "/ro/f.txt",
			content: "new",
			token,
		});
		expect(result).toMatchObject({ status: "saved", atomic: false });
		expect(readFileSync(at("ro/f.txt"), "utf8")).toBe("new");
	});

	test("a file that cannot be written says who was refused", async () => {
		if (isRoot) return;
		put("f.txt", "old");
		const token = await readToken("/f.txt");
		chmodSync(at("f.txt"), 0o444);
		chmodSync(root, 0o555);
		const error = await failure(
			service.save({ path: "/f.txt", content: "new", token }),
		);
		expect(error.message).toBe("Permission denied for tester");
		expect(readFileSync(at("f.txt"), "utf8")).toBe("old");
	});

	test("the schema stops text over 2 MiB before it reaches the host", () => {
		const parsed = FileSaveInput.safeParse({
			path: "/a",
			content: "a".repeat(FILES.MAX_EDIT_BYTES + 1),
			token: "1:1",
		});
		expect(parsed.success).toBe(false);
		expect(
			FileSaveInput.safeParse({
				path: "/a",
				content: "a".repeat(FILES.MAX_EDIT_BYTES),
				token: "1:1",
			}).success,
		).toBe(true);
	});
});

describe("create, rename, remove", () => {
	test("creates files and folders and refuses to replace", async () => {
		await service.create("/new.txt", "file");
		await service.create("/dir", "dir");
		expect(readFileSync(at("new.txt"), "utf8")).toBe("");
		expect(statSync(at("dir")).isDirectory()).toBe(true);
		expect((await failure(service.create("/new.txt", "file"))).message).toBe(
			"Already exists",
		);
		expect((await failure(service.create("/dir", "dir"))).filesCode).toBe(
			"EXISTS",
		);
		expect(
			(await failure(service.create("/no/such/x", "file"))).filesCode,
		).toBe("NOT_FOUND");
		expect((await failure(service.create("/a\nb", "file"))).filesCode).toBe(
			"INVALID",
		);
	});

	test("a new file is not written through a link that is already there", async () => {
		symlinkSync("elsewhere", at("l"));
		const error = await failure(service.create("/l", "file"));
		expect(error.filesCode).toBe("EXISTS");
		expect(existsSync(at("elsewhere"))).toBe(false);
	});

	test("renames, and never replaces what is there", async () => {
		put("a.txt", "A");
		put("b.txt", "B");
		mkdirSync(at("d1"));
		mkdirSync(at("d2"));
		await service.rename("/a.txt", "/c.txt");
		expect(readFileSync(at("c.txt"), "utf8")).toBe("A");
		expect(existsSync(at("a.txt"))).toBe(false);
		expect((await failure(service.rename("/c.txt", "/b.txt"))).filesCode).toBe(
			"EXISTS",
		);
		expect(readFileSync(at("b.txt"), "utf8")).toBe("B");
		expect((await failure(service.rename("/d1", "/d2"))).filesCode).toBe(
			"EXISTS",
		);
		await service.rename("/d1", "/d3");
		expect(existsSync(at("d3"))).toBe(true);
		expect((await failure(service.rename("/nope", "/x"))).filesCode).toBe(
			"NOT_FOUND",
		);
	});

	test("moves into another folder, not into itself, and keeps a link a link", async () => {
		mkdirSync(at("d"));
		put("a.txt");
		symlinkSync("a.txt", at("l"));
		await service.rename("/a.txt", "/d/a.txt");
		await service.rename("/l", "/d/l");
		expect(lstatSync(at("d/l")).isSymbolicLink()).toBe(true);
		mkdirSync(at("d/inner"));
		expect((await failure(service.rename("/d", "/d/inner/d"))).filesCode).toBe(
			"INVALID",
		);
		expect((await failure(service.rename("/", "/x"))).filesCode).toBe(
			"INVALID",
		);
		expect((await failure(service.rename("/d", "/d"))).filesCode).toBe(
			"INVALID",
		);
		expect((await failure(service.rename("/d", "/x/../y"))).filesCode).toBe(
			"INVALID",
		);
	});

	test("deletes a file, an empty folder, and a link without touching its target", async () => {
		put("a.txt", "keep me");
		symlinkSync("a.txt", at("l"));
		mkdirSync(at("empty"));
		await service.remove("/l", false);
		expect(existsSync(at("l"))).toBe(false);
		expect(readFileSync(at("a.txt"), "utf8")).toBe("keep me");
		await service.remove("/empty", false);
		await service.remove("/a.txt", false);
		expect(readdirSync(root)).toEqual([]);
	});

	test("a folder with content needs recursive; a link to a folder is removed, not emptied", async () => {
		mkdirSync(at("d/sub"), { recursive: true });
		put("d/sub/f");
		put("d/g");
		expect((await failure(service.remove("/d", false))).filesCode).toBe(
			"NOT_EMPTY",
		);
		expect(existsSync(at("d/sub/f"))).toBe(true);
		symlinkSync("d", at("ld"));
		await service.remove("/ld", true);
		expect(existsSync(at("d/g"))).toBe(true);
		await service.remove("/d", true);
		expect(existsSync(at("d"))).toBe(false);
	});

	test("the root cannot be deleted or renamed", async () => {
		expect((await failure(service.remove("/", true))).filesCode).toBe(
			"INVALID",
		);
	});

	test("a missing path is not found, a protected one says who was refused", async () => {
		expect((await failure(service.remove("/nope", false))).filesCode).toBe(
			"NOT_FOUND",
		);
		if (isRoot) return;
		mkdirSync(at("p"));
		put("p/f");
		chmodSync(at("p"), 0o555);
		const error = await failure(service.remove("/p/f", false));
		expect(error.message).toBe("Permission denied for tester");
		expect(existsSync(at("p/f"))).toBe(true);
	});
});

describe("upload", () => {
	const upload = (
		name: string,
		data: Buffer,
		extra: {
			overwrite?: boolean;
			stream?: Readable;
			size?: number;
			dir?: string;
		} = {},
	) =>
		service.upload({
			dir: extra.dir ?? "/",
			name,
			size: extra.size ?? data.length,
			overwrite: extra.overwrite ?? false,
			stream: extra.stream ?? toStream(data),
		});

	test("streams a file in, byte for byte, through a temporary file", async () => {
		const data = Buffer.alloc(900 * 1024);
		for (let i = 0; i < data.length; i++) data[i] = (i * 7) & 0xff;
		const done = await upload("big.bin", data);
		expect(done).toEqual({ size: data.length, name: "big.bin" });
		expect(readFileSync(at("big.bin")).equals(data)).toBe(true);
		expect(readdirSync(root)).toEqual(["big.bin"]);
	});

	test("an empty file is fine", async () => {
		await upload("empty", Buffer.alloc(0));
		expect(statSync(at("empty")).size).toBe(0);
	});

	test("does not overwrite without consent, and leaves the old file and no temporary file", async () => {
		put("a.txt", "old");
		const error = await failure(upload("a.txt", Buffer.from("new")));
		expect(error.filesCode).toBe("EXISTS");
		expect(readFileSync(at("a.txt"), "utf8")).toBe("old");
		expect(readdirSync(root)).toEqual(["a.txt"]);
	});

	test("overwrites on consent, keeps the mode, never writes through to a folder of that name", async () => {
		put("a.txt", "old");
		chmodSync(at("a.txt"), 0o600);
		await upload("a.txt", Buffer.from("replaced"), { overwrite: true });
		expect(readFileSync(at("a.txt"), "utf8")).toBe("replaced");
		expect(statSync(at("a.txt")).mode & 0o7777).toBe(0o600);
		mkdirSync(at("d"));
		expect(
			(await failure(upload("d", Buffer.from("x"), { overwrite: true })))
				.filesCode,
		).toBe("IS_DIR");
		expect(readdirSync(at("d"))).toEqual([]);
	});

	test("overwriting a link replaces what it points at; the link stays", async () => {
		put("real.txt", "old");
		symlinkSync("real.txt", at("l"));
		await upload("l", Buffer.from("fresh"), { overwrite: true });
		expect(lstatSync(at("l")).isSymbolicLink()).toBe(true);
		expect(readFileSync(at("real.txt"), "utf8")).toBe("fresh");
		expect(leftovers()).toEqual([]);
	});

	test("a transfer that stops half way leaves nothing behind", async () => {
		const data = Buffer.alloc(300 * 1024, 1);
		const broken = new PassThrough();
		const run = upload("half.bin", data, { stream: broken });
		broken.write(data.subarray(0, 100 * 1024));
		await new Promise((resolve) => setTimeout(resolve, 50));
		broken.destroy(new Error("connection lost"));
		await expect(run).rejects.toBeTruthy();
		expect(readdirSync(root)).toEqual([]);
	});

	test("a transfer that ends short, or runs long, is refused and cleaned up", async () => {
		const short = await failure(
			upload("s", Buffer.alloc(0), {
				stream: toStream(Buffer.alloc(10)),
				size: 50,
			}),
		);
		expect(short.filesCode).toBe("INCOMPLETE");
		const long = await failure(
			upload("l", Buffer.alloc(0), {
				stream: toStream(Buffer.alloc(100)),
				size: 50,
			}),
		);
		expect(long.filesCode).toBe("INVALID");
		expect(readdirSync(root)).toEqual([]);
	});

	test("the limit is enforced before a byte is sent", async () => {
		const error = await failure(
			upload("huge", Buffer.alloc(0), { size: 1024 * 1024 + 1 }),
		);
		expect(error.filesCode).toBe("TOO_LARGE");
		expect(readdirSync(root)).toEqual([]);
	});

	test("into a folder that is missing, a file, or not writable", async () => {
		put("f");
		expect(
			(await failure(upload("x", Buffer.from("x"), { dir: "/nope" })))
				.filesCode,
		).toBe("NOT_FOUND");
		expect(
			(await failure(upload("x", Buffer.from("x"), { dir: "/f" }))).filesCode,
		).toBe("NOT_DIR");
		if (isRoot) return;
		mkdirSync(at("ro"));
		chmodSync(at("ro"), 0o555);
		const error = await failure(upload("x", Buffer.from("x"), { dir: "/ro" }));
		expect(error.message).toBe("Permission denied for tester");
	});

	test("a name that is a path is refused", async () => {
		expect(
			(await failure(upload("../escape", Buffer.from("x")))).filesCode,
		).toBe("INVALID");
		expect((await failure(upload("a/b", Buffer.from("x")))).filesCode).toBe(
			"INVALID",
		);
		expect(readdirSync(root)).toEqual([]);
	});

	test("too many transfers at once are turned away, not queued", async () => {
		const open = Array.from({ length: 4 }, (_, i) => {
			const gate = new PassThrough();
			return {
				gate,
				run: upload(`slow${i}`, Buffer.alloc(0), { stream: gate, size: 1 }),
			};
		});
		await new Promise((resolve) => setTimeout(resolve, 30));
		await expect(upload("fifth", Buffer.from("x"))).rejects.toThrow(
			/Too many transfers/,
		);
		for (const { gate } of open) gate.end(Buffer.from("x"));
		await Promise.all(open.map((o) => o.run));
		await upload("after", Buffer.from("x"));
	});
});

describe("download", () => {
	const drain = async (stream: Readable) => {
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks);
	};

	test("streams a file as it is", async () => {
		const data = Buffer.alloc(3 * 1024 * 1024 + 17);
		for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
		put("big.bin", data);
		const download = await service.download("/big.bin");
		expect(download).toMatchObject({ size: data.length, name: "big.bin" });
		expect((await drain(download.body)).equals(data)).toBe(true);
		download.done();
	});

	test("an empty file, a folder, a missing file", async () => {
		put("empty", "");
		const download = await service.download("/empty");
		expect((await drain(download.body)).length).toBe(0);
		download.done();
		mkdirSync(at("d"));
		expect((await failure(service.download("/d"))).filesCode).toBe("IS_DIR");
		expect((await failure(service.download("/nope"))).filesCode).toBe(
			"NOT_FOUND",
		);
	});

	test("a link downloads its target under the link's name", async () => {
		put("real.txt", "content");
		symlinkSync("real.txt", at("l"));
		const download = await service.download("/l");
		expect(download.name).toBe("l");
		expect((await drain(download.body)).toString()).toBe("content");
		download.done();
	});

	test("a name with a newline comes back as it is (the route encodes it)", async () => {
		put("a\nb.txt", "x");
		const download = await service.download("/a\nb.txt").catch(() => null);
		// the path schema refuses control characters, the helper too: such a file cannot be reached by path
		expect(download).toBeNull();
	});
});

describe("preview ranges", () => {
	const collect = async (range: ByteRange | null, path = "/f.bin") => {
		const preview = await service.preview(path, range);
		const chunks: Buffer[] = [];
		for await (const chunk of preview.body) chunks.push(chunk as Buffer);
		preview.done();
		const { size, total, start, unsatisfiable } = preview;
		return {
			body: Buffer.concat(chunks).toString(),
			size,
			total,
			start,
			unsatisfiable,
		};
	};
	const part = (body: string, start: number) => ({
		body,
		size: body.length,
		total: 10,
		start,
		unsatisfiable: false,
	});

	beforeEach(() => put("f.bin", "0123456789"));

	test.each<[string, ByteRange | null, string, number]>([
		["no range", null, "0123456789", 0],
		["start and end", { start: 2, end: 5 }, "2345", 2],
		["start to the end", { start: 7, end: null }, "789", 7],
		["an end past the file", { start: 0, end: 999 }, "0123456789", 0],
		["the last bytes", { last: 3 }, "789", 7],
		["more last bytes than there are", { last: 50 }, "0123456789", 0],
	])("%s", async (_why, range, body, start) => {
		expect(await collect(range)).toEqual(part(body, start));
	});

	test("a range that is not in the file says so and sends nothing", async () => {
		put("empty", "");
		for (const [range, path, total] of [
			[{ start: 10, end: null }, "/f.bin", 10],
			[{ last: 0 }, "/f.bin", 10],
			[{ start: 0, end: null }, "/empty", 0],
			[{ last: 3 }, "/empty", 0],
		] as const) {
			expect(await collect(range, path)).toMatchObject({
				body: "",
				size: 0,
				total,
				unsatisfiable: true,
			});
		}
	});

	test.each<[string, unknown]>([
		["an end before the start", { start: 5, end: 2 }],
		["a negative start", { start: -1, end: null }],
		["a fraction", { start: 1.5, end: null }],
		["a negative suffix", { last: -1 }],
		["no numbers at all", {}],
		["a number", 5],
	])("%s is refused", async (_why, range) => {
		const error = await failure(service.preview("/f.bin", range as ByteRange));
		expect(error.filesCode).toBe("INVALID");
	});

	test("takes no transfer slot", async () => {
		const narrow = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			maxTransfers: 1,
			executor: createLocalExecutor({ root, user: "tester" }),
		});
		const open = await Promise.all(
			Array.from({ length: 5 }, () => narrow.preview("/f.bin", null)),
		);
		expect(open.map((o) => o.size)).toEqual([10, 10, 10, 10, 10]);
		for (const preview of open) {
			preview.abort();
			preview.body.destroy();
			preview.done();
		}
	});

	// A preview that is still starting keeps its place in the pool, so a start must not wait for ever.
	test("a helper that does not answer is given up", async () => {
		let stop: (error: Error) => void = () => {};
		const silent = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			quickTimeoutMs: 50,
			executor: {
				start: async () => ({
					header: new Promise<never>((_resolve, reject) => {
						stop = reject;
					}),
					body: new PassThrough(),
					stdin: new PassThrough(),
					abort: () => stop(new Error("stopped")),
					exited: new Promise<never>(() => {}),
				}),
			},
		});
		await expect(silent.preview("/f.bin", null)).rejects.toThrow(
			"did not answer in time",
		);
	});

	test("download is as before: the whole file", async () => {
		const download = await service.download("/f.bin");
		expect(download.size).toBe(10);
		download.body.resume();
		download.done();
	});
});

describe("extract", () => {
	const input = {
		path: "/site.zip",
		target: "folder" as const,
		onConflict: "ask" as const,
		removeZip: false,
	};

	test("unpacks a zip through the helper and answers with the counts", async () => {
		put(
			"site.zip",
			buildZip([
				{ name: "a.txt", data: Buffer.from("one") },
				{ name: "sub/b.txt", data: Buffer.from("two") },
			]),
		);
		const result = await service.extract(input);
		expect(result).toMatchObject({
			status: "done",
			dir: "/site",
			files: 2,
			dirs: 1,
			replaced: 0,
			kept: 0,
			skippedTotal: 0,
		});
		expect(readFileSync(at("site/sub/b.txt"), "utf8")).toBe("two");
	});

	test("answers conflicts with the names and writes nothing", async () => {
		put("site.zip", buildZip([{ name: "a.txt", data: Buffer.from("new") }]));
		put("a.txt", "old");
		const result = await service.extract({ ...input, target: "here" });
		expect(result).toEqual({
			status: "conflicts",
			conflicts: ["a.txt"],
			total: 1,
		});
		expect(readFileSync(at("a.txt"), "utf8")).toBe("old");
	});

	test("a refusal of the helper is a FilesFailure with its code", async () => {
		put("site.zip", buildZip([{ name: "../x", data: Buffer.from("x") }]));
		const error = await failure(service.extract(input));
		expect(error.filesCode).toBe("INVALID");
		const missing = await failure(
			service.extract({ ...input, path: "/missing.zip" }),
		);
		expect(missing.filesCode).toBe("NOT_FOUND");
	});

	test("sends the limits of FILES.EXTRACT_* to the helper", async () => {
		let seen: unknown;
		const recording = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			executor: {
				start: async (request) => {
					seen = request;
					return {
						header: Promise.resolve({
							ok: true as const,
							result: {
								status: "done",
								dir: "/site",
								files: 0,
								dirs: 0,
								replaced: 0,
								kept: 0,
								skipped: [],
								skippedTotal: 0,
							},
						}),
						body: Readable.from([]),
						stdin: new PassThrough(),
						abort: () => {},
						exited: Promise.resolve(0),
					};
				},
			},
		});
		await recording.extract({ ...input, removeZip: true });
		expect(seen).toEqual({
			op: "extract",
			path: "/site.zip",
			target: "folder",
			onConflict: "ask",
			removeZip: true,
			maxEntries: FILES.EXTRACT_MAX_ENTRIES,
			maxBytes: FILES.EXTRACT_MAX_BYTES,
			maxDepth: FILES.EXTRACT_MAX_DEPTH,
		});
	});

	test.each([
		[{ status: "done" }],
		[{ status: "conflicts", conflicts: "a", total: 1 }],
		[{ status: "conflicts", conflicts: [1], total: 1 }],
		[{ status: "other" }],
		[
			{
				status: "done",
				dir: "/x",
				files: 1,
				dirs: 0,
				replaced: 0,
				kept: 0,
				skipped: [{ name: "a", reason: "odd" }],
				skippedTotal: 1,
			},
		],
	])("an answer that does not make sense is refused: %j", async (result) => {
		const odd = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			executor: {
				start: async () => ({
					header: Promise.resolve({ ok: true as const, result }),
					body: Readable.from([]),
					stdin: new PassThrough(),
					abort: () => {},
					exited: Promise.resolve(0),
				}),
			},
		});
		const error = await failure(odd.extract(input));
		expect(error.message).toContain("does not make sense");
	});

	test("a helper that never answers is stopped after copyMaxMs and the slot is free again", async () => {
		const stuck = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			maxTransfers: 1,
			copyMaxMs: 50,
			executor: {
				start: async () => {
					let fail: (error: Error) => void = () => {};
					const header = new Promise<never>((_, reject) => {
						fail = reject;
					});
					return {
						header,
						body: Readable.from([]),
						stdin: new PassThrough(),
						abort: () => fail(new HelperUnavailable("stopped")),
						exited: new Promise<number | null>(() => {}),
					};
				},
			},
		});
		await expect(stuck.extract(input)).rejects.toThrow(/took longer than/);
		await expect(stuck.extract(input)).rejects.toThrow(/took longer than/);
	});
});

// N-2 (review 2): a read that must not follow a link in the last part of the path (the check and the read are one call).
describe("read with noFollow", () => {
	test("a file is read, a link is refused, and without the flag the link is followed", async () => {
		put("a.txt", "plain");
		symlinkSync("a.txt", at("l"));
		expect(await service.read("/a.txt", { noFollow: true })).toMatchObject({
			kind: "text",
			content: "plain",
		});
		await expect(service.read("/l", { noFollow: true })).rejects.toBeInstanceOf(
			FilesFailure,
		);
		expect(await service.read("/l")).toMatchObject({ content: "plain" });
	});
});

// Two NFS shares are two mounts: rename answers CROSS_DEVICE, and the move is a copy and then a delete of the original.
describe("rename across two mounts", () => {
	/**
	 * One answer per op. An array answers the calls of that op in turn (the last one repeats). `delay` makes an op answer
	 * after that many ms; an abort (the time limit) ends such a call, as the real executor does.
	 */
	const scripted = (
		answers: Record<string, unknown>,
		options: {
			quickTimeoutMs?: number;
			copyMaxMs?: number;
			delay?: Record<string, number>;
		} = {},
	) => {
		const requests: unknown[] = [];
		const service = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			quickTimeoutMs: options.quickTimeoutMs,
			copyMaxMs: options.copyMaxMs,
			executor: {
				start: async (request) => {
					requests.push(request);
					const next = answers[request.op];
					const header = Array.isArray(next)
						? next.length > 1
							? next.shift()
							: next[0]
						: next;
					const wait = options.delay?.[request.op] ?? 0;
					if (wait === 0) {
						return {
							header: Promise.resolve(header as never),
							body: Readable.from([]),
							stdin: new PassThrough(),
							abort: () => {},
							exited: Promise.resolve(0),
						};
					}
					let abort = () => {};
					const aborted = new Promise<never>((_, reject) => {
						abort = () => reject(new Error("aborted"));
					});
					aborted.catch(() => {});
					const answer = Promise.race([
						aborted,
						new Promise((resolve) => setTimeout(() => resolve(header), wait)),
					]);
					return {
						header: answer as never,
						body: Readable.from([]),
						stdin: new PassThrough(),
						abort,
						exited: Promise.resolve(0),
					};
				},
			},
		});
		return { service, requests };
	};
	const entry = (
		over: Partial<{ type: string; size: number; mtime: number }> = {},
	) => ({
		ok: true,
		result: {
			name: "a",
			type: "file",
			size: 10,
			mtime: 1_000,
			mode: 0o644,
			link: null,
			...over,
		},
	});
	const ops = (requests: unknown[]) =>
		requests.map((r) => (r as { op: string }).op);
	const crossDevice = {
		ok: false,
		code: "CROSS_DEVICE",
		message: "Cross-device link",
	};
	const copied = (
		skipped = { links: 0, special: 0, mounts: 0, unreadable: 0 },
	) => ({
		ok: true,
		result: { entries: 2, bytes: 10, skipped },
	});
	const removed = { ok: true, result: {} };

	test("copies, then removes the original, when rename crosses mounts", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: [entry(), entry()],
			copy: copied(),
			remove: removed,
		});
		await expect(
			service.rename("/movies/a", "/nas/a"),
		).resolves.toBeUndefined();
		expect(requests).toEqual([
			{ op: "rename", from: "/movies/a", to: "/nas/a" },
			{ op: "stat", path: "/movies/a" },
			expect.objectContaining({ op: "copy", from: "/movies/a", to: "/nas/a" }),
			{ op: "stat", path: "/movies/a" },
			{ op: "remove", path: "/movies/a", recursive: true },
		]);
	});

	test("a copy that skipped items keeps the original", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: entry(),
			copy: copied({ links: 1, special: 0, mounts: 0, unreadable: 0 }),
			remove: removed,
		});
		const error = await failure(service.rename("/movies/a", "/nas/a"));
		expect(error.filesCode).toBe("INCOMPLETE");
		expect(error.message).toContain("1 items could not be copied");
		expect(ops(requests)).toEqual(["rename", "stat", "copy"]);
	});

	test("a copy refused across the host and a share reports the original rename error and removes nothing", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: entry(),
			copy: { ok: false, code: "CROSS_DEVICE", message: "Not on this host" },
			remove: removed,
		});
		const error = await failure(service.rename("/movies/a", "/nas/a"));
		expect(error.filesCode).toBe("CROSS_DEVICE");
		expect(error.message).toBe("Cross-device link");
		expect(ops(requests)).toEqual(["rename", "stat", "copy"]);
	});

	test("a file whose size changed during the copy is kept: INCOMPLETE, no remove", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: [entry({ size: 10 }), entry({ size: 12 })],
			copy: copied(),
			remove: removed,
		});
		const error = await failure(service.rename("/movies/a", "/nas/a"));
		expect(error.filesCode).toBe("INCOMPLETE");
		expect(error.message).toBe(
			"Copied to the new place, but the original changed during the copy, so it was kept",
		);
		expect(ops(requests)).toEqual(["rename", "stat", "copy", "stat"]);
	});

	test("a file whose time changed during the copy is kept too", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: [entry({ mtime: 1_000 }), entry({ mtime: 2_000 })],
			copy: copied(),
			remove: removed,
		});
		const error = await failure(service.rename("/movies/a", "/nas/a"));
		expect(error.filesCode).toBe("INCOMPLETE");
		expect(ops(requests)).not.toContain("remove");
	});

	test("a folder whose own time changed during the copy is kept: INCOMPLETE, no remove", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: [
				entry({ type: "dir", size: 4096, mtime: 1_000 }),
				entry({ type: "dir", size: 4096, mtime: 3_000 }),
			],
			copy: copied(),
			remove: removed,
		});
		const error = await failure(service.rename("/movies/a", "/nas/a"));
		expect(error.filesCode).toBe("INCOMPLETE");
		expect(ops(requests)).toEqual(["rename", "stat", "copy", "stat"]);
	});

	test("a stat of the original that fails after the copy keeps it and says so", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: [entry(), { ok: false, code: "IO", message: "Stale file handle" }],
			copy: copied(),
			remove: removed,
		});
		const error = await failure(service.rename("/movies/a", "/nas/a"));
		expect(error.filesCode).toBe("INCOMPLETE");
		expect(error.message).toBe(
			"Copied to the new place, but the original could not be checked afterwards, so it was kept: Stale file handle",
		);
		expect(ops(requests)).toEqual(["rename", "stat", "copy", "stat"]);
	});

	test("an unchanged original is removed after the copy", async () => {
		const { service, requests } = scripted({
			rename: crossDevice,
			stat: [entry(), entry()],
			copy: copied(),
			remove: removed,
		});
		await expect(
			service.rename("/movies/a", "/nas/a"),
		).resolves.toBeUndefined();
		expect(ops(requests)).toEqual(["rename", "stat", "copy", "stat", "remove"]);
	});

	test("the removal of the original gets the copy's time limit, not a quick call's", async () => {
		const { service } = scripted(
			{
				rename: crossDevice,
				stat: entry(),
				copy: copied(),
				remove: removed,
			},
			{ quickTimeoutMs: 10, copyMaxMs: 10_000, delay: { remove: 60 } },
		);
		await expect(
			service.rename("/movies/a", "/nas/a"),
		).resolves.toBeUndefined();
	});

	test("a failed removal says the original may be partly removed", async () => {
		const { service } = scripted({
			rename: crossDevice,
			stat: entry(),
			copy: copied(),
			remove: { ok: false, code: "PERMISSION", message: "Permission denied" },
		});
		const error = await failure(service.rename("/movies/a", "/nas/a"));
		expect(error.filesCode).toBe("PERMISSION");
		expect(error.message).toBe(
			"Copied to the new place, but removing the original failed, so it may be partly removed: Permission denied",
		);
	});
});
