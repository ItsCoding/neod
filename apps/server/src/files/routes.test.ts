import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	truncateSync,
	writeFileSync,
} from "node:fs";
import {
	type ClientRequest,
	get as httpGet,
	type IncomingMessage,
} from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILES, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { createLocalExecutor } from "./executor.js";
import { PreviewSlots } from "./preview.js";
import { contentDisposition, registerFilesRoutes } from "./routes.js";
import { FilesService } from "./service.js";

const ORIGIN = "https://neo.example.test";
const TOKEN = "csrf-ok";
const COOKIE = "neo_session=ok";
const MAX = 64 * 1024;

let root = "";
let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let peer = "127.0.0.1";
let enabled = true;
const refusal = vi.fn();
/** Shortens how long a preview stream may send nothing. */
let idleMs: number | undefined;

const auth = {
	// `neo_session=ok` is the session s1, `neo_session=ok2` is s2.
	validate: (cookie: string) => {
		const found = cookie.match(/neo_session=ok(\d*)/);
		return found ? { id: `s${found[1] || "1"}`, ownerId: "owner1" } : null;
	},
	isActive: () => true,
} as unknown as Auth;
const csrf = {
	token: () => TOKEN,
	valid: (_id: string, header: string | undefined) => header === TOKEN,
} as Csrf;
const policy = {
	allowedOrigins: () => [ORIGIN],
	hostAllowed: () => true,
	transportMode: () => "interim",
	clientIp: () => "9.9.9.9",
} as PanelPolicy;

beforeEach(async () => {
	root = mkdtempSync(join(tmpdir(), "neo-files-routes-"));
	peer = "127.0.0.1";
	enabled = true;
	refusal.mockClear();
	idleMs = undefined;
	db = openDb(":memory:");
	runMigrations(db);
	const service = new FilesService({
		user: "tester",
		maxUploadBytes: MAX,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
	app = Fastify();
	registerFilesRoutes(
		app,
		{
			db,
			clock: () => 1_800_000_000_000,
			auth,
			networkOf: lanOf,
			csrf,
			policy,
			refusal,
			peerAddress: () => peer,
			service: () => service,
			enabled: () => enabled,
			get previewIdleMs() {
				return idleMs;
			},
		},
		MAX,
	);
	await app.ready();
});
afterEach(async () => {
	await app.close();
	rmSync(root, { recursive: true, force: true });
});

const put = (
	query: string,
	body: Buffer | string,
	headers: Record<string, string> = {},
) =>
	app.inject({
		method: "PUT",
		url: `/api/files/upload?${query}`,
		headers: {
			cookie: COOKIE,
			origin: ORIGIN,
			"x-neo-csrf": TOKEN,
			"content-type": "application/octet-stream",
			...headers,
		},
		payload: body,
	});
const get = (
	path: string,
	headers: Record<string, string> = { origin: ORIGIN },
) =>
	app.inject({
		method: "GET",
		url: `/api/files/download?path=${encodeURIComponent(path)}`,
		headers: { cookie: COOKIE, ...headers },
	});
const audits = () => db.select().from(audit).all();

/** A preview as an element of the page asks for it; a header set to undefined is left out. */
const preview = (
	path: string,
	headers: Record<string, string | undefined> = {},
) =>
	app.inject({
		method: "GET",
		url: `/api/files/preview?path=${encodeURIComponent(path)}`,
		headers: Object.fromEntries(
			Object.entries({
				cookie: COOKIE,
				referer: `${ORIGIN}/`,
				"sec-fetch-site": "same-origin",
				"sec-fetch-dest": "image",
				...headers,
			}).filter((e): e is [string, string] => e[1] !== undefined),
		),
	});

describe("a call about a saved server, which cannot be served yet", () => {
	// an answer from the host's own files would be a change or a read on the wrong computer
	test("is refused by every route, and the host's files are not touched", async () => {
		writeFileSync(join(root, "a.txt"), "of the host");
		writeFileSync(join(root, "p.png"), "of the host");
		const server = "server=srv-0a1b2c3d";
		const uploaded = await put(`dir=%2F&name=b.txt&${server}`, "x");
		expect(uploaded.statusCode).toBe(501);
		expect(existsSync(join(root, "b.txt"))).toBe(false);
		for (const url of [
			`/api/files/download?path=%2Fa.txt&${server}`,
			`/api/files/preview?path=%2Fp.png&${server}`,
		]) {
			const res = await app.inject({
				method: "GET",
				url,
				headers: {
					cookie: COOKIE,
					origin: ORIGIN,
					referer: `${ORIGIN}/`,
					"sec-fetch-site": "same-origin",
				},
			});
			expect([url, res.statusCode]).toEqual([url, 501]);
			expect(res.body).not.toContain("of the host");
		}
	});
});

describe("GET /api/files/preview", () => {
	const put_ = (name: string, content: string | Buffer = "0123456789") =>
		writeFileSync(join(root, name), content);
	const video = (range?: string) =>
		preview("/v.mp4", { "sec-fetch-dest": "video", range });

	test("an image comes inline, under its own strict headers", async () => {
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]);
		put_("p.png", bytes);
		const res = await preview("/p.png");
		expect(res.statusCode).toBe(200);
		expect(res.headers).toMatchObject({
			"content-type": "image/png",
			"content-length": "8",
			"accept-ranges": "bytes",
			"content-disposition": `inline; filename="p.png"; filename*=UTF-8''p.png`,
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"cross-origin-resource-policy": "same-origin",
			"content-security-policy": "default-src 'none'; sandbox",
		});
		expect(res.headers["content-range"]).toBeUndefined();
		expect(res.rawPayload.equals(bytes)).toBe(true);
		expect(audits()).toMatchObject([
			{ action: "files.preview", target: "/p.png", actor: "owner1" },
		]);
	});

	test("a PDF is a document that may not be framed", async () => {
		put_("d.pdf", "%PDF");
		const document = await preview("/d.pdf", { "sec-fetch-dest": "document" });
		expect(document.statusCode).toBe(200);
		expect(document.headers["content-type"]).toBe("application/pdf");
		expect(document.headers["content-security-policy"]).toBe(
			"default-src 'none'; frame-ancestors 'none'",
		);
		expect(
			(await preview("/d.pdf", { "sec-fetch-dest": "empty" })).statusCode,
		).toBe(200);
		expect(
			(await preview("/d.pdf", { "sec-fetch-dest": "image" })).statusCode,
		).toBe(403);
		// no ranges are offered, so that a viewer keeps the first, full answer
		expect(document.headers["accept-ranges"]).toBeUndefined();
	});

	test("HEAD is not answered: nothing is opened and nothing is audited", async () => {
		put_("p.png");
		const opened = vi.spyOn(FilesService.prototype, "preview");
		const res = await app.inject({
			method: "HEAD",
			url: "/api/files/preview?path=%2Fp.png",
			headers: { cookie: COOKIE, referer: `${ORIGIN}/` },
		});
		expect(res.statusCode).toBe(404);
		expect(opened).not.toHaveBeenCalled();
		expect(audits()).toEqual([]);
		opened.mockRestore();
	});

	test("the destination has to fit the type", async () => {
		put_("p.png");
		expect(
			(await preview("/p.png", { "sec-fetch-dest": "document" })).statusCode,
		).toBe(403);
		expect(
			(await preview("/p.png", { "sec-fetch-dest": undefined })).statusCode,
		).toBe(200);
	});

	test("only a page of this origin may ask", async () => {
		put_("p.png");
		for (const site of ["same-site", "cross-site", "none"]) {
			const res = await preview("/p.png", { "sec-fetch-site": site });
			expect(res.statusCode, site).toBe(403);
		}
		expect(
			(await preview("/p.png", { "sec-fetch-site": undefined })).statusCode,
		).toBe(200);
		expect((await preview("/p.png", { referer: undefined })).statusCode).toBe(
			403,
		);
		expect((await preview("/p.png", { cookie: undefined })).statusCode).toBe(
			401,
		);
		peer = "203.0.113.9";
		expect((await preview("/p.png")).statusCode).toBe(403);
	});

	test("a type outside the table is refused, whatever the file holds", async () => {
		for (const name of [
			"a.html",
			"a.svgz",
			"a.js",
			"a.xml",
			"a.txt",
			"README.md",
			"noext",
			"a.constructor",
		]) {
			put_(name);
			const res = await preview(`/${name}`);
			expect(res.statusCode, name).toBe(415);
			expect(res.json().error).toBe("This kind of file is not previewed");
		}
		expect(audits()).toEqual([]);
	});

	test("a bad path is refused", async () => {
		expect((await preview("/a/../p.png")).statusCode).toBe(400);
		expect((await preview("p.png")).statusCode).toBe(400);
	});

	test("ranges", async () => {
		put_("v.mp4");
		const probe = await video("bytes=0-1");
		expect(probe.statusCode).toBe(206);
		expect(probe.headers).toMatchObject({
			"content-range": "bytes 0-1/10",
			"content-length": "2",
		});
		expect(probe.body).toBe("01");
		const middle = await video("bytes=2-5");
		expect(middle.statusCode).toBe(206);
		expect(middle.body).toBe("2345");
		const tail = await video("bytes=-3");
		expect(tail.statusCode).toBe(206);
		expect(tail.headers["content-range"]).toBe("bytes 7-9/10");
		expect(tail.body).toBe("789");
		expect(audits()).toEqual([]);
		const all = await video("bytes=0-");
		expect(all.statusCode).toBe(206);
		expect(all.body).toBe("0123456789");
		expect(audits().map((a) => a.action)).toEqual(["files.preview"]);
	});

	test("a range past the end is 416; a header that is not one range is ignored", async () => {
		put_("v.mp4");
		const past = await video("bytes=10-");
		expect(past.statusCode).toBe(416);
		expect(past.headers["content-range"]).toBe("bytes */10");
		expect(past.json()).toEqual({ error: "That range is not in the file" });
		for (const range of ["bytes=5-2", "bytes=0-1,3-4"]) {
			const res = await video(range);
			expect(res.statusCode, range).toBe(200);
			expect(res.body).toBe("0123456789");
		}
	});

	test("an empty file", async () => {
		put_("e.mp3", "");
		const audio = { "sec-fetch-dest": "audio" };
		const ranged = await preview("/e.mp3", { ...audio, range: "bytes=0-" });
		expect(ranged.statusCode).toBe(416);
		expect(ranged.headers["content-range"]).toBe("bytes */0");
		const whole = await preview("/e.mp3", audio);
		expect(whole.statusCode).toBe(200);
		expect(whole.headers["content-length"]).toBe("0");
	});

	test("links are followed, and the type comes from the name that was asked for", async () => {
		put_("p.png");
		put_("x.html", "<script>alert(1)</script>");
		symlinkSync("p.png", join(root, "l.png"));
		symlinkSync("missing", join(root, "broken.png"));
		mkdirSync(join(root, "sub"));
		symlinkSync("sub", join(root, "dir.png"));
		symlinkSync("x.html", join(root, "h.png"));
		expect((await preview("/l.png")).body).toBe("0123456789");
		expect((await preview("/broken.png")).statusCode).toBe(404);
		expect((await preview("/dir.png")).statusCode).toBe(400);
		const html = await preview("/h.png");
		expect(html.statusCode).toBe(200);
		expect(html.headers["content-type"]).toBe("image/png");
		expect(html.headers["x-content-type-options"]).toBe("nosniff");
	});

	test.skipIf(process.getuid?.() === 0)(
		"a file that may not be read is 403, and the attempt is audited",
		async () => {
			put_("locked.png");
			chmodSync(join(root, "locked.png"), 0);
			const res = await preview("/locked.png");
			expect(res.statusCode).toBe(403);
			expect(audits()).toMatchObject([
				{ action: "files.preview.failed", target: "/locked.png" },
			]);
		},
	);

	test("finished previews give their slot back", async () => {
		put_("p.png");
		const take = vi.spyOn(PreviewSlots.prototype, "take");
		try {
			for (let i = 0; i < 20; i++) {
				expect((await preview("/p.png")).statusCode).toBe(200);
			}
			expect((await video("bytes=10-")).statusCode).toBe(404);
			put_("v.mp4");
			expect((await video("bytes=10-")).statusCode).toBe(416);
			const pool = take.mock.contexts[0] as PreviewSlots;
			await vi.waitFor(() => expect(pool.active("s1")).toBe(0));
		} finally {
			take.mockRestore();
		}
	});

	/** A file too large for the buffers on the way, and requests for it over a real socket (`inject` always reads). */
	const bigFile = async () => {
		const size = 64 * 1024 * 1024;
		put_("big.mp4", "");
		truncateSync(join(root, "big.mp4"), size);
		const address = await app.listen({ host: "127.0.0.1", port: 0 });
		const open: ClientRequest[] = [];
		const start = (cookie = COOKIE) =>
			new Promise<IncomingMessage>((resolve, reject) => {
				const request = httpGet(
					`${address}/api/files/preview?path=%2Fbig.mp4`,
					{ headers: { cookie, referer: `${ORIGIN}/` } },
					resolve,
				);
				request.on("error", reject);
				open.push(request);
			});
		return {
			size,
			start,
			close: () => {
				for (const request of open) request.destroy();
			},
		};
	};
	/** Reads what is left of an answer until the connection is over. */
	const drain = (response: IncomingMessage) =>
		new Promise<number>((resolve) => {
			let received = 0;
			response.on("data", (chunk: Buffer) => {
				received += chunk.length;
			});
			response.on("error", () => {});
			response.on("close", () => resolve(received));
		});

	test("a session with a full pool loses its oldest stream", async () => {
		const big = await bigFile();
		try {
			const oldest = await big.start();
			expect(oldest.statusCode).toBe(200);
			for (let i = 0; i < FILES.PREVIEW_SLOTS; i++) {
				expect((await big.start()).statusCode).toBe(200);
			}
			expect(await drain(oldest)).toBeLessThan(big.size);
			expect(oldest.complete).toBe(false);
		} finally {
			big.close();
		}
	}, 30_000);

	test("all sessions together have 12: one more ends the oldest of any session", async () => {
		const big = await bigFile();
		const take = vi.spyOn(PreviewSlots.prototype, "take");
		try {
			const oldest = await big.start();
			for (let i = 1; i < 7; i++) await big.start();
			for (let i = 0; i < 5; i++) await big.start("neo_session=ok2");
			const pool = take.mock.contexts[0] as PreviewSlots;
			expect([pool.active("s1"), pool.active("s2")]).toEqual([7, 5]);
			expect((await big.start("neo_session=ok3")).statusCode).toBe(200);
			expect([pool.active("s1"), pool.active("s2"), pool.active("s3")]).toEqual(
				[6, 5, 1],
			);
			expect(await drain(oldest)).toBeLessThan(big.size);
			expect(oldest.complete).toBe(false);
		} finally {
			take.mockRestore();
			big.close();
		}
	}, 30_000);

	test("a burst never has more than 12 helpers starting", async () => {
		put_("p.png");
		const original = FilesService.prototype.preview;
		let answer: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const started = vi
			.spyOn(FilesService.prototype, "preview")
			.mockImplementation(async function (this: FilesService, path, range) {
				await gate;
				return original.call(this, path, range);
			});
		const statuses: number[] = [];
		const all = Array.from({ length: 30 }, (_, i) =>
			preview("/p.png", { cookie: `neo_session=ok${(i % 3) + 1}` }).then(
				(res) => {
					statuses.push(res.statusCode);
				},
			),
		);
		// the refused ones answer while the others still wait for their helper
		await vi.waitFor(() => expect(statuses).toHaveLength(30 - 12));
		expect(new Set(statuses)).toEqual(new Set([503]));
		expect(started).toHaveBeenCalledTimes(FILES.PREVIEW_SLOTS_TOTAL);
		answer();
		await Promise.all(all);
		expect(statuses.filter((s) => s === 200)).toHaveLength(12);
		started.mockRestore();
	});

	test("a client that gives up keeps its place until its helper has answered", async () => {
		const original = FilesService.prototype.preview;
		let answer: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const started = vi
			.spyOn(FilesService.prototype, "preview")
			.mockImplementation(async function (this: FilesService, path, range) {
				await gate;
				return original.call(this, path, range);
			});
		const take = vi.spyOn(PreviewSlots.prototype, "take");
		const big = await bigFile();
		try {
			const given = big.start().catch(() => null);
			await vi.waitFor(() => expect(started).toHaveBeenCalled());
			big.close();
			await given;
			const pool = take.mock.contexts[0] as PreviewSlots;
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(pool.active("s1")).toBe(1);
			answer();
			await vi.waitFor(() => expect(pool.active("s1")).toBe(0));
		} finally {
			take.mockRestore();
			started.mockRestore();
		}
	}, 30_000);

	test("a stream that sends nothing for a while is ended", async () => {
		idleMs = 200;
		const take = vi.spyOn(PreviewSlots.prototype, "take");
		const big = await bigFile();
		try {
			// nobody reads this answer
			const stalled = await big.start();
			const pool = take.mock.contexts[0] as PreviewSlots;
			await vi.waitFor(() => expect(pool.active("s1")).toBe(0), {
				timeout: 10_000,
			});
			expect(await drain(stalled)).toBeLessThan(big.size);
			expect(stalled.complete).toBe(false);
			// one that is read is not cut, however long it takes in all
			const read = await big.start();
			expect(await drain(read)).toBe(big.size);
			expect(read.complete).toBe(true);
		} finally {
			take.mockRestore();
			big.close();
		}
	}, 30_000);

	test("a disabled feature is 404", async () => {
		enabled = false;
		expect((await preview("/p.png")).statusCode).toBe(404);
	});
});

describe("PUT /api/files/upload", () => {
	test("streams the body into the folder and audits the path, not the content", async () => {
		const res = await put("dir=%2F&name=hello.txt", "secret contents");
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({ ok: true, size: 15, name: "hello.txt" });
		expect(readFileSync(join(root, "hello.txt"), "utf8")).toBe(
			"secret contents",
		);
		expect(audits()).toMatchObject([
			{
				action: "files.upload",
				target: "/hello.txt",
				actor: "owner1",
				ip: "9.9.9.9",
			},
		]);
		expect(JSON.stringify(audits())).not.toContain("secret");
	});

	test("an empty file", async () => {
		const res = await put("dir=%2F&name=empty", "");
		expect(res.statusCode).toBe(200);
		expect(readFileSync(join(root, "empty"), "utf8")).toBe("");
	});

	test("refuses to overwrite until asked, and leaves nothing behind", async () => {
		writeFileSync(join(root, "a.txt"), "old");
		const res = await put("dir=%2F&name=a.txt", "new");
		expect(res.statusCode).toBe(409);
		expect(res.json()).toMatchObject({
			code: "EXISTS",
			error: "Already exists",
		});
		expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("old");
		expect(readdirSync(root)).toEqual(["a.txt"]);
		const again = await put("dir=%2F&name=a.txt&overwrite=1", "new");
		expect(again.statusCode).toBe(200);
		expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("new");
		expect(audits().map((a) => a.action)).toEqual([
			"files.upload.failed",
			"files.upload",
		]);
	});

	test("names that are paths, and folders that are not there, are refused", async () => {
		for (const name of ["..%2Fescape", "a%2Fb", "..", ".", "a%0Ab", ""]) {
			const res = await put(`dir=%2F&name=${name}`, "x");
			expect(res.statusCode, name).toBe(400);
		}
		expect((await put("dir=%2Fa%2F..%2F..&name=x", "x")).statusCode).toBe(400);
		expect((await put("dir=%2Fnope&name=x", "x")).statusCode).toBe(404);
		expect(readdirSync(root)).toEqual([]);
	});

	test("a file over the limit is refused by its announced size", async () => {
		const res = await put("dir=%2F&name=big", Buffer.alloc(MAX + 1));
		expect(res.statusCode).toBe(413);
		expect(readdirSync(root)).toEqual([]);
	});

	test("needs a session, the CSRF token and the transport rule", async () => {
		const noCookie = await put("dir=%2F&name=x", "x", {
			cookie: "neo_session=bad",
		});
		expect(noCookie.statusCode).toBe(401);
		const noCsrf = await put("dir=%2F&name=x", "x", { "x-neo-csrf": "wrong" });
		expect(noCsrf.statusCode).toBe(403);
		peer = "192.168.1.50";
		const lan = await put("dir=%2F&name=x", "x");
		expect(lan.statusCode).toBe(403);
		expect(lan.json().error).toBe(TRANSPORT_REFUSED_MESSAGE);
		expect(refusal).toHaveBeenCalledWith(
			"transport",
			"9.9.9.9",
			undefined,
			"owner1",
		);
		peer = "100.101.102.103";
		expect((await put("dir=%2F&name=ts", "x")).statusCode).toBe(200);
		expect(readdirSync(root)).toEqual(["ts"]);
	});

	test("an anonymous request is answered before any body parser runs (no buffering of a body nobody may send)", async () => {
		// A body that the JSON parser would reject with 400 gets 401: the gate ran first and the parser never saw it.
		for (const [type, body] of [
			["application/json", "{not json"],
			["text/plain", "plain text body"],
			["application/x-www-form-urlencoded", "a=b"],
		] as const) {
			const anonymous = await put("dir=%2F&name=x", body, {
				cookie: "neo_session=bad",
				"content-type": type,
			});
			expect(anonymous.statusCode, type).toBe(401);
			// the same for a request that comes from the wrong transport or without the CSRF token
			const noCsrf = await put("dir=%2F&name=x", body, {
				"x-neo-csrf": "wrong",
				"content-type": type,
			});
			expect(noCsrf.statusCode, type).toBe(403);
		}
		expect(readdirSync(root)).toEqual([]);
	});

	test("only application/octet-stream is accepted for a body", async () => {
		for (const type of ["text/plain", "application/json"]) {
			const res = await put("dir=%2F&name=x", "{}", { "content-type": type });
			expect(res.statusCode, type).toBe(415);
		}
		expect(readdirSync(root)).toEqual([]);
		// an empty file needs no content type at all
		const empty = await app.inject({
			method: "PUT",
			url: "/api/files/upload?dir=%2F&name=empty",
			headers: { cookie: COOKIE, origin: ORIGIN, "x-neo-csrf": TOKEN },
		});
		expect(empty.statusCode).toBe(200);
		expect(readdirSync(root)).toEqual(["empty"]);
	});

	test("a proxy that says plain HTTP is a LAN client, not loopback", async () => {
		const res = await put("dir=%2F&name=x", "x", {
			"x-forwarded-proto": "http",
		});
		expect(res.statusCode).toBe(403);
	});

	test("answers 404 when the files are off", async () => {
		enabled = false;
		expect((await put("dir=%2F&name=x", "x")).statusCode).toBe(404);
	});
});

describe("GET /api/files/download", () => {
	test("sends the file as an attachment and audits the path", async () => {
		writeFileSync(join(root, "report.txt"), "the report");
		const res = await get("/report.txt");
		expect(res.statusCode).toBe(200);
		expect(res.body).toBe("the report");
		expect(res.headers["content-type"]).toBe("application/octet-stream");
		expect(res.headers["content-length"]).toBe("10");
		expect(res.headers["content-disposition"]).toBe(
			`attachment; filename="report.txt"; filename*=UTF-8''report.txt`,
		);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(audits()).toMatchObject([
			{ action: "files.download", target: "/report.txt" },
		]);
	});

	test("a large file arrives whole", async () => {
		const data = Buffer.alloc(2 * 1024 * 1024);
		for (let i = 0; i < data.length; i++) data[i] = (i * 13) & 0xff;
		writeFileSync(join(root, "big.bin"), data);
		const res = await get("/big.bin");
		expect(res.rawPayload.equals(data)).toBe(true);
	});

	test("file names with quotes, semicolons and non-ASCII cannot break the header", async () => {
		for (const name of [
			'a"b.txt',
			"a;b=c.txt",
			"back\\slash.txt",
			"naïve – café.txt",
			"100%.txt",
			"it's (1).txt",
		]) {
			writeFileSync(join(root, name), "x");
			const res = await get(`/${name}`);
			expect(res.statusCode, name).toBe(200);
			const header = String(res.headers["content-disposition"]);
			expect(header, name).toMatch(
				/^attachment; filename="[ !#$&'()*+,\-.\d:<=>?@A-Z[\]^_`a-z{|}~]*"; filename\*=UTF-8''[A-Za-z0-9%._~!$&'()*+,;=:@-]*$/,
			);
			const decoded = decodeURIComponent(
				header.split("filename*=UTF-8''")[1] ?? "",
			);
			expect(decoded).toBe(name);
		}
	});

	test("a hostile name is neutralised in the header (CR, LF, NUL, quotes, path pieces)", () => {
		const hostile = 'x"\r\nSet-Cookie: session=evil\r\n\r\n<script>.txt';
		const header = contentDisposition(hostile);
		expect(header).not.toMatch(/[\r\n\0]/);
		// the injected line breaks are gone, so "Set-Cookie: ..." stays inside the quoted file name
		expect(header.split("; ")).toHaveLength(3);
		expect(header).toContain("%0D%0ASet-Cookie");
		expect(contentDisposition("../../etc/passwd")).toBe(
			`attachment; filename=".._.._etc_passwd"; filename*=UTF-8''..%2F..%2Fetc%2Fpasswd`,
		);
		expect(contentDisposition("")).toContain('filename="download"');
		expect(contentDisposition("é".repeat(300)).length).toBeLessThan(2000);
		expect(contentDisposition("‮fdp.exe")).not.toMatch(/‮/);
	});

	test("a path with control characters, a folder and a missing file are refused", async () => {
		expect((await get("/a\nb")).statusCode).toBe(400);
		expect((await get("/a/../b")).statusCode).toBe(400);
		mkdirSync(join(root, "d"));
		const dir = await get("/d");
		expect(dir.statusCode).toBe(400);
		expect(dir.json().code).toBe("IS_DIR");
		expect((await get("/nope")).statusCode).toBe(404);
		// a failed download is in the audit log too, with the path
		expect(
			audits()
				.filter((row) => row.action === "files.download.failed")
				.map((row) => row.target),
		).toEqual(["/d", "/nope"]);
	});

	test("needs a session, the transport rule and a page as the origin", async () => {
		writeFileSync(join(root, "f"), "x");
		expect(
			(await get("/f", { origin: ORIGIN, cookie: "neo_session=bad" }))
				.statusCode,
		).toBe(401);
		expect(
			(await get("/f", { origin: "https://evil.example" })).statusCode,
		).toBe(403);
		expect((await get("/f", {})).statusCode).toBe(403);
		expect(
			(await get("/f", { referer: "https://evil.example/x" })).statusCode,
		).toBe(403);
		expect(
			(await get("/f", { referer: `${ORIGIN}/terminal/abc` })).statusCode,
		).toBe(200);
		expect(
			(await get("/f", { origin: ORIGIN, "sec-fetch-site": "cross-site" }))
				.statusCode,
		).toBe(403);
		peer = "10.0.0.7";
		expect((await get("/f")).json().error).toBe(TRANSPORT_REFUSED_MESSAGE);
	});

	test("answers 404 when the files are off", async () => {
		enabled = false;
		expect((await get("/f")).statusCode).toBe(404);
	});
});

describe("nothing leaks into the audit", () => {
	test("no row holds file contents", async () => {
		await put("dir=%2F&name=x", "TOP-SECRET-BODY");
		await get("/x");
		expect(existsSync(join(root, "x"))).toBe(true);
		expect(JSON.stringify(audits())).not.toContain("TOP-SECRET");
	});
});
