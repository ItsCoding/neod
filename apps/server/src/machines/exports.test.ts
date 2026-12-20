import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import {
	deleteExport,
	listExports,
	registerExportDownload,
} from "./exports.js";

let dir: string;
let outside: string;
let app: FastifyInstance | undefined;

beforeEach(() => {
	const base = mkdtempSync(join(tmpdir(), "neo-exports-"));
	dir = join(base, "exports");
	outside = join(base, "outside");
	mkdirSync(dir);
	mkdirSync(outside);
	writeFileSync(join(outside, "secret.txt"), "top secret");
});
afterEach(async () => {
	await app?.close();
	app = undefined;
	rmSync(join(dir, ".."), { recursive: true, force: true });
});

const put = (name: string, body: string, mtimeMs?: number) => {
	writeFileSync(join(dir, name), body);
	if (mtimeMs) utimesSync(join(dir, name), mtimeMs / 1000, mtimeMs / 1000);
};

describe("listExports", () => {
	test("newest first; name, size and time", async () => {
		put("a-vda-20261030-0900.vmdk", "12345", 1_700_000_000_000);
		put("b-vda-20261030-1000.img", "123", 1_800_000_000_000);
		expect(await listExports(dir)).toEqual([
			{
				file: "b-vda-20261030-1000.img",
				sizeBytes: 3,
				createdAt: 1_800_000_000_000,
			},
			{
				file: "a-vda-20261030-0900.vmdk",
				sizeBytes: 5,
				createdAt: 1_700_000_000_000,
			},
		]);
	});

	test("part files, dot files, odd names, directories and symlinks are not exports", async () => {
		put(".abc.part", "x");
		put(".hidden", "x");
		put("Bad Name.img", "x");
		put("ok-vda-20261030-0900.img", "x");
		mkdirSync(join(dir, "folder.img"));
		symlinkSync(
			join(outside, "secret.txt"),
			join(dir, "link-vda-20261030-0900.img"),
		);
		expect((await listExports(dir)).map((e) => e.file)).toEqual([
			"ok-vda-20261030-0900.img",
		]);
	});

	test("a directory that does not exist yet is an empty list", async () => {
		expect(await listExports(join(dir, "missing"))).toEqual([]);
	});
});

describe("deleteExport", () => {
	test("removes the file and nothing else", async () => {
		put("a-vda-20261030-0900.img", "x");
		put("b-vda-20261030-0900.img", "x");
		await deleteExport(dir, "a-vda-20261030-0900.img");
		expect(existsSync(join(dir, "a-vda-20261030-0900.img"))).toBe(false);
		expect(existsSync(join(dir, "b-vda-20261030-0900.img"))).toBe(true);
	});

	test.each([
		"../outside/secret.txt",
		"/etc/passwd",
		"..",
		"a/b.img",
		".hidden",
		"a..b",
		"",
		"A.img",
		`${"a".repeat(300)}.img`,
	])("the name %j is refused and nothing is deleted", async (file) => {
		await expect(deleteExport(dir, file)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(existsSync(join(outside, "secret.txt"))).toBe(true);
	});

	test("an unknown file is NOT_FOUND; a symlink is not followed and not removed through", async () => {
		await expect(
			deleteExport(dir, "none-vda-20261030-0900.img"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		symlinkSync(
			join(outside, "secret.txt"),
			join(dir, "link-vda-20261030-0900.img"),
		);
		await expect(
			deleteExport(dir, "link-vda-20261030-0900.img"),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(existsSync(join(outside, "secret.txt"))).toBe(true);
	});
});

describe("GET /download/export/:file", () => {
	let signedIn = true;
	const auth = {
		validate: (cookie: string) =>
			signedIn && cookie.includes("neo_session=ok") ? { id: "s1" } : null,
		isActive: () => signedIn,
	} as unknown as Auth;

	let enabled = true;
	async function boot(directory: string | undefined = dir) {
		signedIn = true;
		enabled = true;
		app = Fastify();
		registerExportDownload(app, {
			dir: () => directory,
			auth,
			networkOf: lanOf,
			enabled: () => enabled,
		});
		await app.ready();
		return app;
	}
	const get = (file: string, cookie: string | undefined = "neo_session=ok") =>
		app?.inject({
			method: "GET",
			url: `/download/export/${file}`,
			headers: cookie ? { cookie } : {},
		});

	test("streams the file as an attachment to a signed-in owner", async () => {
		put("dev-vda-20261030-0900.vmdk", "disk bytes");
		await boot();
		const res = await get("dev-vda-20261030-0900.vmdk");
		expect(res?.statusCode).toBe(200);
		expect(res?.body).toBe("disk bytes");
		expect(res?.headers["content-disposition"]).toBe(
			'attachment; filename="dev-vda-20261030-0900.vmdk"',
		);
		expect(res?.headers["content-type"]).toBe("application/octet-stream");
		expect(res?.headers["content-length"]).toBe("10");
		expect(res?.headers["cache-control"]).toBe("no-store");
	});

	test("switching machines.export off closes the route too", async () => {
		put("dev-vda-20261030-0900.vmdk", "disk bytes");
		await boot();
		enabled = false;
		expect((await get("dev-vda-20261030-0900.vmdk"))?.statusCode).toBe(404);
		enabled = true;
		expect((await get("dev-vda-20261030-0900.vmdk"))?.statusCode).toBe(200);
	});

	test("needs a session: none, a wrong cookie and a session that is no longer active", async () => {
		put("dev-vda-20261030-0900.vmdk", "disk bytes");
		await boot();
		expect((await get("dev-vda-20261030-0900.vmdk", ""))?.statusCode).toBe(401);
		expect(
			(await get("dev-vda-20261030-0900.vmdk", "neo_session=bad"))?.statusCode,
		).toBe(401);
		signedIn = false;
		expect((await get("dev-vda-20261030-0900.vmdk"))?.statusCode).toBe(401);
	});

	test.each([
		"..%2Foutside%2Fsecret.txt",
		"%2Fetc%2Fpasswd",
		"%2e%2e%2foutside%2fsecret.txt",
		"..",
		".hidden",
		"a%00b.img",
		"%2e%2e",
		"secret.txt%20",
		"a..b",
	])(
		"the name %s is refused and the file outside is not served",
		async (file) => {
			put("ok-vda-20261030-0900.img", "ok");
			await boot();
			const res = await get(file);
			expect([400, 404]).toContain(res?.statusCode);
			expect(res?.body).not.toContain("top secret");
		},
	);

	test("a symlink in the directory is not followed", async () => {
		symlinkSync(
			join(outside, "secret.txt"),
			join(dir, "link-vda-20261030-0900.img"),
		);
		await boot();
		const res = await get("link-vda-20261030-0900.img");
		expect(res?.statusCode).toBe(404);
		expect(res?.body).not.toContain("top secret");
	});

	test("an unknown file is 404, a directory too, and no exports directory is 404", async () => {
		mkdirSync(join(dir, "folder-vda-20261030-0900.img"));
		await boot();
		expect((await get("none-vda-20261030-0900.img"))?.statusCode).toBe(404);
		expect((await get("folder-vda-20261030-0900.img"))?.statusCode).toBe(404);
		await app?.close();
		await boot(undefined);
		expect((await get("none-vda-20261030-0900.img"))?.statusCode).toBe(404);
	});
});
