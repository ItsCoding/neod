import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import type { Csrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, note } from "../db/schema.js";
import type { PanelPolicy } from "../panel-policy.js";
import { type Attachments, createAttachments } from "./attachments.js";
import { registerNotesFiles } from "./attachments-route.js";
import type { NoteTreeNode, NoteTreeReader } from "./ports.js";
import type { NotesRoot } from "./storage.js";

const ORIGIN = "https://neo.example.test";
const TOKEN = "csrf-ok";
const COOKIE = "neo_session=ok";
const PAGE = "abcde1234567";
const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(64, 7),
]);

let dir = "";
let root = "";
let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
let enabled = true;
let rootState: NotesRoot;
let nodes: Record<string, NoteTreeNode>;
let n = 0;
const refusal = vi.fn();

const auth = {
	validate: (cookie: string) =>
		cookie.includes("neo_session=ok") ? { id: "s1", ownerId: "owner1" } : null,
	isActive: () => true,
} as unknown as Auth;
const csrf = {
	token: () => TOKEN,
	valid: (_id: string, header: string | undefined) => header === TOKEN,
} as Csrf;
const policy = {
	allowedOrigins: () => [ORIGIN],
	hostAllowed: () => true,
	transportMode: vi.fn(() => "strict"),
	clientIp: () => "9.9.9.9",
} as PanelPolicy;
const tree: NoteTreeReader = {
	nodes: () => Object.values(nodes),
	get: (id) => nodes[id] ?? null,
};

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-route-"));
	root = join(dir, "notes");
	enabled = true;
	n = 0;
	rootState = { kind: "local", root };
	nodes = {
		[PAGE]: {
			id: PAGE,
			parentId: null,
			kind: "page",
			title: "P",
			trashedAt: null,
		},
		trashedpage1: {
			id: "trashedpage1",
			parentId: null,
			kind: "page",
			title: "T",
			trashedAt: 5,
		},
		afolder12345: {
			id: "afolder12345",
			parentId: null,
			kind: "folder",
			title: "F",
			trashedAt: null,
		},
	};
	refusal.mockClear();
	vi.mocked(policy.transportMode).mockClear();
	db = openDb(":memory:");
	runMigrations(db);
	// the page the tree fake shows is also in the database: an upload checks it again when it commits
	db.insert(note)
		.values({
			id: PAGE,
			parentId: null,
			kind: "page",
			title: "P",
			sort: 0,
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
	app = Fastify();
	registerNotesFiles(app, {
		db,
		clock: () => 1_800_000_000_000,
		auth,
		networkOf: lanOf,
		csrf,
		policy,
		refusal,
		peerAddress: () => "127.0.0.1",
		enabled: () => enabled,
		tree,
		maxFileBytes: 1024,
		attachments: createAttachments({
			db,
			clock: () => 1_800_000_000_000,
			root: async () => rootState,
			newId: () => `f${String(++n).padStart(11, "0")}`,
			freeBytes: async () => null,
			limits: { maxFileBytes: 1024, maxFilesPerMinute: 3 },
		}),
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
	rmSync(dir, { recursive: true, force: true });
});

const post = (
	body: Buffer | string,
	headers: Record<string, string> = {},
	noteId = PAGE,
) =>
	app.inject({
		method: "POST",
		url: `/api/notes/${noteId}/files`,
		headers: {
			cookie: COOKIE,
			origin: ORIGIN,
			"x-neo-csrf": TOKEN,
			"content-type": "application/octet-stream",
			...headers,
		},
		payload: body,
	});
const get = (id: string, headers: Record<string, string> = {}) =>
	app.inject({
		method: "GET",
		url: `/api/notes/files/${id}`,
		headers: { cookie: COOKIE, "sec-fetch-site": "same-origin", ...headers },
	});
const stored = () =>
	existsSync(join(root, "files")) ? readdirSync(join(root, "files")) : [];
const audits = () => db.select().from(audit).all();

describe("POST /api/notes/:noteId/files", () => {
	test("stores the file, answers with the info and audits counts, not names", async () => {
		const res = await post(PNG, {
			"x-file-name": encodeURIComponent("Secret Plans.png"),
		});
		expect(res.statusCode).toBe(200);
		expect(res.json()).toEqual({
			fileId: "f00000000001",
			name: "Secret Plans.png",
			size: PNG.length,
			mime: "image/png",
			url: "/api/notes/files/f00000000001",
		});
		expect(stored()).toHaveLength(1);
		expect(readFileSync(join(root, "files", stored()[0] as string))).toEqual(
			PNG,
		);
		expect(audits()).toMatchObject([
			{
				action: "notes.file.upload",
				actor: "owner1",
				ip: "9.9.9.9",
				target: `${PAGE} f00000000001 bytes=${PNG.length} mime=image/png`,
			},
		]);
		expect(JSON.stringify(audits())).not.toContain("Secret");
	});

	test("the transport rule of the terminal is not applied (same policy as the tRPC calls and the sync socket)", async () => {
		const post1 = await post(PNG, { "x-forwarded-proto": "http" });
		expect(post1.statusCode).toBe(200);
		const info = post1.json() as { fileId: string };
		const got = await get(info.fileId, { "x-forwarded-proto": "http" });
		expect(got.statusCode).toBe(200);
		expect(policy.transportMode).not.toHaveBeenCalled();
	});

	test("an anonymous request is refused before the body is read", async () => {
		const res = await post(PNG, { cookie: "" });
		expect(res.statusCode).toBe(401);
		expect(stored()).toEqual([]);
	});

	test("a missing or wrong CSRF token, a foreign Origin and a cross-site fetch are refused", async () => {
		expect((await post(PNG, { "x-neo-csrf": "nope" })).statusCode).toBe(403);
		expect(
			(await post(PNG, { origin: "https://evil.example" })).statusCode,
		).toBe(403);
		expect(
			(await post(PNG, { "sec-fetch-site": "cross-site" })).statusCode,
		).toBe(403);
		expect(stored()).toEqual([]);
	});

	test("the feature off: 404", async () => {
		enabled = false;
		expect((await post(PNG)).statusCode).toBe(404);
	});

	test("only application/octet-stream is read", async () => {
		const res = await post(PNG, {
			"content-type": "multipart/form-data; boundary=x",
		});
		expect(res.statusCode).toBe(415);
	});

	test("unknown, trashed and folder notes and bad ids are refused", async () => {
		expect((await post(PNG, {}, "zzzzzzzzzzzz")).statusCode).toBe(404);
		expect((await post(PNG, {}, "trashedpage1")).statusCode).toBe(404);
		expect((await post(PNG, {}, "afolder12345")).statusCode).toBe(404);
		expect((await post(PNG, {}, "..%2f..%2fx")).statusCode).toBe(400);
		expect(stored()).toEqual([]);
	});

	test("a body over the limit is a 413", async () => {
		const res = await post(Buffer.alloc(2048, 1));
		expect(res.statusCode).toBe(413);
		expect(stored()).toEqual([]);
	});

	test("a file of an unknown type is a 415 and leaves nothing", async () => {
		const res = await post(
			Buffer.concat([Buffer.from("MZ"), Buffer.alloc(40)]),
			{
				"x-file-name": "setup.png",
			},
		);
		expect(res.statusCode).toBe(415);
		expect(stored()).toEqual([]);
		expect(audits()[0]).toMatchObject({
			action: "notes.file.upload.failed",
			target: `${PAGE} 415`,
		});
	});

	test("a share that is down is a 503 with the reason", async () => {
		rootState = {
			kind: "down",
			share: "nas",
			warning: "The NAS share nas is not mounted",
		};
		const res = await post(PNG);
		expect(res.statusCode).toBe(503);
		expect(res.json().error).toMatch(/nas/);
		expect(existsSync(root)).toBe(false);
	});

	test("the fourth file in a minute is a 429", async () => {
		for (let i = 0; i < 3; i++) expect((await post(PNG)).statusCode).toBe(200);
		const res = await post(PNG);
		expect(res.statusCode).toBe(429);
		expect(res.headers["retry-after"]).toBeDefined();
	});

	test("hostile names stay out of the path", async () => {
		const res = await post(PNG, {
			"x-file-name": encodeURIComponent("../../../etc/cron.d/evil\u0000.png"),
		});
		expect(res.statusCode).toBe(200);
		expect(res.json().name).toBe("evil.png");
		expect(stored()[0]).toMatch(/^[0-9a-f]{32}\.png$/);
		expect(existsSync(join(dir, "etc"))).toBe(false);
	});
});

describe("GET /api/notes/files/:fileId", () => {
	const upload = async (body: Buffer, name: string) =>
		(await post(body, { "x-file-name": encodeURIComponent(name) })).json()
			.fileId as string;

	test("an image is shown inline with the safe headers", async () => {
		const id = await upload(PNG, "pic.png");
		const res = await get(id);
		expect(res.statusCode).toBe(200);
		expect(res.rawPayload).toEqual(PNG);
		expect(res.headers).toMatchObject({
			"content-type": "image/png",
			"content-disposition": `inline; filename="pic.png"; filename*=UTF-8''pic.png`,
			"x-content-type-options": "nosniff",
			"cache-control": "private, max-age=3600",
			"cross-origin-resource-policy": "same-origin",
		});
		expect(res.headers["content-security-policy"]).toContain("sandbox");
		expect(res.headers["content-length"]).toBe(String(PNG.length));
	});

	test("SVG and HTML are downloads of opaque bytes, never inline", async () => {
		const svg = Buffer.from(
			'<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>',
		);
		const id = await upload(svg, "logo.svg");
		const res = await get(id);
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("application/octet-stream");
		expect(res.headers["content-disposition"]).toMatch(
			/^attachment; filename="logo\.svg"/,
		);
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		const html = await upload(
			Buffer.from("<!doctype html><script>1</script>"),
			"page.html",
		);
		const res2 = await get(html);
		expect(res2.headers["content-type"]).toBe("application/octet-stream");
		expect(res2.headers["content-disposition"]).toMatch(/^attachment/);
	});

	test("a PDF is an attachment with a sanitised name", async () => {
		const id = await upload(Buffer.from("%PDF-1.7\nx"), 'Q3 "report".pdf');
		const res = await get(id);
		expect(res.headers["content-disposition"]).toMatch(
			/^attachment; filename="Q3 _report_\.pdf"; filename\*=UTF-8''/,
		);
	});

	test("unauthenticated is a 401", async () => {
		const id = await upload(PNG, "a.png");
		expect((await get(id, { cookie: "" })).statusCode).toBe(401);
	});

	test("cross-site and same-site fetches and foreign Origins are refused", async () => {
		const id = await upload(PNG, "a.png");
		expect((await get(id, { "sec-fetch-site": "cross-site" })).statusCode).toBe(
			403,
		);
		expect((await get(id, { "sec-fetch-site": "same-site" })).statusCode).toBe(
			403,
		);
		expect(
			(
				await get(id, {
					origin: "https://evil.example",
					"sec-fetch-site": "none",
				})
			).statusCode,
		).toBe(403);
	});

	test("without Sec-Fetch-Site only our own page's Referer or Origin passes", async () => {
		const id = await upload(PNG, "a.png");
		const bare = { "sec-fetch-site": "" };
		expect((await get(id, bare)).statusCode).toBe(403);
		expect(
			(await get(id, { ...bare, referer: "https://evil.example/x" }))
				.statusCode,
		).toBe(403);
		expect(
			(await get(id, { ...bare, referer: `${ORIGIN}/notes/abc` })).statusCode,
		).toBe(200);
		expect((await get(id, { ...bare, origin: ORIGIN })).statusCode).toBe(200);
	});

	test("a direct visit (Sec-Fetch-Site none) by the signed-in owner works", async () => {
		const id = await upload(PNG, "a.png");
		expect((await get(id, { "sec-fetch-site": "none" })).statusCode).toBe(200);
	});

	test.each(["zzzzzzzzzzzz", "..%2f..%2fetc%2fpasswd", "F00000000001", "x"])(
		"%s is a 404",
		async (id) => {
			expect((await get(id)).statusCode).toBe(404);
		},
	);

	test("feature off is 404, a down share is 503 without a local fallback", async () => {
		const id = await upload(PNG, "a.png");
		rootState = {
			kind: "down",
			share: "nas",
			warning: "The NAS share nas is not mounted",
		};
		const res = await get(id);
		expect(res.statusCode).toBe(503);
		expect(res.json().error).toMatch(/nas/);
		enabled = false;
		expect((await get(id)).statusCode).toBe(404);
	});
});

describe("GET /api/notes/files/:fileId when the client leaves while the file is being opened", () => {
	test("the stream that is handed back afterwards is destroyed, not left holding the file", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let asked = 0;
		const stream = new PassThrough();
		const solo = Fastify();
		registerNotesFiles(solo, {
			db,
			clock: () => 1_800_000_000_000,
			auth,
			networkOf: lanOf,
			csrf,
			policy,
			refusal,
			peerAddress: () => "127.0.0.1",
			enabled: () => true,
			tree,
			attachments: {
				open: async () => {
					asked++;
					await gate;
					return {
						name: "a.png",
						downloadName: "a.png",
						mime: "image/png",
						size: PNG.length,
						inline: true,
						stream,
					};
				},
			} as unknown as Attachments,
		});
		await solo.listen({ port: 0, host: "127.0.0.1" });
		try {
			const { port } = solo.server.address() as AddressInfo;
			const request = httpGet({
				port,
				host: "127.0.0.1",
				path: "/api/notes/files/abcdefghijkl",
				headers: { cookie: COOKIE, "sec-fetch-site": "same-origin" },
			});
			request.on("error", () => {});
			await vi.waitFor(() => expect(asked).toBe(1));
			request.destroy();
			// the server has seen the connection close before the file comes back
			await new Promise((resolve) => setTimeout(resolve, 100));
			release();
			await vi.waitFor(() => expect(stream.destroyed).toBe(true));
		} finally {
			await solo.close();
		}
	});
});
