import type { GatewayRoute } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lanOf } from "../../test/signin.js";
import { png, svg } from "./icon-fixtures.js";
import type { UpstreamGet, UpstreamResponse } from "./icon-resolve.js";
import { registerIconRoute } from "./icon-route.js";
import { DesktopIcons } from "./icons.js";

const ID = "abcdefghij12";
const route: GatewayRoute = {
	id: ID,
	label: "nas",
	listener: "internal",
	owner: { kind: "app", id: "app000000001" },
	upstream: {
		host: "192.168.1.248",
		port: 9999,
		scheme: "http",
		tlsInsecure: false,
	},
	access: { kind: "any" },
	auth: "neo",
	createdAt: 1,
	updatedAt: 1,
};

let app: FastifyInstance;
let table: Record<string, UpstreamResponse>;
let asked: string[];
let enabled: boolean;

const get: UpstreamGet = async (_target, path) => {
	asked.push(path);
	return (
		table[path] ?? {
			status: 404,
			headers: {},
			body: Buffer.alloc(0),
			truncated: false,
		}
	);
};

beforeEach(async () => {
	table = {};
	asked = [];
	enabled = true;
	const icons = new DesktopIcons({
		clock: () => 1_800_000_000_000,
		route: (id) => (id === ID ? route : undefined),
		assertUpstream: () => {},
		ownHost: () => undefined,
		get,
	});
	app = Fastify();
	registerIconRoute(app, {
		networkOf: lanOf,
		auth: {
			validate: (cookie: string) =>
				cookie === "neo_session=good"
					? { id: "s1", ownerId: "owner", expiresAt: Date.now() + 1e6 }
					: null,
			isActive: () => true,
		} as never,
		icons: () => (enabled ? icons : undefined),
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
});

const fetchIcon = (
	id = ID,
	headers: Record<string, string> = {},
	cookie: string | null = "neo_session=good",
) =>
	app.inject({
		method: "GET",
		url: `/api/desktop/icon/${id}`,
		headers: { ...(cookie ? { cookie } : {}), ...headers },
	});

const page = (head: string): UpstreamResponse => ({
	status: 200,
	headers: { "content-type": "text/html" },
	body: Buffer.from(`<html><head>${head}</head></html>`),
	truncated: false,
});
const file = (
	body: Buffer,
	headers: Record<string, string> = {},
): UpstreamResponse => ({
	status: 200,
	headers,
	body,
	truncated: false,
});

describe("GET /api/desktop/icon/<routeId>", () => {
	test("no session, a forged cookie: 401 and the upstream is never asked", async () => {
		expect((await fetchIcon(ID, {}, null)).statusCode).toBe(401);
		expect((await fetchIcon(ID, {}, "neo_session=forged")).statusCode).toBe(
			401,
		);
		expect(asked).toEqual([]);
	});

	test("unknown, malformed and not-a-route ids: 404, and nothing is dialled", async () => {
		expect((await fetchIcon("zzzzzzzzzzzz")).statusCode).toBe(404);
		expect((await fetchIcon("..%2F..%2Fetc")).statusCode).toBe(404);
		expect((await fetchIcon("ABCDEFGHIJ12")).statusCode).toBe(404);
		expect(asked).toEqual([]);
	});

	test("the feature off: 404", async () => {
		table["/favicon.ico"] = file(png());
		enabled = false;
		expect((await fetchIcon()).statusCode).toBe(404);
		expect(asked).toEqual([]);
	});

	test("a route with no icon: 404 that is not cached", async () => {
		const res = await fetchIcon();
		expect(res.statusCode).toBe(404);
		expect(res.headers["cache-control"]).toBe("no-store");
	});

	test("only the panel's own image loads: another site, a navigation or a frame is refused", async () => {
		table["/favicon.ico"] = file(png());
		const refused: Record<string, string>[] = [
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-site": "same-site" },
			{ "sec-fetch-site": "none" },
			{ "sec-fetch-site": "same-origin", "sec-fetch-dest": "document" },
			{ "sec-fetch-site": "same-origin", "sec-fetch-dest": "iframe" },
			{ "sec-fetch-site": "same-origin", "sec-fetch-dest": "script" },
		];
		for (const headers of refused)
			expect(
				(await fetchIcon(ID, headers)).statusCode,
				JSON.stringify(headers),
			).toBe(403);
		expect(
			(
				await fetchIcon(ID, {
					"sec-fetch-site": "same-origin",
					"sec-fetch-dest": "image",
				})
			).statusCode,
		).toBe(200);
	});

	test("the answer is the sniffed picture with headers of the server's own, none of the app's", async () => {
		table["/"] = page('<link rel="icon" href="/logo.png">');
		table["/logo.png"] = file(png(64, 64), {
			// the app lies and tries to reflect headers
			"content-type": "text/html",
			"set-cookie": "evil=1",
			"x-evil": "1",
			"content-security-policy": "default-src *",
			"access-control-allow-origin": "*",
		});
		const res = await fetchIcon(ID, { "sec-fetch-dest": "image" });
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("image/png");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.headers["content-security-policy"]).toBe(
			"default-src 'none'; sandbox; frame-ancestors 'none'",
		);
		expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
		expect(res.headers["cache-control"]).toMatch(/^private, max-age=\d+$/);
		expect(res.headers["set-cookie"]).toBeUndefined();
		expect(res.headers["x-evil"]).toBeUndefined();
		expect(res.headers["access-control-allow-origin"]).toBeUndefined();
		expect(res.rawPayload.equals(png(64, 64))).toBe(true);
	});

	test("an If-None-Match that matches gets a 304", async () => {
		table["/favicon.ico"] = file(png());
		const first = await fetchIcon();
		const etag = String(first.headers.etag);
		expect(etag).toMatch(/^"[a-f0-9]{64}"$/);
		const again = await fetchIcon(ID, { "if-none-match": etag });
		expect(again.statusCode).toBe(304);
	});

	test("HTML or a script served as 'icon.png' is never served", async () => {
		table["/"] = page('<link rel="icon" href="/icon.png">');
		table["/icon.png"] = file(
			Buffer.from("<script>alert(document.cookie)</script>"),
			{
				"content-type": "image/png",
			},
		);
		table["/favicon.ico"] = file(
			Buffer.from("<html><body>login</body></html>"),
			{
				"content-type": "image/x-icon",
			},
		);
		expect((await fetchIcon()).statusCode).toBe(404);
	});

	test("a script-bearing SVG is refused; a clean SVG is served as an image under a sandboxing policy", async () => {
		table["/"] = page('<link rel="icon" href="/x.svg" type="image/svg+xml">');
		table["/x.svg"] = file(
			svg(
				'<script>fetch("/trpc/x",{credentials:"include"})</script><circle r="4"/>',
			),
			{ "content-type": "image/svg+xml" },
		);
		expect((await fetchIcon()).statusCode).toBe(404);

		// a fresh instance: the refusal above is cached
		table["/x.svg"] = file(svg(), { "content-type": "image/svg+xml" });
		await app.close();
		const icons = new DesktopIcons({
			clock: () => 1_800_000_000_000,
			route: (id) => (id === ID ? route : undefined),
			assertUpstream: () => {},
			ownHost: () => undefined,
			get,
		});
		app = Fastify();
		registerIconRoute(app, {
			networkOf: lanOf,
			auth: {
				validate: () => ({
					id: "s1",
					ownerId: "owner",
					expiresAt: Date.now() + 1e6,
				}),
				isActive: () => true,
			} as never,
			icons: () => icons,
		});
		await app.ready();
		const res = await fetchIcon(ID, { "sec-fetch-dest": "image" });
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
		expect(res.headers["content-security-policy"]).toContain(
			"default-src 'none'",
		);
		expect(res.headers["content-security-policy"]).toContain("sandbox");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		// and as a document (opened in a tab, or framed) it is refused outright
		expect(
			(
				await fetchIcon(ID, {
					"sec-fetch-dest": "document",
					"sec-fetch-site": "none",
				})
			).statusCode,
		).toBe(403);
	});
});
