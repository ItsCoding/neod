// The helper's `statfs` op and the uid/gid of `home`, through the service, on real temp folders.
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createLocalExecutor } from "./executor.js";
import { createOps } from "./ops.js";
import { FilesFailure, FilesService } from "./service.js";

let root = "";
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-statfs-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const service = () =>
	new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
const code = async (run: Promise<unknown>) => {
	try {
		await run;
		return "ok";
	} catch (error) {
		return error instanceof FilesFailure ? error.filesCode : String(error);
	}
};

describe("statfs", () => {
	test("answers free and total bytes and a device id for a folder", async () => {
		mkdirSync(join(root, "sub"));
		const answer = await service().statfs("/sub");
		expect(answer.totalBytes).toBeGreaterThan(0);
		expect(answer.freeBytes).toBeGreaterThanOrEqual(0);
		expect(answer.freeBytes).toBeLessThanOrEqual(answer.totalBytes);
		expect(Number.isInteger(answer.freeBytes)).toBe(true);
		expect(answer.dev).toMatch(/^\d+$/);
	});

	test("two folders on one file system give the same device id", async () => {
		mkdirSync(join(root, "a"));
		mkdirSync(join(root, "b"));
		const files = service();
		expect((await files.statfs("/a")).dev).toBe((await files.statfs("/b")).dev);
	});

	test("a missing path is NOT_FOUND", async () => {
		expect(await code(service().statfs("/nope"))).toBe("NOT_FOUND");
	});

	test("a relative or unnormalised path is refused before anything runs", async () => {
		const files = service();
		expect(await code(files.statfs("relative"))).toBe("INVALID");
		expect(await code(files.statfs("/a/../b"))).toBe("INVALID");
	});

	// A stale NFS mount never answers statfs: the call ends with the quick-call time limit, it does not hang.
	test("a helper that does not answer is given up at the quick-call limit", async () => {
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
		await expect(silent.statfs("/mnt/neo/nas")).rejects.toThrow(
			"did not answer in time",
		);
	});

	test("an answer that does not make sense is refused", async () => {
		const bad = new FilesService({
			user: "tester",
			maxUploadBytes: 1024,
			executor: {
				start: async () => ({
					header: Promise.resolve({
						ok: true as const,
						result: { freeBytes: -1, totalBytes: 5, dev: "1" },
					}),
					body: Readable.from([]),
					stdin: new PassThrough(),
					abort: () => {},
					exited: Promise.resolve(0),
				}),
			},
		});
		await expect(bad.statfs("/x")).rejects.toThrow();
	});

	test("the helper refuses a relative path itself", async () => {
		const ops = createOps({ root });
		await expect(
			ops.run({ op: "statfs", path: "x" }, emptyBody()),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a confined helper refuses a path outside its served folders, also through a link", async () => {
		mkdirSync(join(root, "served"));
		mkdirSync(join(root, "elsewhere"));
		symlinkSync(join(root, "elsewhere"), join(root, "served", "out"));
		const ops = createOps({ root, allow: ["/served"] });
		const run = (path: string) =>
			ops.run({ op: "statfs", path }, emptyBody()).then(
				() => "ok",
				(error: { code?: string }) => error.code ?? "error",
			);
		expect(await run("/served")).toBe("ok");
		expect(await run("/elsewhere")).not.toBe("ok");
		expect(await run("/served/out")).not.toBe("ok");
	});
});

describe("create with a mode", () => {
	test("a private folder is made 0700", async () => {
		await service().create("/private", "dir", { mode: 0o700 });
		expect(statSync(join(root, "private")).mode & 0o777).toBe(0o700);
	});

	test("a mode for a file, or one out of range, is refused", async () => {
		const files = service();
		expect(await code(files.create("/f", "file", { mode: 0o600 }))).toBe(
			"INVALID",
		);
		expect(await code(files.create("/d", "dir", { mode: 0o1777 }))).toBe(
			"INVALID",
		);
		expect(await code(files.create("/d", "dir", { mode: -1 }))).toBe("INVALID");
		expect(existsSync(join(root, "d"))).toBe(false);
	});
});

describe("home", () => {
	test("also answers the uid and gid the helper runs as", async () => {
		const home = await service().home();
		expect(home.uid).toBe(process.getuid?.());
		expect(home.gid).toBe(process.getgid?.());
	});
});

function emptyBody(): AsyncIterable<Uint8Array> {
	return new PassThrough();
}
