import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { request, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DropError } from "../errors.js";
import { MAX_COMPONENT_BYTES, MAX_PATH_BYTES } from "./protocol.js";
import { type FilesRig, piecesOf, startFiles } from "./test-support.js";

let rig: FilesRig;
beforeEach(async () => {
	rig = await startFiles();
});
afterEach(() => rig.close());

const bytes = (n: number, seed = 1) =>
	Uint8Array.from({ length: n }, (_, i) => (i * 7 + seed) & 0xff);

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk));
	return Buffer.concat(chunks);
}

/** A raw request, for what the client never sends. */
function raw(
	method: string,
	path: string,
	body?: string,
): Promise<{ status: number; text: string }> {
	return new Promise((resolve, reject) => {
		const req = request(
			{ socketPath: rig.socket, method, path, agent: false },
			(res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () =>
					resolve({
						status: res.statusCode ?? 0,
						text: Buffer.concat(chunks).toString("utf8"),
					}),
				);
			},
		);
		req.on("error", reject);
		req.end(body);
	});
}

describe("health", () => {
	test("reports dev:ino of both folders", async () => {
		const health = await rig.client.health();
		const root = statSync(rig.root);
		const staging = statSync(rig.staging);
		expect(health).toEqual({
			ok: true,
			root: `${root.dev}:${root.ino}`,
			staging: `${staging.dev}:${staging.ino}`,
		});
	});
});

describe("stat and list", () => {
	test("tell files, folders, links and special files apart", async () => {
		writeFileSync(join(rig.root, "f"), "12345");
		mkdirSync(join(rig.root, "d"));
		symlinkSync(join(rig.root, "f"), join(rig.root, "l"));
		execFileSync("mkfifo", [join(rig.root, "p")]);
		expect(await rig.client.stat("root", "f")).toMatchObject({
			type: "file",
			size: 5,
		});
		expect(await rig.client.stat("root", "d")).toMatchObject({ type: "dir" });
		expect(await rig.client.stat("root", "l")).toMatchObject({
			type: "symlink",
		});
		expect(await rig.client.stat("root", "p")).toMatchObject({ type: "other" });
		expect(await rig.client.stat("root", "")).toMatchObject({ type: "dir" });
		const listed = await rig.client.list("root", "");
		expect(listed.map((e) => [e.name, e.type]).sort()).toEqual([
			["d", "dir"],
			["f", "file"],
			["l", "symlink"],
			["p", "other"],
		]);
	});

	test("a missing path is not-found, statOrNone and exists say so without throwing", async () => {
		await expect(rig.client.stat("root", "nope")).rejects.toMatchObject({
			reason: "not-found",
		});
		expect(await rig.client.statOrNone("root", "nope/deeper")).toBeUndefined();
		expect(await rig.client.exists("root", "nope")).toBe(false);
	});

	test("the two trees are separate", async () => {
		writeFileSync(join(rig.staging, "only-staging"), "x");
		expect(await rig.client.exists("staging", "only-staging")).toBe(true);
		expect(await rig.client.exists("root", "only-staging")).toBe(false);
	});
});

describe("mkdir", () => {
	test("makes a folder 0700 and refuses one that exists", async () => {
		await rig.client.mkdir("root", "a");
		expect(statSync(join(rig.root, "a")).mode & 0o777).toBe(0o700);
		await expect(rig.client.mkdir("root", "a")).rejects.toMatchObject({
			reason: "incomplete",
		});
	});

	test("without parents the folder above must be there", async () => {
		await expect(rig.client.mkdir("root", "x/y")).rejects.toMatchObject({
			reason: "not-found",
		});
	});

	test("parents makes every folder, and is fine when they exist", async () => {
		await rig.client.mkdir("root", "x/y/z", { parents: true });
		await rig.client.mkdir("root", "x/y/z", { parents: true });
		expect(statSync(join(rig.root, "x/y/z")).isDirectory()).toBe(true);
	});

	test("parents refuses a file or a link where a folder should be", async () => {
		writeFileSync(join(rig.root, "file"), "x");
		await expect(
			rig.client.mkdir("root", "file/sub", { parents: true }),
		).rejects.toMatchObject({ reason: "forbidden" });
		mkdirSync(join(rig.dir, "outside"));
		symlinkSync(join(rig.dir, "outside"), join(rig.root, "link"));
		await expect(
			rig.client.mkdir("root", "link/sub", { parents: true }),
		).rejects.toMatchObject({ reason: "forbidden" });
		expect(readdirSync(join(rig.dir, "outside"))).toEqual([]);
	});
});

describe("write", () => {
	test("creates a new file 0600 from a streamed body, and never replaces one", async () => {
		const data = bytes(300_000);
		const reply = await rig.client.write("root", "f.bin", piecesOf(data));
		expect(reply.written).toBe(300_000);
		expect(Buffer.compare(readFileSync(join(rig.root, "f.bin")), data)).toBe(0);
		expect(statSync(join(rig.root, "f.bin")).mode & 0o777).toBe(0o600);
		await expect(
			rig.client.write("root", "f.bin", Buffer.from("again")),
		).rejects.toMatchObject({ reason: "incomplete" });
		expect(readFileSync(join(rig.root, "f.bin")).length).toBe(300_000);
	});

	test("parents makes the folders above the file", async () => {
		await rig.client.write("staging", "u/files/a/b.txt", Buffer.from("hi"), {
			parents: true,
		});
		expect(readFileSync(join(rig.staging, "u/files/a/b.txt"), "utf8")).toBe(
			"hi",
		);
		await expect(
			rig.client.write("staging", "v/files/x", Buffer.from("x")),
		).rejects.toMatchObject({ reason: "not-found" });
	});

	test("an offset continues a file from that position, and truncate cuts it back first", async () => {
		await rig.client.write("root", "c", Buffer.from("AAAA"), { offset: 0 });
		await rig.client.write("root", "c", Buffer.from("BB"), { offset: 4 });
		expect(readFileSync(join(rig.root, "c"), "utf8")).toBe("AAAABB");
		await rig.client.write("root", "c", Buffer.from("C"), {
			offset: 2,
			truncate: true,
		});
		expect(readFileSync(join(rig.root, "c"), "utf8")).toBe("AAC");
	});

	test("a link in the file's place is never written through", async () => {
		const victim = join(rig.dir, "victim");
		writeFileSync(victim, "keep");
		symlinkSync(victim, join(rig.root, "f"));
		await expect(
			rig.client.write("root", "f", Buffer.from("x")),
		).rejects.toBeInstanceOf(DropError);
		await expect(
			rig.client.write("root", "f", Buffer.from("x"), { offset: 0 }),
		).rejects.toMatchObject({ reason: "forbidden" });
		expect(readFileSync(victim, "utf8")).toBe("keep");
	});
});

describe("writeSlots", () => {
	const slots = [
		{ path: "a.txt", size: 5, start: 0 },
		{ path: "sub/b.txt", size: 7, start: 5 },
		{ path: "empty", size: 0, start: 12 },
		{ path: "sub/deep/c.txt", size: 3, start: 12 },
	];

	test("spreads the bytes over the files in order, making their folders", async () => {
		await rig.client.mkdir("staging", "u");
		const body = Buffer.from("HELLOWORLD!!xyz");
		const reply = await rig.client.writeSlots(
			"staging",
			"u/files",
			0,
			slots,
			piecesOf(body, 4),
		);
		expect(reply.written).toBe(15);
		const at = (p: string) =>
			readFileSync(join(rig.staging, "u/files", p), "utf8");
		expect(at("a.txt")).toBe("HELLO");
		expect(at("sub/b.txt")).toBe("WORLD!!");
		expect(at("sub/deep/c.txt")).toBe("xyz");
		expect(existsSync(join(rig.staging, "u/files/empty"))).toBe(false);
		expect(statSync(join(rig.staging, "u/files/a.txt")).mode & 0o777).toBe(
			0o600,
		);
	});

	test("a later chunk continues in the middle of a file", async () => {
		await rig.client.mkdir("staging", "u");
		await rig.client.writeSlots(
			"staging",
			"u/files",
			0,
			slots,
			piecesOf(Buffer.from("HELLOWOR")),
		);
		await rig.client.writeSlots(
			"staging",
			"u/files",
			8,
			slots.slice(1),
			piecesOf(Buffer.from("LD!!xyz")),
		);
		expect(readFileSync(join(rig.staging, "u/files/sub/b.txt"), "utf8")).toBe(
			"WORLD!!",
		);
		expect(
			readFileSync(join(rig.staging, "u/files/sub/deep/c.txt"), "utf8"),
		).toBe("xyz");
	});

	test("more bytes than the files hold is refused as too large", async () => {
		await rig.client.mkdir("staging", "u");
		await expect(
			rig.client.writeSlots(
				"staging",
				"u/files",
				0,
				slots,
				piecesOf(Buffer.from("0123456789012345678")),
			),
		).rejects.toMatchObject({ reason: "too-large" });
	});

	test("a body that ends early is fine (the caller counts what arrived)", async () => {
		await rig.client.mkdir("staging", "u");
		const reply = await rig.client.writeSlots(
			"staging",
			"u/files",
			0,
			slots,
			piecesOf(Buffer.from("HEL")),
		);
		expect(reply.written).toBe(3);
	});

	test("a source that fails ends the request with that error", async () => {
		await rig.client.mkdir("staging", "u");
		const failing = (async function* () {
			yield Buffer.from("HE");
			throw new DropError("checksum", "boom");
		})();
		await expect(
			rig.client.writeSlots("staging", "u/files", 0, slots, failing),
		).rejects.toMatchObject({ reason: "checksum" });
	});
});

describe("trim and verify", () => {
	test("trim removes files at 0, truncates longer ones, ignores missing ones", async () => {
		mkdirSync(join(rig.staging, "u/files/sub"), { recursive: true });
		writeFileSync(join(rig.staging, "u/files/a"), "0123456789");
		writeFileSync(join(rig.staging, "u/files/sub/b"), "bbb");
		await rig.client.trim("staging", "u/files", [
			{ path: "a", size: 4 },
			{ path: "sub/b", size: 0 },
			{ path: "missing", size: 0 },
			{ path: "nodir/x", size: 2 },
		]);
		expect(readFileSync(join(rig.staging, "u/files/a"), "utf8")).toBe("0123");
		expect(existsSync(join(rig.staging, "u/files/sub/b"))).toBe(false);
	});

	test("verify says ok, names the first wrong file, and makes missing empty files", async () => {
		mkdirSync(join(rig.staging, "u/files"), { recursive: true });
		writeFileSync(join(rig.staging, "u/files/a"), "abc");
		expect(
			await rig.client.verify("staging", "u/files", [
				{ path: "a", size: 3 },
				{ path: "new/empty", size: 0 },
			]),
		).toEqual({ ok: true });
		expect(statSync(join(rig.staging, "u/files/new/empty")).size).toBe(0);
		expect(
			await rig.client.verify("staging", "u/files", [{ path: "a", size: 4 }]),
		).toEqual({ ok: false, path: "a" });
		expect(
			await rig.client.verify("staging", "u/files", [
				{ path: "gone", size: 1 },
			]),
		).toEqual({ ok: false, path: "gone" });
	});
});

describe("read", () => {
	test("streams a file with its size, whole or by range", async () => {
		const data = Buffer.from(bytes(200_000));
		writeFileSync(join(rig.root, "big"), data);
		const whole = await rig.client.read("root", "big");
		expect(whole.size).toBe(200_000);
		expect(Buffer.compare(await readAll(whole.stream), data)).toBe(0);
		const part = await rig.client.read("root", "big", { start: 10, end: 19 });
		expect(part.size).toBe(200_000);
		expect(
			Buffer.compare(await readAll(part.stream), data.subarray(10, 20)),
		).toBe(0);
		const head = await rig.client.read("root", "big", { start: 0, end: 15 });
		expect((await readAll(head.stream)).length).toBe(16);
		const past = await rig.client.read("root", "big", { start: 999_999 });
		expect((await readAll(past.stream)).length).toBe(0);
	});

	test("an empty file reads as nothing", async () => {
		writeFileSync(join(rig.root, "e"), "");
		const empty = await rig.client.read("root", "e");
		expect(empty.size).toBe(0);
		expect((await readAll(empty.stream)).length).toBe(0);
	});

	test("a folder, a link and a missing file are refused", async () => {
		mkdirSync(join(rig.root, "d"));
		writeFileSync(join(rig.dir, "secret"), "s");
		symlinkSync(join(rig.dir, "secret"), join(rig.root, "l"));
		await expect(rig.client.read("root", "d")).rejects.toMatchObject({
			reason: "forbidden",
		});
		await expect(rig.client.read("root", "l")).rejects.toMatchObject({
			reason: "forbidden",
		});
		await expect(rig.client.read("root", "nope")).rejects.toMatchObject({
			reason: "not-found",
		});
	});
});

describe("rename", () => {
	test("moves within a tree and never over something that is there", async () => {
		writeFileSync(join(rig.root, "a"), "A");
		writeFileSync(join(rig.root, "b"), "B");
		await expect(rig.client.rename("root", "a", "b")).rejects.toMatchObject({
			reason: "incomplete",
		});
		await rig.client.rename("root", "a", "c");
		expect(readFileSync(join(rig.root, "c"), "utf8")).toBe("A");
		expect(readFileSync(join(rig.root, "b"), "utf8")).toBe("B");
		expect(existsSync(join(rig.root, "a"))).toBe(false);
	});
});

describe("copyTree", () => {
	test("copies a staged folder into the root, files 0600 and folders 0700, and leaves the staged copy", async () => {
		mkdirSync(join(rig.staging, "u/sub"), { recursive: true });
		writeFileSync(join(rig.staging, "u/a.txt"), "alpha");
		writeFileSync(join(rig.staging, "u/sub/b.txt"), "beta");
		await rig.client.mkdir("root", "items");
		const reply = await rig.client.copyTree("u", "items/one");
		expect(reply).toEqual({ files: 2, bytes: 9, skipped: 0 });
		expect(readFileSync(join(rig.root, "items/one/a.txt"), "utf8")).toBe(
			"alpha",
		);
		expect(readFileSync(join(rig.root, "items/one/sub/b.txt"), "utf8")).toBe(
			"beta",
		);
		expect(statSync(join(rig.root, "items/one/a.txt")).mode & 0o777).toBe(
			0o600,
		);
		expect(statSync(join(rig.root, "items/one/sub")).mode & 0o777).toBe(0o700);
		expect(readFileSync(join(rig.staging, "u/a.txt"), "utf8")).toBe("alpha");
	});

	test("a single staged file is copied as a file", async () => {
		writeFileSync(join(rig.staging, "one.bin"), Buffer.from(bytes(3_000_000)));
		await rig.client.copyTree("one.bin", "copy.bin");
		expect(readFileSync(join(rig.root, "copy.bin")).length).toBe(3_000_000);
	});

	test("links and special files in the staged tree are left out, never followed", async () => {
		const victim = join(rig.dir, "victim.txt");
		writeFileSync(victim, "do not copy");
		mkdirSync(join(rig.staging, "u"));
		writeFileSync(join(rig.staging, "u/a.txt"), "hello");
		symlinkSync(victim, join(rig.staging, "u/evil"));
		execFileSync("mkfifo", [join(rig.staging, "u/pipe")]);
		const reply = await rig.client.copyTree("u", "out");
		expect(reply.skipped).toBe(2);
		expect(readdirSync(join(rig.root, "out"))).toEqual(["a.txt"]);
	});

	test("a place that is taken is refused and what is there stays", async () => {
		mkdirSync(join(rig.staging, "u"));
		writeFileSync(join(rig.staging, "u/a"), "a");
		mkdirSync(join(rig.root, "taken"));
		writeFileSync(join(rig.root, "taken/mine"), "mine");
		await expect(rig.client.copyTree("u", "taken")).rejects.toMatchObject({
			reason: "incomplete",
		});
		expect(readFileSync(join(rig.root, "taken/mine"), "utf8")).toBe("mine");
	});

	test("a link planted as the target is not written through", async () => {
		const victim = join(rig.dir, "victim");
		mkdirSync(victim);
		symlinkSync(victim, join(rig.root, "four"));
		writeFileSync(join(rig.staging, "f"), "x");
		await expect(rig.client.copyTree("f", "four")).rejects.toMatchObject({
			reason: "incomplete",
		});
		expect(readdirSync(victim)).toEqual([]);
	});

	test("the folders above the target must be there", async () => {
		writeFileSync(join(rig.staging, "f"), "x");
		await expect(rig.client.copyTree("f", "no/such/x")).rejects.toMatchObject({
			reason: "not-found",
		});
	});
});

describe("rmTree", () => {
	test("removes a tree and says whether there was one", async () => {
		mkdirSync(join(rig.root, "t/sub"), { recursive: true });
		writeFileSync(join(rig.root, "t/sub/f"), "x");
		expect(await rig.client.rmTree("root", "t")).toBe(true);
		expect(existsSync(join(rig.root, "t"))).toBe(false);
		expect(await rig.client.rmTree("root", "t")).toBe(false);
		expect(await rig.client.rmTree("root", "no/such/path")).toBe(false);
	});

	test("never removes a tree itself", async () => {
		await expect(rig.client.rmTree("root", "")).rejects.toMatchObject({
			reason: "forbidden",
		});
		expect(existsSync(rig.root)).toBe(true);
	});

	test("a link is removed, what it points at stays", async () => {
		const keep = join(rig.dir, "keep");
		mkdirSync(keep);
		writeFileSync(join(keep, "f"), "keep");
		symlinkSync(keep, join(rig.root, "l"));
		expect(await rig.client.rmTree("root", "l")).toBe(true);
		expect(readFileSync(join(keep, "f"), "utf8")).toBe("keep");
	});
});

describe("statfs and walk", () => {
	test("statfs of a tree has numbers", async () => {
		const info = await rig.client.statfs("staging");
		expect(info.freeBytes).toBeGreaterThan(0);
		expect(info.totalBytes).toBeGreaterThanOrEqual(info.freeBytes);
	});

	test("walk lists regular files and folders in order, and counts what it leaves out", async () => {
		mkdirSync(join(rig.root, "w/b"), { recursive: true });
		mkdirSync(join(rig.root, "w/a"));
		writeFileSync(join(rig.root, "w/a/2.txt"), "22");
		writeFileSync(join(rig.root, "w/a/1.txt"), "1");
		writeFileSync(join(rig.root, "w/top"), "top");
		symlinkSync(join(rig.root, "w/top"), join(rig.root, "w/link"));
		symlinkSync(join(rig.root, "w/a"), join(rig.root, "w/dirlink"));
		execFileSync("mkfifo", [join(rig.root, "w/pipe")]);
		const walked = await rig.client.walk("root", "w");
		expect(walked.entries.map((e) => `${e.type}:${e.path}`)).toEqual([
			"dir:a",
			"file:a/1.txt",
			"file:a/2.txt",
			"dir:b",
			"file:top",
		]);
		expect(walked.skipped).toBe(3);
		expect(walked.entries.find((e) => e.path === "a/2.txt")?.size).toBe(2);
	});

	test("walk of a file or a missing path is refused", async () => {
		writeFileSync(join(rig.root, "f"), "x");
		await expect(rig.client.walk("root", "f")).rejects.toMatchObject({
			reason: "forbidden",
		});
		await expect(rig.client.walk("root", "nope")).rejects.toMatchObject({
			reason: "not-found",
		});
	});
});

describe("path validation", () => {
	const bad: [string, string][] = [
		["an absolute path", "/etc/passwd"],
		["a parent part", "a/../b"],
		["only a parent part", ".."],
		["a dot part", "a/./b"],
		["an empty part", "a//b"],
		["a trailing slash", "a/"],
		["a NUL byte", "a\0b"],
		["a part over 255 bytes", "x".repeat(MAX_COMPONENT_BYTES + 1)],
		["a multibyte part over 255 bytes", "é".repeat(128)],
		["a path over 4096 bytes", `${"d/".repeat(MAX_PATH_BYTES / 2)}x`],
	];

	test.each(bad)("%s is refused by every operation", async (_label, path) => {
		const c = rig.client;
		const calls = [
			c.stat("root", path),
			c.list("root", path),
			c.mkdir("root", path),
			c.write("root", path, Buffer.from("x")),
			c.read("root", path),
			c.rmTree("root", path),
			c.walk("root", path),
			c.rename("root", path, "ok"),
			c.rename("root", "ok", path),
			c.copyTree(path, "ok"),
			c.copyTree("ok", path),
			c.trim("root", "d", [{ path, size: 0 }]),
			c.verify("root", "d", [{ path, size: 0 }]),
		];
		for (const call of await Promise.allSettled(calls)) {
			expect(call).toMatchObject({
				status: "rejected",
				reason: { reason: "forbidden", message: "Bad path" },
			});
		}
		expect(readdirSync(rig.root)).toEqual([]);
	});

	test("a part of exactly 255 bytes is fine", async () => {
		await rig.client.mkdir("root", "y".repeat(MAX_COMPONENT_BYTES));
	});
});

describe("the request itself", () => {
	test("an unknown route is 404, a wrong tree or malformed JSON is 400", async () => {
		expect((await raw("POST", "/nope", "{}")).status).toBe(404);
		expect((await raw("GET", "/stat", "")).status).toBe(404);
		expect(
			(await raw("POST", "/stat", '{"tree":"etc","path":"x"}')).status,
		).toBe(400);
		expect((await raw("POST", "/stat", "{not json")).status).toBe(400);
		expect((await raw("POST", "/stat", '["a"]')).status).toBe(400);
		expect((await raw("POST", "/stat", '{"tree":"root"}')).status).toBe(400);
		expect((await raw("PUT", "/write?tree=root", "x")).status).toBe(400);
	});

	test("an error never carries a path of the host", async () => {
		const missing = await raw(
			"POST",
			"/stat",
			'{"tree":"root","path":"a/b/c"}',
		);
		expect(missing.status).toBe(404);
		expect(missing.text).not.toContain(rig.dir);
		const loop = await raw("POST", "/read", '{"tree":"root","path":"nope"}');
		expect(loop.text).not.toContain(rig.dir);
	});
});

describe("read for a caller that is already gone", () => {
	test("the file stream is destroyed (and with it the handle), not left to the garbage collector", async () => {
		writeFileSync(join(rig.root, "big"), Buffer.from(bytes(200_000)));
		type Internals = {
			locate(...args: unknown[]): Promise<string>;
			read(res: ServerResponse, ...rest: unknown[]): Promise<void>;
		};
		const server = rig.server as unknown as Internals;
		// The request is held inside `read`, before the file is opened, while the client leaves; then it goes on.
		let open: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		let inside: () => void = () => {};
		const reached = new Promise<void>((resolve) => {
			inside = resolve;
		});
		const locate = server.locate.bind(server);
		vi.spyOn(server, "locate").mockImplementation(async (...args) => {
			inside();
			await gate;
			return locate(...args);
		});
		const sources: Readable[] = [];
		let answer!: ServerResponse;
		const read = server.read.bind(server);
		vi.spyOn(server, "read").mockImplementation((res, ...rest) => {
			answer = res;
			res.on("pipe", (source: Readable) => sources.push(source));
			return read(res, ...rest);
		});
		const client = request({
			socketPath: rig.socket,
			method: "POST",
			path: "/read",
			agent: false,
		});
		client.on("error", () => {});
		client.end(JSON.stringify({ tree: "root", path: "big" }));
		await reached;
		client.destroy();
		await vi.waitFor(
			() => expect(answer.closed || answer.destroyed).toBe(true),
			{
				timeout: 10_000,
			},
		);
		open();
		await vi.waitFor(() => expect(sources).toHaveLength(1), {
			timeout: 10_000,
		});
		await vi.waitFor(() => expect(sources[0]?.destroyed).toBe(true), {
			timeout: 10_000,
		});
	});
});
