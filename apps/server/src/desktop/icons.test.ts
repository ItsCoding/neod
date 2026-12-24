import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GatewayRoute } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { png, svg } from "./icon-fixtures.js";
import { iconLabelOf } from "./icon-label.js";
import type { UpstreamGet, UpstreamResponse } from "./icon-resolve.js";
import {
	DesktopIcons,
	LABEL_RECHECK_MS,
	NEGATIVE_TTL_MS,
	POSITIVE_TTL_MS,
	parseIconLabel,
	UNREACHABLE_TTL_MS,
} from "./icons.js";

const ID = "abcdefghij12";
const route = (over: Partial<GatewayRoute["upstream"]> = {}): GatewayRoute => ({
	id: ID,
	label: "nas",
	listener: "internal",
	owner: { kind: "app", id: "app000000001" },
	upstream: {
		host: "192.168.1.248",
		port: 9999,
		scheme: "http",
		tlsInsecure: false,
		...over,
	},
	access: { kind: "any" },
	auth: "neo",
	createdAt: 1,
	updatedAt: 1,
});

const html = (head: string): UpstreamResponse => ({
	status: 200,
	headers: { "content-type": "text/html" },
	body: Buffer.from(`<html><head>${head}</head></html>`),
	truncated: false,
});
const image = (body: Buffer): UpstreamResponse => ({
	status: 200,
	headers: {},
	body,
	truncated: false,
});
const missing: UpstreamResponse = {
	status: 404,
	headers: {},
	body: Buffer.alloc(0),
	truncated: false,
};

let now: number;
let routes: GatewayRoute[];
let table: Record<string, UpstreamResponse>;
let asked: string[];
let refuse: boolean;
let dir: string;
let errors: unknown[];

const get: UpstreamGet = async (_target, path) => {
	asked.push(path);
	await Promise.resolve();
	const hit = table[path];
	if (!hit && table["*down"]) throw new Error("ECONNREFUSED");
	return hit ?? missing;
};

const make = (withDir = false, label?: () => Promise<string | undefined>) =>
	new DesktopIcons({
		clock: () => now,
		route: (id) => routes.find((r) => r.id === id),
		assertUpstream: () => {
			if (refuse) throw new Error("upstream refused");
		},
		ownHost: () => "nas.lab.example.test",
		label,
		get,
		dir: withDir ? dir : undefined,
		onError: (e) => errors.push(e),
	});

/** Lets the background search finish. */
const settle = async (icons: DesktopIcons) => {
	await icons.get(ID);
};

beforeEach(() => {
	now = 1_800_000_000_000;
	routes = [route()];
	table = {
		"/": html('<link rel="icon" href="/i.png">'),
		"/i.png": image(png(64, 64)),
	};
	asked = [];
	refuse = false;
	errors = [];
	dir = mkdtempSync(join(tmpdir(), "neo-icons-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("DesktopIcons", () => {
	test("peek starts a search in the background and shows the icon once it is found", async () => {
		const icons = make();
		const first = icons.peek(routes[0] as GatewayRoute);
		expect(first).toEqual({ url: undefined, name: null });
		await settle(icons);
		const next = icons.peek(routes[0] as GatewayRoute);
		expect(next.url).toMatch(
			new RegExp(`^/api/desktop/icon/${ID}\\?v=[a-f0-9]{12}$`),
		);
		expect(asked).toEqual(["/", "/i.png"]);
	});

	test("held answers at once with what there is, and looks in the background", async () => {
		const icons = make();
		expect(icons.held(routes[0] as GatewayRoute)).toBeNull();
		await settle(icons);
		expect(
			icons.held(routes[0] as GatewayRoute)?.bytes.equals(png(64, 64)),
		).toBe(true);
		expect(asked).toEqual(["/", "/i.png"]);
		expect(
			icons.held({ ...route(), owner: { kind: "panel" } } as GatewayRoute),
		).toBeNull();
	});

	// what `held` gives is put into a page as it is
	test.each([
		["a picture larger than the limit", Buffer.alloc(256 * 1024 + 1, 1)],
		[
			"an SVG with a script",
			Buffer.from(
				'<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script></svg>',
			),
		],
		["a page", Buffer.from("<!doctype html><p>no picture</p>")],
	])("held gives nothing for %s", async (_, body) => {
		table["/i.png"] = image(body);
		const icons = make();
		await settle(icons);
		expect(icons.held(routes[0] as GatewayRoute)).toBeNull();
	});

	test("get serves the bytes with their sniffed type and a content hash", async () => {
		const icons = make();
		const got = await icons.get(ID);
		expect(got).toMatchObject({ mime: "image/png", kind: "png" });
		expect(got?.etag).toMatch(/^[a-f0-9]{64}$/);
		expect(got?.bytes.equals(png(64, 64))).toBe(true);
	});

	test("an unknown route id, a malformed id and a panel route have no icon and nothing is dialled", async () => {
		const icons = make();
		expect(await icons.get("zzzzzzzzzzzz")).toBeNull();
		expect(await icons.get("../../etc/pw")).toBeNull();
		routes = [{ ...route(), owner: { kind: "panel" } }];
		expect(await icons.get(ID)).toBeNull();
		expect(asked).toEqual([]);
	});

	test("a route whose upstream the policy refuses now is not dialled", async () => {
		const icons = make();
		refuse = true;
		expect(await icons.get(ID)).toBeNull();
		expect(asked).toEqual([]);
		// and the list is told "none" (not left waiting for an answer)
		expect(icons.peek(routes[0] as GatewayRoute).url).toBeNull();
	});

	test("at most one search per route runs at a time", async () => {
		const icons = make();
		const all = await Promise.all([
			icons.get(ID),
			icons.get(ID),
			icons.get(ID),
		]);
		expect(all.every((p) => p !== null)).toBe(true);
		icons.peek(routes[0] as GatewayRoute);
		icons.peek(routes[0] as GatewayRoute);
		expect(asked).toEqual(["/", "/i.png"]);
	});

	test("a picture is cached: no new dial before the positive lifetime ends, then it is refreshed while the old one is served", async () => {
		const icons = make();
		await settle(icons);
		now += POSITIVE_TTL_MS - 1;
		await icons.get(ID);
		expect(asked).toEqual(["/", "/i.png"]);
		now += 2;
		table["/i.png"] = image(png(128, 128));
		const stale = await icons.get(ID);
		// the stale picture is served at once
		expect(stale?.bytes.equals(png(64, 64))).toBe(true);
		await new Promise((r) => setTimeout(r, 20));
		const fresh = await icons.get(ID);
		expect(fresh?.bytes.equals(png(128, 128))).toBe(true);
	});

	test("nothing found is remembered for an hour (negative cache), an unreachable app for two minutes", async () => {
		table = { "/": html("") };
		const icons = make();
		expect(await icons.get(ID)).toBeNull();
		const dials = asked.length;
		icons.peek(routes[0] as GatewayRoute);
		now += NEGATIVE_TTL_MS - 1;
		expect(await icons.get(ID)).toBeNull();
		expect(asked).toHaveLength(dials);
		now += 2;
		expect(await icons.get(ID)).toBeNull();
		expect(asked.length).toBeGreaterThan(dials);

		table = { "*down": missing };
		const down = make();
		expect(await down.get(ID)).toBeNull();
		const before = asked.length;
		now += UNREACHABLE_TTL_MS - 1;
		await down.get(ID);
		expect(asked).toHaveLength(before);
		table = { "/favicon.ico": image(png()) };
		now += 2;
		expect((await down.get(ID))?.kind).toBe("png");
	});

	test("invalidateMissing makes the next look search again (an app that has just started answering)", async () => {
		table = { "/": html("") };
		const icons = make();
		expect(await icons.get(ID)).toBeNull();
		table["/favicon.ico"] = image(png());
		expect(await icons.get(ID)).toBeNull();
		icons.invalidateMissing(ID);
		expect((await icons.get(ID))?.kind).toBe("png");
	});

	test("a route whose upstream changed does not show the old picture", async () => {
		const icons = make();
		await settle(icons);
		expect(icons.peek(routes[0] as GatewayRoute).url).toMatch(
			/^\/api\/desktop\/icon\//,
		);
		routes = [route({ host: "192.168.1.249" })];
		expect(icons.peek(routes[0] as GatewayRoute)).toEqual({
			url: undefined,
			name: null,
		});
		await settle(icons);
		expect(icons.peek(routes[0] as GatewayRoute).url).toMatch(
			/^\/api\/desktop\/icon\//,
		);
	});

	test("a route whose server name changed does not show the old picture", async () => {
		routes = [route({ scheme: "https", serverName: "nas.example.com" })];
		const icons = make();
		await settle(icons);
		expect(icons.peek(routes[0] as GatewayRoute).url).toMatch(
			/^\/api\/desktop\/icon\//,
		);
		routes = [route({ scheme: "https", serverName: "other.example.com" })];
		expect(icons.peek(routes[0] as GatewayRoute).url).toBeUndefined();
	});

	test("the dial gets the server name of the route", async () => {
		routes = [route({ scheme: "https", serverName: "nas.example.com" })];
		const targets: unknown[] = [];
		const icons = new DesktopIcons({
			clock: () => now,
			route: (id) => routes.find((r) => r.id === id),
			assertUpstream: () => {},
			ownHost: () => undefined,
			get: async (target, path) => {
				targets.push(target);
				return get(target, path, {
					maxBytes: 1,
					accept: "",
					timeoutMs: 1,
				});
			},
			onError: (e) => errors.push(e),
		});
		await icons.get(ID);
		expect(targets[0]).toMatchObject({
			scheme: "https",
			serverName: "nas.example.com",
		});
	});

	test("a changed neo.icon label starts a new search within a minute, an unchanged one does not", async () => {
		table["/logo.png"] = image(png(48, 48));
		let label: string | undefined;
		const icons = make(false, async () => label);
		await settle(icons);
		expect(icons.peek(routes[0] as GatewayRoute).name).toBeNull();

		// within the minute the label is not read again
		label = "database";
		now += LABEL_RECHECK_MS - 1;
		icons.peek(routes[0] as GatewayRoute);
		await Promise.resolve();
		expect(icons.peek(routes[0] as GatewayRoute).name).toBeNull();

		// after it, the new label is noticed and searched for
		now += 2;
		icons.peek(routes[0] as GatewayRoute);
		await new Promise((r) => setTimeout(r, 20));
		expect(icons.peek(routes[0] as GatewayRoute).name).toBe("database");

		// an unchanged label costs no search
		asked = [];
		now += LABEL_RECHECK_MS + 1;
		icons.peek(routes[0] as GatewayRoute);
		await new Promise((r) => setTimeout(r, 20));
		expect(asked).toEqual([]);
	});

	test("a route that changes while its app is being asked keeps the answer out", async () => {
		const icons = make();
		const pending = icons.get(ID);
		routes = [route({ port: 9998 })];
		expect(await pending).toBeNull();
	});

	test("retain forgets the icons of routes that are gone", async () => {
		const icons = make(true);
		await settle(icons);
		expect(readdirSync(dir).sort()).toEqual([`${ID}.bin`, `${ID}.json`]);
		icons.retain(new Set());
		expect(readdirSync(dir)).toEqual([]);
		routes = [];
		expect(await icons.get(ID)).toBeNull();
	});

	test("the neo.icon label: a path is asked first, a built-in name is passed on, junk is ignored", async () => {
		table["/logo.png"] = image(png(48, 48));
		let label: string | undefined = "/logo.png";
		const icons = make(false, async () => label);
		expect((await icons.get(ID))?.bytes.equals(png(48, 48))).toBe(true);
		expect(asked[0]).toBe("/logo.png");

		label = "database";
		const named = make(false, async () => label);
		await settle(named);
		expect(named.peek(routes[0] as GatewayRoute).name).toBe("database");

		label = "http://evil.example/x.png";
		asked = [];
		const junk = make(false, async () => label);
		await settle(junk);
		expect(junk.peek(routes[0] as GatewayRoute).name).toBeNull();
		expect(asked).toEqual(["/", "/i.png"]);
	});

	test("parseIconLabel", () => {
		expect(parseIconLabel("/a/b.png")).toEqual({ path: "/a/b.png" });
		expect(parseIconLabel("  globe ")).toEqual({ builtin: "globe" });
		for (const bad of [
			"//evil.example/x",
			"/a\nb",
			"/a\\b",
			"Globe!",
			"",
			undefined,
		])
			expect(parseIconLabel(bad), String(bad)).toBeNull();
	});
});

describe("DesktopIcons refresh", () => {
	test("drops the cached picture and looks again at once, whatever the lifetime says", async () => {
		const icons = make(true);
		await settle(icons);
		const before = icons.peek(routes[0] as GatewayRoute).url;
		asked = [];
		table["/i.png"] = image(png(128, 128));
		expect(icons.refresh(ID)).toBe("nas");
		// nothing is known during the search (the list polls), then the new picture is there
		expect(icons.peek(routes[0] as GatewayRoute).url).toBeUndefined();
		await settle(icons);
		expect(asked).toEqual(["/", "/i.png"]);
		const fresh = await icons.get(ID);
		expect(fresh?.bytes.equals(png(128, 128))).toBe(true);
		expect(icons.peek(routes[0] as GatewayRoute).url).not.toBe(before);
	});

	test("also looks again for an app that had no icon (the negative lifetime is not waited for)", async () => {
		table = { "/": html("") };
		const icons = make();
		expect(await icons.get(ID)).toBeNull();
		table = {
			"/": html('<link rel="icon" href="/i.png">'),
			"/i.png": image(png(64, 64)),
		};
		icons.refresh(ID);
		await settle(icons);
		expect((await icons.get(ID))?.kind).toBe("png");
	});

	test("the files of the route on disk go too, so a restart does not bring the old picture back", async () => {
		const icons = make(true);
		await settle(icons);
		table["/i.png"] = image(png(32, 32));
		icons.refresh(ID);
		await settle(icons);
		asked = [];
		const after = make(true);
		expect((await after.get(ID))?.bytes.equals(png(32, 32))).toBe(true);
		expect(asked).toEqual([]);
	});

	test("one refresh per route every 30 seconds; the next one says how long to wait; routes are independent", async () => {
		const other: GatewayRoute = { ...route(), id: "zyxwvutsrq12", label: "b" };
		routes = [route(), other];
		const icons = make();
		icons.refresh(ID);
		now += 10_000;
		expect(() => icons.refresh(ID)).toThrowError(
			expect.objectContaining({
				code: "CONFLICT",
				message: expect.stringContaining("20 seconds"),
			}),
		);
		expect(icons.refresh(other.id)).toBe("b");
		now += 20_000;
		expect(icons.refresh(ID)).toBe("nas");
		await Promise.all([icons.get(ID), icons.get(other.id)]);
	});

	test("a refused refresh dials nothing", async () => {
		const icons = make();
		icons.refresh(ID);
		await settle(icons);
		asked = [];
		expect(() => icons.refresh(ID)).toThrow();
		await settle(icons);
		expect(asked).toEqual([]);
	});

	test("an unknown route, a malformed id and the panel route are NOT_FOUND and dial nothing", async () => {
		const icons = make();
		for (const bad of ["zzzzzzzzzzzz", "../../etc/pw", ""])
			expect(() => icons.refresh(bad)).toThrowError(
				expect.objectContaining({ code: "NOT_FOUND" }),
			);
		routes = [{ ...route(), owner: { kind: "panel" } }];
		expect(() => icons.refresh(ID)).toThrowError(
			expect.objectContaining({ code: "NOT_FOUND" }),
		);
		expect(asked).toEqual([]);
	});

	test("a route that the owner's policy refuses now is not dialled by a refresh either", async () => {
		const icons = make();
		refuse = true;
		icons.refresh(ID);
		await Promise.resolve();
		expect(await icons.get(ID)).toBeNull();
		expect(asked).toEqual([]);
	});
});

describe("DesktopIcons on disk", () => {
	test("an entry survives a restart without asking the app again", async () => {
		const one = make(true);
		await settle(one);
		asked = [];
		const two = make(true);
		const got = await two.get(ID);
		expect(got?.bytes.equals(png(64, 64))).toBe(true);
		expect(asked).toEqual([]);
	});

	test("a file on disk that is not a picture any more, or whose hash does not match, is ignored", async () => {
		const one = make(true);
		await settle(one);
		writeFileSync(join(dir, `${ID}.bin`), "<script>alert(1)</script>");
		asked = [];
		const two = make(true);
		const got = await two.get(ID);
		// searched again and replaced
		expect(asked).toEqual(["/", "/i.png"]);
		expect(got?.kind).toBe("png");
	});

	test("an SVG is stored and served as an SVG", async () => {
		table = {
			"/": html('<link rel="icon" href="/i.svg" type="image/svg+xml">'),
			"/i.svg": image(svg()),
		};
		const icons = make(true);
		expect((await icons.get(ID))?.mime).toBe("image/svg+xml");
	});
});

describe("iconLabelOf", () => {
	test("a map or a list label of the named service", () => {
		const map = `services:\n  web:\n    image: x\n    labels:\n      neo.icon: /static/logo.png\n  db:\n    labels:\n      neo.icon: database\n`;
		expect(iconLabelOf(map, "web")).toBe("/static/logo.png");
		expect(iconLabelOf(map, "db")).toBe("database");
		const list = `services:\n  web:\n    labels:\n      - "traefik.enable=true"\n      - "neo.icon=/logo.svg"\n`;
		expect(iconLabelOf(list, "web")).toBe("/logo.svg");
	});

	test("no label, no service, no compose file, not YAML", () => {
		expect(
			iconLabelOf("services:\n  web:\n    image: x\n", "web"),
		).toBeUndefined();
		expect(
			iconLabelOf("services:\n  web:\n    image: x\n", "db"),
		).toBeUndefined();
		expect(iconLabelOf("", "web")).toBeUndefined();
		expect(iconLabelOf(": : :\n\t- [", "web")).toBeUndefined();
		expect(
			iconLabelOf("services:\n  web:\n    labels:\n      neo.icon: 3\n", "web"),
		).toBeUndefined();
	});
});
