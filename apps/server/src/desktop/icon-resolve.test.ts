import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DESKTOP_ICON } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { fastestOf, gif, ico, png, svg } from "./icon-fixtures.js";
import {
	decodeDataUri,
	dialUpstream,
	findIcon,
	ICON_LIMITS,
	iconLinksOf,
	pathAtUpstream,
	rankLinks,
	type Site,
	type UpstreamGet,
	type UpstreamResponse,
} from "./icon-resolve.js";

const TARGET = {
	host: "192.168.1.248",
	port: 9999,
	scheme: "http" as const,
	tlsInsecure: false,
};
const SITE: Site = { target: TARGET, ownHost: "nas.lab.example.test" };

const html = (head: string): UpstreamResponse => ({
	status: 200,
	headers: { "content-type": "text/html; charset=utf-8" },
	body: Buffer.from(
		`<!doctype html><html><head>${head}</head><body></body></html>`,
	),
	truncated: false,
});
const image = (body: Buffer): UpstreamResponse => ({
	status: 200,
	headers: { "content-type": "image/png" },
	body,
	truncated: false,
});
const redirect = (location: string, status = 302): UpstreamResponse => ({
	status,
	headers: { location },
	body: Buffer.alloc(0),
	truncated: false,
});
const missing: UpstreamResponse = {
	status: 404,
	headers: {},
	body: Buffer.from("not found"),
	truncated: false,
};

/** A fake upstream: a table of path to response, and the list of paths that were asked for. */
function upstream(table: Record<string, UpstreamResponse>) {
	const asked: string[] = [];
	const get: UpstreamGet = async (target, path) => {
		// the dial is always the pinned address
		expect(target).toEqual(TARGET);
		asked.push(path);
		return table[path] ?? missing;
	};
	return { get, asked };
}

describe("iconLinksOf and rankLinks", () => {
	test("only icon links of the head count, entities are decoded, comments are skipped", () => {
		const links = iconLinksOf(`<html><head>
			<link rel="stylesheet" href="/a.css">
			<link rel="icon" href="/i.png?a=1&amp;b=2" sizes="32x32" type="image/png">
			<!-- <link rel="icon" href="/commented.png"> -->
			<link href='/apple.png' rel='apple-touch-icon' sizes='180x180'>
			<link rel="shortcut icon" href=/short.ico>
			<link rel="mask-icon" href="/mask.svg">
			<link rel="icon">
			</head><body><link rel="icon" href="/body.png"></body></html>`);
		expect(links.map((l) => l.href)).toEqual([
			"/i.png?a=1&b=2",
			"/apple.png",
			"/short.ico",
		]);
	});

	test("the largest sensible size comes first; a vector counts as large; small ones last", () => {
		const links = iconLinksOf(
			[
				'<link rel="icon" href="/16.png" sizes="16x16">',
				'<link rel="icon" href="/512.png" sizes="512x512">',
				'<link rel="icon" href="/192.png" sizes="192x192">',
				'<link rel="icon" href="/4096.png" sizes="4096x4096">',
				'<link rel="icon" href="/v.svg" sizes="any" type="image/svg+xml">',
			].join(""),
		);
		expect(rankLinks(links).map((l) => l.href)).toEqual([
			"/v.svg",
			"/512.png",
			"/192.png",
			"/4096.png",
			"/16.png",
		]);
	});
});

describe("iconLinksOf: tolerant, and linear in the page", () => {
	test("upper-case tags and attributes, quotes with a '>' inside, odd spacing", () => {
		const links = iconLinksOf(
			`<HEAD><LINK REL="ICON" HREF="/a.png" TITLE="a > b"><link\n rel = "icon"\thref = '/b.png'/></HEAD>`,
		);
		expect(links.map((l) => l.href)).toEqual(["/a.png", "/b.png"]);
	});

	test("nothing after </head> or <body> counts, and an unclosed comment ends the scan", () => {
		expect(
			iconLinksOf(
				"<head><link rel=icon href=/a.png></head><link rel=icon href=/b.png>",
			).map((l) => l.href),
		).toEqual(["/a.png"]);
		expect(
			iconLinksOf(
				"<link rel=icon href=/a.png><!-- <link rel=icon href=/b.png>",
			).map((l) => l.href),
		).toEqual(["/a.png"]);
	});

	test("an inline data: icon of a few KB is a link; a tag with no end ends the scan; more tags than the limit are not followed", () => {
		const inline = `data:image/png;base64,${"A".repeat(3000)}`;
		expect(
			iconLinksOf(`<link rel="icon" href="${inline}">`).map((l) => l.href),
		).toEqual([inline]);
		// a tag longer than the limit has no end within it: nothing after it counts either
		const long = `<link rel="icon" href="/${"a".repeat(ICON_LIMITS.MAX_TAG)}.png"><link rel="icon" href="/b.png">`;
		expect(iconLinksOf(long)).toEqual([]);
		const many = '<link rel="icon" href="/x.png">'.repeat(
			ICON_LIMITS.MAX_TAGS + 50,
		);
		expect(iconLinksOf(many)).toHaveLength(ICON_LIMITS.MAX_TAGS);
	});

	const SIZE = 256 * 1024;
	const pathological = (size: number): [string, string][] => [
		["<link repeated, never closed", "<link ".repeat(size / 6)],
		["<link and a quote never closed", '<link a="'.repeat(size / 9)],
		["<link and a long attribute list", `<link ${"a ".repeat(size / 2)}>`],
		[
			"<link and a long attribute list that ends",
			`<link ${"a ".repeat(30000)}rel=icon href=/x.png>`,
		],
		["<link and a long value", `<link rel="icon" href="${"a".repeat(size)}">`],
		[
			"<link and a long value that ends",
			`<link rel="icon" href="${"&amp;".repeat(10000)}">`,
		],
		["<link and many quoted blanks", `<link ${'a=" " '.repeat(10000)}>`],
		[
			"<link repeated with a long tag each",
			`${`<link ${"a ".repeat(500)}>`.repeat(size / 1000)}`,
		],
		["<!-- repeated", "<!--".repeat(size / 4)],
		["empty comments", "<!---->".repeat(size / 7)],
		["< repeated", "<".repeat(size)],
		["<link/ repeated", "<link/".repeat(size / 6)],
		["entities", "&#".repeat(size / 2)],
		["equals signs", `<link ${"=".repeat(size)}>`],
		["quotes", `<link ${`"'`.repeat(size / 2)}>`],
		["sizes", `<link rel=icon href=/x sizes="${"1x".repeat(size / 2)}">`],
		["rel", `<link rel="${"icon ".repeat(size / 5)}" href=/x>`],
	];

	// the page is read for 64 KB in the server; the scan itself is checked at 1 MB too
	for (const size of [64 * 1024, SIZE, 1024 * 1024]) {
		test.each(pathological(size))(
			`%s: under 150 ms for ${size / 1024} KB`,
			(_name, text) => {
				expect(fastestOf(() => iconLinksOf(text))).toBeLessThan(150);
			},
		);
	}

	test("a huge data: reference and a media type without end are cheap and refused", () => {
		const noComma = `data:${"a".repeat(SIZE)}`;
		const huge = `data:image/png;base64,${"A".repeat(DESKTOP_ICON.MAX_BYTES * 3)}`;
		const longHead = `data:${";".repeat(SIZE)},x`;
		const started = performance.now();
		expect(decodeDataUri(noComma)).toBeNull();
		expect(decodeDataUri(huge)).toBeNull();
		expect(decodeDataUri(longHead)).toBeNull();
		expect(performance.now() - started).toBeLessThan(150);
	});
});

describe("decodeDataUri", () => {
	test("base64 and percent-encoded payloads, any case, blanks around the media type", () => {
		expect(decodeDataUri("data:image/png;base64,aGk=")?.toString()).toBe("hi");
		expect(decodeDataUri("DATA:image/png; BASE64 ,aGk=")?.toString()).toBe(
			"hi",
		);
		expect(decodeDataUri("data:text/plain,h%69")?.toString()).toBe("hi");
		expect(decodeDataUri("data:,hi")?.toString()).toBe("hi");
		expect(decodeDataUri("data:image/png;base64x,aGk=")?.toString()).toBe(
			"aGk=",
		);
		expect(decodeDataUri("data:image/png")).toBeNull();
		expect(decodeDataUri("http://a/b")).toBeNull();
	});
});

describe("pathAtUpstream: where a reference may lead", () => {
	test("relative and same-site absolute references become a path at the pinned upstream", () => {
		expect(pathAtUpstream("/icon.png", "/", SITE)).toBe("/icon.png");
		expect(pathAtUpstream("img/i.png?v=2", "/web/index.html", SITE)).toBe(
			"/web/img/i.png?v=2",
		);
		expect(pathAtUpstream("http://192.168.1.248:9999/x.png", "/", SITE)).toBe(
			"/x.png",
		);
		// the app spells its own public name: the path is used, at the pinned address
		expect(
			pathAtUpstream("https://nas.lab.example.test/static/x.png", "/", SITE),
		).toBe("/static/x.png");
	});

	test("another host, another port, loopback, link-local, other schemes and credentials are dropped", () => {
		for (const ref of [
			"http://127.0.0.1/x.png",
			"http://127.0.0.1:9999/x.png",
			"http://169.254.169.254/latest/meta-data/",
			"http://192.168.1.248:22/x.png",
			"https://evil.example/x.png",
			"//evil.example/x.png",
			"http://user:pw@192.168.1.248:9999/x.png",
			"javascript:alert(1)",
			"file:///etc/passwd",
			"ftp://192.168.1.248/x.png",
			"gopher://192.168.1.248:9999/",
		])
			expect(pathAtUpstream(ref, "/", SITE), ref).toBeNull();
	});
});

describe("findIcon: the order", () => {
	test("the page's links come first, best size first, then /favicon.ico, then /apple-touch-icon.png", async () => {
		const { get, asked } = upstream({
			"/": html(
				'<link rel="icon" href="/small.png" sizes="16x16"><link rel="apple-touch-icon" href="/big.png" sizes="180x180">',
			),
			"/big.png": image(png(180, 180)),
			"/small.png": image(png(16, 16)),
			"/favicon.ico": image(ico()),
		});
		const found = await findIcon(SITE, get);
		expect(found.icon?.kind).toBe("png");
		expect(found.icon?.bytes.equals(png(180, 180))).toBe(true);
		expect(asked).toEqual(["/", "/big.png"]);
	});

	test("a link that is not a picture is skipped for the next one, then the well-known paths", async () => {
		const { get, asked } = upstream({
			"/": html('<link rel="icon" href="/login.png">'),
			"/login.png": html("<title>login</title>"),
			"/favicon.ico": missing,
			"/apple-touch-icon.png": image(png(180, 180)),
		});
		const found = await findIcon(SITE, get);
		expect(found.icon?.kind).toBe("png");
		expect(asked).toEqual([
			"/",
			"/login.png",
			"/favicon.ico",
			"/apple-touch-icon.png",
		]);
	});

	test("no links: /favicon.ico", async () => {
		const { get, asked } = upstream({
			"/": html("<title>x</title>"),
			"/favicon.ico": image(ico()),
		});
		const found = await findIcon(SITE, get);
		expect(found.icon?.kind).toBe("ico");
		expect(asked).toEqual(["/", "/favicon.ico"]);
	});

	test("a page that is not HTML has no links, but the well-known paths are still asked", async () => {
		const { get, asked } = upstream({
			"/": {
				status: 200,
				headers: { "content-type": "application/json" },
				body: Buffer.from('{"link":"<link rel=icon href=/x.png>"}'),
				truncated: false,
			},
			"/favicon.ico": image(gif()),
		});
		const found = await findIcon(SITE, get);
		expect(found.icon?.kind).toBe("gif");
		expect(asked).toEqual(["/", "/favicon.ico"]);
	});

	test("an explicit path (the neo.icon label) comes before everything", async () => {
		const { get, asked } = upstream({
			"/assets/logo.png": image(png(64, 64)),
			"/": html('<link rel="icon" href="/other.png">'),
		});
		const found = await findIcon(SITE, get, "/assets/logo.png");
		expect(found.icon?.kind).toBe("png");
		expect(asked).toEqual(["/assets/logo.png"]);
	});

	test("nothing found: no icon, and whether the app answered", async () => {
		const answering = upstream({ "/": html("") });
		expect(await findIcon(SITE, answering.get)).toEqual({
			icon: null,
			reachable: true,
		});
		const silent: UpstreamGet = async () => {
			throw new Error("ECONNREFUSED");
		};
		expect(await findIcon(SITE, silent)).toEqual({
			icon: null,
			reachable: false,
		});
	});
});

describe("findIcon: hrefs", () => {
	test("relative, absolute (same site) and data: hrefs", async () => {
		const rel = upstream({
			"/web/": html('<link rel="icon" href="img/i.png">'),
			"/": redirect("/web/"),
			"/web/img/i.png": image(png()),
		});
		expect((await findIcon(SITE, rel.get)).icon?.kind).toBe("png");
		expect(rel.asked).toEqual(["/", "/web/", "/web/img/i.png"]);

		const abs = upstream({
			"/": html('<link rel="icon" href="http://192.168.1.248:9999/a/i.png">'),
			"/a/i.png": image(png()),
		});
		expect((await findIcon(SITE, abs.get)).icon?.kind).toBe("png");

		const encoded = png().toString("base64");
		const data = upstream({
			"/": html(`<link rel="icon" href="data:image/png;base64,${encoded}">`),
		});
		const found = await findIcon(SITE, data.get);
		expect(found.icon?.kind).toBe("png");
		// nothing was fetched for the data: link, only the page (and no well-known path was needed)
		expect(data.asked).toEqual(["/"]);

		const vector = upstream({
			"/": html(
				`<link rel="icon" href="data:image/svg+xml;utf8,${encodeURIComponent(svg().toString())}">`,
			),
		});
		expect((await findIcon(SITE, vector.get)).icon?.kind).toBe("svg");
	});

	test("a data: link is only used if it decodes to an allowed picture within the cap", async () => {
		const notAPicture = Buffer.from("<script>alert(1)</script>").toString(
			"base64",
		);
		const tooBig = Buffer.concat([
			png(),
			Buffer.alloc(DESKTOP_ICON.MAX_BYTES),
		]).toString("base64");
		for (const href of [
			`data:text/html;base64,${notAPicture}`,
			`data:image/png;base64,${notAPicture}`,
			`data:image/png;base64,${tooBig}`,
			"data:image/png;base64,@@@@",
		]) {
			const { get, asked } = upstream({
				"/": html(`<link rel="icon" href="${href}">`),
			});
			expect((await findIcon(SITE, get)).icon, href.slice(0, 40)).toBeNull();
			// the data link did not make the server ask for anything else but the well-known paths
			expect(asked).toEqual(["/", "/favicon.ico", "/apple-touch-icon.png"]);
		}
	});

	test("other schemes are refused", async () => {
		for (const href of [
			"javascript:alert(1)",
			"file:///etc/passwd",
			"ftp://192.168.1.248/i.png",
			"blob:http://192.168.1.248:9999/1",
		]) {
			const { get, asked } = upstream({
				"/": html(`<link rel="icon" href="${href}">`),
			});
			expect((await findIcon(SITE, get)).icon).toBeNull();
			expect(asked).toEqual(["/", "/favicon.ico", "/apple-touch-icon.png"]);
		}
	});
});

describe("findIcon: no SSRF", () => {
	test("a link or redirect to another host, loopback or a link-local address is never fetched", async () => {
		const seen: string[] = [];
		const get: UpstreamGet = async (target, path) => {
			seen.push(`${target.host}:${target.port}${path}`);
			if (path === "/")
				return html(
					[
						'<link rel="icon" href="http://127.0.0.1:8080/panel.png" sizes="512x512">',
						'<link rel="icon" href="http://169.254.169.254/latest/meta-data/iam" sizes="256x256">',
						'<link rel="icon" href="https://evil.example/i.png" sizes="128x128">',
						'<link rel="icon" href="//10.0.0.9/x.png" sizes="96x96">',
					].join(""),
				);
			if (path === "/favicon.ico") return redirect("http://169.254.169.254/");
			return missing;
		};
		const found = await findIcon(SITE, get);
		expect(found.icon).toBeNull();
		// every request went to the pinned address and nowhere else
		expect(seen.every((s) => s.startsWith("192.168.1.248:9999/"))).toBe(true);
		expect(seen).toEqual([
			"192.168.1.248:9999/",
			"192.168.1.248:9999/favicon.ico",
			"192.168.1.248:9999/apple-touch-icon.png",
		]);
	});

	test("a redirect off the site ends the request; a redirect loop is cut", async () => {
		const away = upstream({
			"/": redirect("https://login.example/"),
			"/favicon.ico": image(ico()),
		});
		expect((await findIcon(SITE, away.get)).icon?.kind).toBe("ico");
		expect(away.asked).toEqual(["/", "/favicon.ico"]);

		const loop = upstream({
			"/": redirect("/a"),
			"/a": redirect("/b"),
			"/b": redirect("/c"),
			"/c": redirect("/d"),
			"/d": redirect("/"),
		});
		expect((await findIcon(SITE, loop.get)).icon).toBeNull();
		// the page: 1 + REDIRECTS requests, then the two well-known paths
		expect(loop.asked.slice(0, ICON_LIMITS.REDIRECTS + 1)).toEqual([
			"/",
			"/a",
			"/b",
			"/c",
		]);
	});
});

describe("findIcon: caps", () => {
	test("a picture over the cap is not accepted; a truncated read is not accepted", async () => {
		const { get } = upstream({
			"/": html('<link rel="icon" href="/i.png">'),
			"/i.png": { ...image(png()), truncated: true },
		});
		expect((await findIcon(SITE, get)).icon).toBeNull();
		const big = upstream({
			"/": html('<link rel="icon" href="/i.png">'),
			"/i.png": image(
				Buffer.concat([png(), Buffer.alloc(DESKTOP_ICON.MAX_BYTES)]),
			),
		});
		expect((await findIcon(SITE, big.get)).icon).toBeNull();
	});

	test("the page is read for at most 64 KB", async () => {
		const limits: number[] = [];
		const get: UpstreamGet = async (_target, path, options) => {
			if (path === "/") limits.push(options.maxBytes);
			return missing;
		};
		await findIcon(SITE, get);
		expect(limits).toEqual([64 * 1024]);
	});

	test("a non-200 answer with a picture body is not an icon", async () => {
		const { get } = upstream({
			"/": html('<link rel="icon" href="/i.png">'),
			"/i.png": { ...image(png()), status: 404 },
		});
		expect((await findIcon(SITE, get)).icon).toBeNull();
	});

	test("only a few links are tried", async () => {
		const links = Array.from(
			{ length: 10 },
			(_, i) =>
				`<link rel="icon" href="/${i}.png" sizes="${64 + i}x${64 + i}">`,
		).join("");
		const { get, asked } = upstream({ "/": html(links) });
		await findIcon(SITE, get);
		expect(
			asked.filter((p) => p.endsWith(".png") && p !== "/apple-touch-icon.png"),
		).toHaveLength(ICON_LIMITS.CANDIDATES);
	});
});

describe("dialUpstream (a real socket)", () => {
	let server: Server | undefined;
	afterEach(async () => {
		await new Promise((r) => (server ? server.close(r) : r(null)));
		server = undefined;
	});
	async function listen(handler: Parameters<typeof createServer>[1]) {
		server = createServer(handler);
		await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
		return (server.address() as AddressInfo).port;
	}

	test("sends nothing but the front-door headers, and reads up to the limit", async () => {
		const seen: Record<string, unknown>[] = [];
		const port = await listen((req, res) => {
			seen.push(req.headers);
			res.writeHead(200, { "content-type": "image/png" });
			res.end(Buffer.alloc(10_000, 1));
		});
		const got = await dialUpstream(
			{ host: "127.0.0.1", port, scheme: "http", tlsInsecure: false },
			"/i.png",
			{ maxBytes: 1000, accept: "image/*", timeoutMs: 2000 },
		);
		expect(got.truncated).toBe(true);
		expect(got.body.length).toBe(1000);
		expect(Object.keys(seen[0] ?? {}).sort()).toEqual([
			"accept",
			"accept-encoding",
			"connection",
			"host",
		]);
	});

	test("a whole small body is returned complete", async () => {
		const port = await listen((_req, res) => {
			res.writeHead(200);
			res.end("hello");
		});
		const got = await dialUpstream(
			{ host: "127.0.0.1", port, scheme: "http", tlsInsecure: false },
			"/",
			{ maxBytes: 1000, accept: "*/*", timeoutMs: 2000 },
		);
		expect(got).toMatchObject({ status: 200, truncated: false });
		expect(got.body.toString()).toBe("hello");
	});

	test("an upstream that never answers is cut at the timeout", async () => {
		const port = await listen(() => {
			// never answers
		});
		const started = Date.now();
		await expect(
			dialUpstream(
				{ host: "127.0.0.1", port, scheme: "http", tlsInsecure: false },
				"/",
				{ maxBytes: 1000, accept: "*/*", timeoutMs: 200 },
			),
		).rejects.toThrow();
		expect(Date.now() - started).toBeLessThan(3000);
	});

	test("an upstream that sends headers and then stalls is cut at the timeout", async () => {
		const port = await listen((_req, res) => {
			res.writeHead(200);
			res.write("partial");
			// never ends
		});
		const started = Date.now();
		await expect(
			dialUpstream(
				{ host: "127.0.0.1", port, scheme: "http", tlsInsecure: false },
				"/",
				{ maxBytes: 1000, accept: "*/*", timeoutMs: 200 },
			),
		).rejects.toThrow();
		expect(Date.now() - started).toBeLessThan(3000);
	});
});
