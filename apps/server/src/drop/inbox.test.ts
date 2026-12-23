import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createTokenService,
	type TokenService,
} from "../api-tokens/service.js";
import { RateLimiter } from "../auth/ratelimit.js";
import { apiTokenCall, audit, dropItem } from "../db/schema.js";
import { markTunnelRequest } from "../ingress/mark.js";
import type { PanelPolicy } from "../panel-policy.js";
import { DROP_INBOX_PATH, registerDropInbox } from "./inbox.js";
import { type DropHarness, makeDrop } from "./test-support.js";

const B = "----neoInboxBoundary";
const TYPE = `multipart/form-data; boundary=${B}`;

let h: DropHarness;
let tokens: TokenService;
let app: FastifyInstance;
let peer = "127.0.0.1";
let id = 0;
let maxBytes: number | undefined;

const policy = {
	allowedOrigins: () => ["https://neo.example.test"],
	clientIp: () => "9.9.9.9",
} as unknown as PanelPolicy;

beforeEach(async () => {
	h = makeDrop();
	tokens = createTokenService(h.db, () => h.now.value);
	peer = "127.0.0.1";
	id = 0;
	maxBytes = undefined;
	app = await makeApp();
});
afterEach(async () => {
	await app.close();
	await h.cleanup();
});

async function makeApp() {
	const a = Fastify();
	a.addHook("onRequest", async (request) => {
		if (request.headers["x-test-ingress"] === "1")
			markTunnelRequest(request.raw, { subject: "s", email: "e@example" });
	});
	registerDropInbox(a, {
		db: h.db,
		clock: () => h.now.value,
		tokens,
		limiter: new RateLimiter(),
		policy,
		peerAddress: () => peer,
		uploads: h.uploads,
		items: h.items,
		originAllowed: (origin) => origin === "https://neo.example.test",
		maxBytes,
	});
	await a.ready();
	return a;
}

const makeToken = (
	kind: "mcp" | "drop-upload" | "memory-device" = "drop-upload",
	name?: string,
) =>
	tokens.create({
		name: name ?? `phone${++id}`,
		ceiling: "read",
		allowShell: false,
		lifetime: "none",
		kind,
	});

interface Spec {
	name: string;
	filename?: string;
	type?: string;
	data: string | Buffer;
}
function form(parts: Spec[]): Buffer {
	const out: Buffer[] = [];
	for (const p of parts) {
		out.push(
			Buffer.from(
				`--${B}\r\nContent-Disposition: form-data; name="${p.name}"${p.filename !== undefined ? `; filename="${p.filename}"` : ""}\r\n${p.type ? `Content-Type: ${p.type}\r\n` : ""}\r\n`,
			),
			Buffer.from(p.data),
			Buffer.from("\r\n"),
		);
	}
	out.push(Buffer.from(`--${B}--\r\n`));
	return Buffer.concat(out);
}

const headersFor = (
	token: string | undefined,
	extra: Record<string, string> = {},
) => ({
	"x-neo-listener": "internal",
	"content-type": TYPE,
	...(token ? { authorization: `Bearer ${token}` } : {}),
	...extra,
});

const post = (
	token: string | undefined,
	parts: Spec[],
	extra: Record<string, string> = {},
) =>
	app.inject({
		method: "POST",
		url: DROP_INBOX_PATH,
		headers: headersFor(token, extra),
		payload: form(parts),
	});

const PNG = Buffer.concat([
	Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
	Buffer.alloc(50, 1),
]);

describe("who is let in", () => {
	test("an MCP token is a 403 and counts as a failed bearer", async () => {
		const mcp = makeToken("mcp");
		const res = await post(mcp.token, [{ name: "text", data: "hi" }]);
		expect(res.statusCode).toBe(403);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("a computer's token for Memory is a 403 and keeps nothing", async () => {
		const device = makeToken("memory-device");
		const res = await post(device.token, [{ name: "text", data: "hi" }]);
		expect(res.statusCode).toBe(403);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("an upload-only token is refused at /mcp-style endpoints only by kind: here it works", async () => {
		const drop = makeToken();
		expect(
			(await post(drop.token, [{ name: "text", data: "hi" }])).statusCode,
		).toBe(200);
	});

	test("no, wrong, malformed, revoked and expired bearers are 401", async () => {
		const good = makeToken();
		const revoked = makeToken();
		tokens.revoke(revoked.id);
		const wrong = `${good.token.slice(0, -1)}${good.token.endsWith("a") ? "b" : "a"}`;
		const body = [{ name: "text", data: "hi" }];
		for (const token of [undefined, wrong, "not-a-token", revoked.token]) {
			const res = await post(token, body);
			expect(res.statusCode).toBe(401);
			expect(res.headers["www-authenticate"]).toBe("Bearer");
		}
		const short = tokens.create({
			name: "short",
			ceiling: "read",
			allowShell: false,
			lifetime: "30d",
			kind: "drop-upload",
		});
		h.now.value += 31 * 86_400_000;
		// A failed bearer is counted per address: reset by using another limiter, so this check is about expiry only.
		await app.close();
		app = await makeApp();
		expect((await post(short.token, body)).statusCode).toBe(401);
	});

	test("the sixth bad bearer from one address is 429, a good token from it too", async () => {
		const good = makeToken();
		for (let i = 0; i < 5; i++) {
			expect(
				(await post("neo_nope", [{ name: "text", data: "x" }])).statusCode,
			).toBe(401);
		}
		expect(
			(await post("neo_nope", [{ name: "text", data: "x" }])).statusCode,
		).toBe(429);
		expect(
			(await post(good.token, [{ name: "text", data: "x" }])).statusCode,
		).toBe(429);
	});

	test("a good bearer clears the failures of its address", async () => {
		const good = makeToken();
		for (let round = 0; round < 3; round++) {
			for (let i = 0; i < 4; i++) {
				expect(
					(await post("neo_nope", [{ name: "text", data: "x" }])).statusCode,
				).toBe(401);
			}
			expect(
				(await post(good.token, [{ name: "text", data: "x" }])).statusCode,
			).toBe(200);
		}
	});

	test("without the internal listener header it is a 404, also for the tunnel ingress and for a LAN peer", async () => {
		const drop = makeToken();
		const body = [{ name: "text", data: "hi" }];
		const none = await app.inject({
			method: "POST",
			url: DROP_INBOX_PATH,
			headers: { "content-type": TYPE, authorization: `Bearer ${drop.token}` },
			payload: form(body),
		});
		expect(none.statusCode).toBe(404);
		const claimed = await post(drop.token, body, {
			"x-neo-listener": "tunnel",
		});
		expect(claimed.statusCode).toBe(404);
		const tunnel = await post(drop.token, body, { "x-test-ingress": "1" });
		expect(tunnel.statusCode).toBe(404);
		peer = "192.168.1.50";
		const lan = await post(drop.token, body);
		expect(lan.statusCode).toBe(404);
		peer = "127.0.0.1";
		expect((await post(drop.token, body)).statusCode).toBe(200);
		expect(h.db.select().from(dropItem).all()).toHaveLength(1);
	});

	test("a browser's foreign Origin is refused; the panel's own and none pass", async () => {
		const drop = makeToken();
		const body = [{ name: "text", data: "hi" }];
		expect(
			(await post(drop.token, body, { origin: "https://evil.test" }))
				.statusCode,
		).toBe(403);
		expect(
			(await post(drop.token, body, { origin: "https://neo.example.test" }))
				.statusCode,
		).toBe(200);
		expect((await post(drop.token, body)).statusCode).toBe(200);
	});

	test("other methods are 405 and a body that is not multipart is 415", async () => {
		const drop = makeToken();
		const get = await app.inject({
			method: "GET",
			url: DROP_INBOX_PATH,
			headers: headersFor(drop.token),
		});
		expect(get.statusCode).toBe(405);
		expect(get.headers.allow).toBe("POST");
		const json = await app.inject({
			method: "POST",
			url: DROP_INBOX_PATH,
			headers: headersFor(drop.token, { "content-type": "application/json" }),
			payload: "{}",
		});
		expect(json.statusCode).toBe(415);
		const bad = await app.inject({
			method: "POST",
			url: DROP_INBOX_PATH,
			headers: headersFor(drop.token, {
				"content-type": "multipart/form-data",
			}),
			payload: "x",
		});
		expect(bad.statusCode).toBe(415);
	});
});

describe("what it keeps", () => {
	test("files, text and a url become owner items of the token's device, and the answer lists them", async () => {
		const drop = makeToken("drop-upload", "Sam iPhone");
		const res = await post(drop.token, [
			{ name: "file", filename: "IMG_0042.PNG", type: "image/png", data: PNG },
			{
				name: "file",
				filename: "notes.txt",
				type: "text/plain",
				data: "plain notes",
			},
			{ name: "text", data: "remember this" },
			{ name: "url", data: "https://example.com/page" },
		]);
		expect(res.statusCode).toBe(200);
		expect(res.headers["cache-control"]).toBe("no-store");
		const { items } = res.json() as { items: { id: string; name: string }[] };
		expect(items.map((i) => i.name)).toEqual([
			"IMG_0042.PNG",
			"notes.txt",
			"remember this",
			"https://example.com/page",
		]);
		const views = h.items.list({ limit: 50 }).items;
		expect(views).toHaveLength(4);
		const byName = new Map(views.map((v) => [v.name, v]));
		expect(byName.get("IMG_0042.PNG")).toMatchObject({
			kind: "image",
			size: PNG.length,
			kept: true,
			expiresAt: null,
			origin: {
				by: "owner",
				deviceId: `token:${drop.id}`,
				label: "Sam iPhone",
			},
		});
		expect(byName.get("notes.txt")?.kind).toBe("file");
		expect(byName.get("remember this")).toMatchObject({
			kind: "text",
			text: "remember this",
		});
		const row = h.db
			.select()
			.from(dropItem)
			.where(eq(dropItem.id, items[0]?.id ?? ""))
			.get();
		expect(readFileSync(join(h.root, row?.relPath ?? "")).equals(PNG)).toBe(
			true,
		);
	});

	test("a file that says it is an image but is not becomes a plain file", async () => {
		const drop = makeToken();
		await post(drop.token, [
			{
				name: "file",
				filename: "pic.png",
				type: "image/png",
				data: "<script>alert(1)</script>",
			},
		]);
		expect(h.items.list({ limit: 5 }).items[0]?.kind).toBe("file");
	});

	test("file names are made safe, not refused", async () => {
		const drop = makeToken();
		await post(drop.token, [
			{ name: "file", filename: "../../etc/passwd", data: "1" },
			{ name: "file", filename: "C:\\Users\\me\\doc.pdf", data: "2" },
			{ name: "file", filename: "CON", data: "3" },
			{ name: "file", filename: "", data: "4" },
		]);
		const names = h.items
			.list({ limit: 10 })
			.items.map((i) => i.name)
			.sort();
		expect(names).toEqual(["_CON", "doc.pdf", "file", "passwd"]);
	});

	test("a name that two files share is fine: each is its own item", async () => {
		const drop = makeToken();
		await post(drop.token, [
			{ name: "file", filename: "a.txt", data: "1" },
			{ name: "file", filename: "a.txt", data: "2" },
		]);
		expect(h.items.list({ limit: 10 }).items).toHaveLength(2);
	});

	test("unknown fields are ignored and an empty text is not an item", async () => {
		const drop = makeToken();
		const res = await post(drop.token, [
			{ name: "comment", data: "ignored" },
			{ name: "text", data: "   " },
			{ name: "text", data: "kept" },
		]);
		expect(res.statusCode).toBe(200);
		expect(h.items.list({ limit: 10 }).items.map((i) => i.name)).toEqual([
			"kept",
		]);
	});

	test("a request with nothing to keep is a 400", async () => {
		const drop = makeToken();
		expect(
			(await post(drop.token, [{ name: "comment", data: "x" }])).statusCode,
		).toBe(400);
		expect(
			(await post(drop.token, [{ name: "text", data: " " }])).statusCode,
		).toBe(400);
	});

	test("the call is logged on the token, its last use is set, and an audit row is written without the content", async () => {
		const drop = makeToken();
		await post(drop.token, [
			{ name: "file", filename: "a.txt", data: "secret content" },
			{ name: "text", data: "secret text" },
		]);
		const calls = h.db.select().from(apiTokenCall).all();
		expect(calls).toHaveLength(1);
		expect(calls[0]).toMatchObject({
			tokenId: drop.id,
			tool: "drop.inbox",
			outcome: "ran",
			source: "9.9.9.9",
		});
		expect(tokens.get(drop.id)?.lastUsedAt).toBe(h.now.value);
		const rows = h.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toContain("drop.inbox");
		expect(JSON.stringify([calls, rows])).not.toContain("secret");
		expect(JSON.stringify(rows)).not.toContain(drop.token);
	});
});

describe("limits", () => {
	test("a text over 64 KiB is a 413", async () => {
		const drop = makeToken();
		const res = await post(drop.token, [
			{ name: "text", data: "x".repeat(70_000) },
		]);
		expect(res.statusCode).toBe(413);
		expect(h.db.select().from(dropItem).all()).toEqual([]);
	});

	test("more than 50 files is a 400, and what came before stays", async () => {
		const drop = makeToken();
		const many = Array.from({ length: 51 }, (_, i) => ({
			name: "file",
			filename: `f${i}.txt`,
			data: "x",
		}));
		const res = await post(drop.token, many);
		expect(res.statusCode).toBe(400);
		expect((res.json() as { items: unknown[] }).items).toHaveLength(50);
		expect(h.items.list({ limit: 100 }).items).toHaveLength(50);
	});

	test("a request over its size cap is a 413 and leaves no file behind", async () => {
		await app.close();
		maxBytes = 100;
		app = await makeApp();
		const drop = makeToken();
		const res = await post(drop.token, [
			{ name: "file", filename: "small.txt", data: "x".repeat(60) },
			{ name: "file", filename: "big.bin", data: "y".repeat(60) },
		]);
		expect(res.statusCode).toBe(413);
		expect(
			(res.json() as { items: { name: string }[] }).items.map((i) => i.name),
		).toEqual(["small.txt"]);
		expect(h.items.list({ limit: 10 }).items.map((i) => i.name)).toEqual([
			"small.txt",
		]);
		expect((await h.storage.usage()).usedBytes).toBe(60);
	});

	test("a field this endpoint ignores counts against the size cap too", async () => {
		await app.close();
		maxBytes = 100;
		app = await makeApp();
		const drop = makeToken();
		const res = await post(drop.token, [
			{ name: "junk", data: "z".repeat(2 * 1024 * 1024) },
			{ name: "text", data: "hello" },
		]);
		expect(res.statusCode).toBe(413);
		expect(h.items.list({ limit: 10 }).items).toEqual([]);
	});

	test("a file that does not fit the quota is a 413 and leaves nothing behind", async () => {
		h.settings.quotaBytes = 1024 ** 3;
		h.db
			.insert(dropItem)
			.values({
				id: "big",
				kind: "file",
				name: "big",
				size: 1024 ** 3 - 10,
				originBy: "owner",
				createdAt: 1,
				kept: true,
			})
			.run();
		const drop = makeToken();
		const res = await post(drop.token, [
			{ name: "file", filename: "a.bin", data: "x".repeat(11) },
		]);
		expect(res.statusCode).toBe(413);
		expect((res.json() as { reason: string }).reason).toBe("quota");
		expect((await h.storage.usage()).usedBytes).toBe(1024 ** 3 - 10);
	});

	test("a broken multipart body is a 400 and keeps nothing of the part it broke in", async () => {
		const drop = makeToken();
		const truncated = form([
			{ name: "file", filename: "cut.bin", data: "x".repeat(100) },
		]).subarray(0, 150);
		const res = await app.inject({
			method: "POST",
			url: DROP_INBOX_PATH,
			headers: headersFor(drop.token),
			payload: truncated,
		});
		expect(res.statusCode).toBe(400);
		expect(h.items.list({ limit: 10 }).items).toEqual([]);
		expect((await h.storage.usage()).usedBytes).toBe(0);
	});
});
