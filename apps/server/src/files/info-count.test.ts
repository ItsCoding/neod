// The helper's `info` and `count` ops, through the service, on real temp folders.
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILES } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createLocalExecutor } from "./executor.js";
import {
	accountName,
	COUNT_BUDGET_MS_MAX,
	COUNT_ENTRIES_MAX,
	createOps,
	type OpsOptions,
} from "./ops.js";
import type { HelperRequest } from "./protocol.js";
import { FilesFailure, FilesService } from "./service.js";

const isRoot = process.getuid?.() === 0;
let root = "";
/** The account files of the tests: real paths, not below `root`. */
let etc = "";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-info-"));
	etc = mkdtempSync(join(tmpdir(), "neo-info-etc-"));
});
afterEach(() => {
	execFileSync("chmod", ["-R", "u+rwx", root]);
	rmSync(root, { recursive: true, force: true });
	rmSync(etc, { recursive: true, force: true });
});

const at = (path: string) => join(root, path);
const put = (path: string, content: string | Buffer = "x") =>
	writeFileSync(at(path), content);
const fixture = (name: string, content: string | Buffer) => {
	const path = join(etc, name);
	writeFileSync(path, content);
	return path;
};
const service = (options: OpsOptions = {}) =>
	new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "tester", ...options }),
	});
const code = async (run: Promise<unknown>) => {
	try {
		await run;
		return "ok";
	} catch (error) {
		if (error instanceof FilesFailure) return error.filesCode;
		throw error;
	}
};

describe("info", () => {
	const accounts = (uid: number, gid: number) => ({
		passwd: fixture(
			"passwd",
			`root:x:999999:0::/root:/bin/sh\nalice:x:${uid}:${gid}::/home/alice:/bin/sh\n`,
		),
		group: fixture("group", `other:x:999998:\nstaff:x:${gid}:alice\n`),
	});

	test("a file, with the names of its owner and group", async () => {
		put("a.txt", "12345");
		chmodSync(at("a.txt"), 0o640);
		const { uid, gid } = statSync(at("a.txt"));
		const info = await service({ accountFiles: accounts(uid, gid) }).info(
			"/a.txt",
		);
		expect(info).toMatchObject({
			name: "a.txt",
			type: "file",
			size: 5,
			mode: 0o640,
			link: null,
			uid,
			gid,
			owner: "alice",
			group: "staff",
		});
		expect(info.mtime).toBeGreaterThan(0);
	});

	test("ids that are not in the account files, or no account files: numbers only", async () => {
		put("a.txt");
		const { uid, gid } = statSync(at("a.txt"));
		const unknown = await service({
			accountFiles: accounts(uid + 1, gid + 1),
		}).info("/a.txt");
		expect(unknown).toMatchObject({ uid, gid, owner: null, group: null });
		const missing = await service({
			accountFiles: {
				passwd: join(etc, "nope"),
				group: join(etc, "nope"),
			},
		}).info("/a.txt");
		expect(missing).toMatchObject({ uid, gid, owner: null, group: null });
	});

	test("a link is described itself", async () => {
		put("a.txt");
		symlinkSync("a.txt", at("l"));
		expect(await service().info("/l")).toMatchObject({
			name: "l",
			type: "symlink",
			link: { target: "a.txt", kind: "file" },
		});
		expect(await code(service().info("/nope"))).toBe("NOT_FOUND");
		expect(await code(service().info("/a/../b"))).toBe("INVALID");
	});

	test("an account name has to be a name", async () => {
		const file = fixture(
			"passwd",
			[
				":x:1:1::/:/bin/sh",
				"bad\u0007name:x:2:2::/:/bin/sh",
				`${"n".repeat(256)}:x:3:3::/:/bin/sh`,
				"first:x:4:4::/:/bin/sh",
				"second:x:4:4::/:/bin/sh",
				"short:x",
				"",
			].join("\n"),
		);
		for (const id of [1, 2, 3, 5]) {
			expect(await accountName(file, id), String(id)).toBeNull();
		}
		expect(await accountName(file, 4)).toBe("first");
		const big = fixture(
			"big",
			`first:x:4:4::/:/bin/sh\n${"#".repeat(4 * 1024 * 1024)}`,
		);
		expect(await accountName(big, 4)).toBeNull();
		// a folder cannot be read as a file
		expect(await accountName(etc, 4)).toBeNull();
	});
});

describe("count", () => {
	/** `/t`: files of 1, 10 and 100 bytes, two folders, and a link to a 1 MB file outside it. */
	const tree = () => {
		put("outside.bin", Buffer.alloc(1024 * 1024));
		mkdirSync(at("t/a/b"), { recursive: true });
		put("t/one", "1");
		put("t/a/ten", "1".repeat(10));
		put("t/a/b/hundred", "1".repeat(100));
		symlinkSync("../outside.bin", at("t/out"));
		return lstatSync(at("t/out")).size;
	};

	test("files, folders and bytes; a link is counted and never followed", async () => {
		const link = tree();
		expect(await service().count("/t")).toEqual({
			bytes: 111 + link,
			files: 4,
			folders: 2,
			unreadable: 0,
			complete: true,
		});
		mkdirSync(at("empty"));
		expect(await service().count("/empty")).toEqual({
			bytes: 0,
			files: 0,
			folders: 0,
			unreadable: 0,
			complete: true,
		});
	});

	const count = async (
		options: OpsOptions,
		request: Record<string, unknown> = {},
	) => {
		const ops = createOps({ root, user: "tester", ...options });
		const reply = await ops.run(
			{
				op: "count",
				path: "/t",
				maxEntries: 200_000,
				budgetMs: 10_000,
				...request,
			} as HelperRequest,
			(async function* () {})(),
		);
		return reply.result;
	};

	test("stops at the limit of entries and says so", async () => {
		tree();
		const result = await count({}, { maxEntries: 2 });
		expect(result).toMatchObject({ complete: false });
		expect((result.files as number) + (result.folders as number)).toBe(2);
	});

	test("stops when its time is up and says so", async () => {
		mkdirSync(at("t"));
		for (let i = 0; i < 500; i++) put(`t/f${i}`);
		const result = await count({}, { budgetMs: 1 });
		expect(result.complete).toBe(false);
		expect(result.files as number).toBeLessThan(500);
	});

	test("a folder with more names than a listing holds is not complete", async () => {
		tree();
		expect(await count({ maxEntries: 1 })).toMatchObject({ complete: false });
	});

	test.skipIf(isRoot)(
		"a folder that may not be read is counted as such",
		async () => {
			tree();
			chmodSync(at("t/a"), 0);
			expect(await service().count("/t")).toMatchObject({
				files: 2,
				folders: 1,
				unreadable: 1,
				complete: true,
			});
		},
	);

	test("limits outside what the helper allows are refused", async () => {
		tree();
		for (const request of [
			{ maxEntries: 0 },
			{ maxEntries: 200_001 },
			{ budgetMs: 0 },
			{ budgetMs: 10_001 },
			{ maxEntries: "5" },
		]) {
			await expect(count({}, request)).rejects.toMatchObject({
				code: "INVALID",
			});
		}
		expect(COUNT_ENTRIES_MAX).toBe(FILES.COUNT_MAX_ENTRIES);
		expect(COUNT_BUDGET_MS_MAX).toBe(FILES.COUNT_BUDGET_MS);
	});

	test("something that is not a folder fails as a tree does", async () => {
		put("f");
		const files = service();
		const asTree = await code(files.tree("/f", 1, 10));
		expect(asTree).not.toBe("ok");
		expect(await code(files.count("/f"))).toBe(asTree);
		expect(await code(files.count("/nope"))).toBe("NOT_FOUND");
	});

	test("another file system inside is counted as a folder and not entered", async () => {
		const link = tree();
		// Tests cannot mount: the folder `a` is made to look like another device.
		const { ino } = statSync(at("t/a"), { bigint: true });
		const mounted = service({
			deviceOf: (st) => (st.ino === ino ? st.dev + 1n : st.dev),
		});
		expect(await mounted.count("/t")).toEqual({
			bytes: 1 + link,
			files: 2,
			folders: 1,
			unreadable: 0,
			complete: true,
		});
	});

	test("stays inside the served folders", async () => {
		mkdirSync(at("served/in"), { recursive: true });
		mkdirSync(at("private"));
		put("private/secret", "x");
		symlinkSync("../private", at("served/door"));
		const served = service({ allow: ["/served"] });
		expect(await served.count("/served")).toMatchObject({
			folders: 1,
			files: 1,
		});
		for (const run of [
			served.info("/private/secret"),
			served.count("/private"),
		]) {
			expect(await code(run)).toBe("INVALID");
		}
		await expect(served.count("/served/door")).rejects.toThrow("leads outside");
	});
});
