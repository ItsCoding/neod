import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import type { IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Answer, Transport } from "./fetch.js";
import { mockPng } from "./mock.js";
import {
	MAX_GALLERY,
	NONE_TTL_MS,
	README_TTL_MS,
	ReadmeService,
} from "./service.js";

const KEY = "coolify.demo";
const REPO = { owner: "o", name: "r" };
const RAW = "https://raw.githubusercontent.com/o/r/HEAD/";

let dir: string;
let now: number;
let asked: string[];
let routes: Map<string, () => Answer>;

const body = (
	status: number,
	headers: IncomingHttpHeaders,
	data: Buffer,
): Answer => ({
	status,
	headers,
	body: (async function* () {
		yield data;
	})(),
	destroy: () => {},
});
const textAnswer = (text: string) =>
	body(200, { "content-type": "text/plain; charset=utf-8" }, Buffer.from(text));
const imageAnswer = (data: Buffer, type = "image/png") =>
	body(200, { "content-type": type }, data);
const PNG = mockPng(8, 8, [10, 20, 30]);

const transport: Transport = async (url) => {
	asked.push(url.href);
	return (routes.get(url.href) ?? (() => body(404, {}, Buffer.alloc(0))))();
};
const service = () =>
	new ReadmeService({ dir, clock: () => now, get: { transport } });
const source = (documentation: string | null = null) => ({
	key: KEY as never,
	repo: REPO,
	documentation,
});
const files = () => readdirSync(join(dir, KEY)).sort();

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-readme-"));
	now = 1_800_000_000_000;
	asked = [];
	routes = new Map();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the README of a project", () => {
	test("fetches it, cleans it, keeps its images, and serves the second ask from the cache", async () => {
		routes.set(`${RAW}README.md`, () =>
			textAnswer(
				"# Demo\n\n![One](docs/one.png)\n\n<img src='docs/two.png' alt='Two'>\n\nWords.",
			),
		);
		routes.set(`${RAW}docs/one.png`, () => imageAnswer(PNG));
		routes.set(`${RAW}docs/two.png`, () => imageAnswer(PNG));
		const s = service();
		const first = await s.readme(source());
		expect(first).toMatchObject({
			state: "ok",
			stale: false,
			truncated: false,
			base: "https://github.com/o/r/blob/HEAD/",
			fetchedAt: now,
		});
		expect(first.markdown).toBe("# Demo\n\nWords.");
		expect(first.images.map((i) => i.alt)).toEqual(["One", "Two"]);
		for (const image of first.images)
			expect(image.src).toBe(`/api/catalog/readme-image/${KEY}/${image.id}`);
		const calls = asked.length;
		expect(await s.readme(source())).toEqual(first);
		expect(asked).toHaveLength(calls);
		// a new service on the same folder (a restart) reads the cache too
		expect(await service().readme(source())).toEqual(first);
		expect(asked).toHaveLength(calls);
	});

	test("serves a kept image by its id with the type its bytes have", async () => {
		routes.set(`${RAW}README.md`, () => textAnswer("![One](one.png)"));
		routes.set(`${RAW}one.png`, () => imageAnswer(PNG));
		const s = service();
		const [image] = (await s.readme(source())).images;
		const served = await s.image(KEY as never, image?.id ?? "");
		expect(served?.type).toBe("image/png");
		expect(served?.bytes.equals(PNG)).toBe(true);
		// the id is checked before any path is made
		for (const id of [
			"../readme",
			"readme.json",
			"0".repeat(16),
			"",
			"A".repeat(16),
		])
			expect(await s.image(KEY as never, id), id).toBeNull();
		expect(await s.image("coolify.other" as never, image?.id ?? "")).toBeNull();
	});

	test("asks again after a day, and keeps nothing of the images the new README does not name", async () => {
		routes.set(`${RAW}README.md`, () => textAnswer("![One](one.png)"));
		routes.set(`${RAW}one.png`, () => imageAnswer(PNG));
		routes.set(`${RAW}two.png`, () => imageAnswer(PNG));
		const s = service();
		await s.readme(source());
		expect(files()).toHaveLength(2);
		now += README_TTL_MS - 1;
		await s.readme(source());
		expect(asked.filter((a) => a.endsWith("README.md"))).toHaveLength(1);
		routes.set(`${RAW}README.md`, () => textAnswer("![Two](two.png)"));
		now += 2;
		const next = await s.readme(source());
		expect(next.images.map((i) => i.alt)).toEqual(["Two"]);
		expect(files()).toHaveLength(2); // readme.json and the one image
	});

	test("a repository without a README is `none`, asked again later; tries the usual names", async () => {
		const s = service();
		const first = await s.readme(source());
		expect(first).toMatchObject({ state: "none", markdown: "", images: [] });
		expect(asked.map((a) => a.slice(RAW.length))).toEqual([
			"README.md",
			"readme.md",
			"Readme.md",
			"README.markdown",
			"README",
		]);
		asked = [];
		await s.readme(source());
		expect(asked).toEqual([]);
		now += NONE_TTL_MS + 1;
		routes.set(`${RAW}readme.md`, () => textAnswer("now there is one"));
		expect((await s.readme(source())).state).toBe("ok");
	});

	test("offline with nothing kept says so and asks again soon, not at once", async () => {
		const failing: Transport = async (url) => {
			asked.push(url.href);
			throw new Error("getaddrinfo ENOTFOUND");
		};
		const s = new ReadmeService({
			dir,
			clock: () => now,
			get: { transport: failing },
		});
		expect((await s.readme(source())).state).toBe("offline");
		const calls = asked.length;
		await s.readme(source());
		expect(asked).toHaveLength(calls);
		now += 61_000;
		await s.readme(source());
		expect(asked.length).toBeGreaterThan(calls);
	});

	test("shows the kept README, marked as old, when it cannot be renewed", async () => {
		routes.set(`${RAW}README.md`, () => textAnswer("# Kept"));
		const s = service();
		await s.readme(source());
		now += README_TTL_MS + 1;
		routes.set(`${RAW}README.md`, () => {
			throw new Error("offline");
		});
		const view = await s.readme(source());
		expect(view).toMatchObject({
			state: "ok",
			stale: true,
			markdown: "# Kept",
		});
	});

	test("without a repository there is no README to ask for, and nothing is requested", async () => {
		const view = await service().readme({
			key: KEY as never,
			repo: null,
			documentation: null,
		});
		expect(view).toMatchObject({
			state: "no-source",
			markdown: "",
			images: [],
		});
		expect(asked).toEqual([]);
	});

	test("cuts a README at 512 KB and says so", async () => {
		routes.set(`${RAW}README.md`, () => textAnswer("x".repeat(600 * 1024)));
		const view = await service().readme(source());
		expect(view.truncated).toBe(true);
		expect(view.markdown.length).toBeLessThanOrEqual(512 * 1024);
	});

	test("refuses a README that is served as something else, such as HTML", async () => {
		routes.set(`${RAW}README.md`, () =>
			body(
				200,
				{ "content-type": "text/html" },
				Buffer.from("<script>x</script>"),
			),
		);
		expect((await service().readme(source())).state).toBe("offline");
	});
});

describe("the images of a README", () => {
	test("asks only the hosts of the list: no badge host, no private address, no other site", async () => {
		routes.set(`${RAW}README.md`, () =>
			textAnswer(
				[
					"![badge](https://img.shields.io/badge/a-b-green.png)",
					"![lan](https://192.168.1.10/a.png)",
					"![local](https://localhost/a.png)",
					"![meta](https://169.254.169.254/latest/meta-data/a.png)",
					"![plain](http://github.com/a.png)",
					"![other](https://example.org/a.png)",
					"![ok](docs/ok.png)",
				].join("\n"),
			),
		);
		routes.set(`${RAW}docs/ok.png`, () => imageAnswer(PNG));
		const view = await service().readme(source());
		expect(view.images.map((i) => i.alt)).toEqual(["ok"]);
		expect(asked.filter((a) => !a.startsWith(RAW))).toEqual([]);
	});

	test("the documentation host of the template is allowed for images, nothing else of that site", async () => {
		routes.set(`${RAW}README.md`, () =>
			textAnswer(
				"![site](https://docs.example.org/a.png) ![other](https://www.example.org/b.png)",
			),
		);
		routes.set("https://docs.example.org/a.png", () => imageAnswer(PNG));
		const view = await service().readme(
			source("https://docs.example.org/guide"),
		);
		expect(view.images.map((i) => i.alt)).toEqual(["site"]);
		expect(asked).not.toContain("https://www.example.org/b.png");
	});

	test("takes png, jpeg, gif and webp, and nothing that says or is something else", async () => {
		const jpeg = Buffer.from("ffd8ffe000104a46494600", "hex");
		const gif = Buffer.from("GIF89a\x01\x00\x01\x00", "latin1");
		const webp = Buffer.concat([
			Buffer.from("RIFF"),
			Buffer.alloc(4),
			Buffer.from("WEBPVP8 "),
		]);
		routes.set(`${RAW}README.md`, () =>
			textAnswer(
				["png", "jpg", "gif", "webp", "svg", "svgbytes", "lie", "html", "big"]
					.map((n) => `![${n}](${n}.x)`)
					.join("\n"),
			),
		);
		routes.set(`${RAW}png.x`, () => imageAnswer(PNG));
		routes.set(`${RAW}jpg.x`, () => imageAnswer(jpeg, "image/jpeg"));
		routes.set(`${RAW}gif.x`, () => imageAnswer(gif, "image/gif"));
		routes.set(`${RAW}webp.x`, () => imageAnswer(webp, "image/webp"));
		routes.set(`${RAW}svg.x`, () =>
			imageAnswer(
				Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
				"image/svg+xml",
			),
		);
		// an SVG sent as image/png: the bytes are not a PNG
		routes.set(`${RAW}svgbytes.x`, () =>
			imageAnswer(
				Buffer.from(
					"<svg xmlns='http://www.w3.org/2000/svg'><script>1</script></svg>",
				),
			),
		);
		// a PNG sent as image/jpeg: the header and the bytes disagree
		routes.set(`${RAW}lie.x`, () => imageAnswer(PNG, "image/jpeg"));
		routes.set(`${RAW}html.x`, () =>
			body(200, { "content-type": "text/html" }, Buffer.from("<html>")),
		);
		routes.set(`${RAW}big.x`, () =>
			imageAnswer(Buffer.concat([PNG, Buffer.alloc(3 * 1024 * 1024)])),
		);
		const view = await service().readme(source());
		expect(view.images.map((i) => i.alt)).toEqual([
			"png",
			"jpg",
			"gif",
			"webp",
		]);
		expect(
			files()
				.filter((f) => f !== "readme.json")
				.map((f) => f.split(".")[1])
				.sort(),
		).toEqual(["gif", "jpg", "png", "webp"]);
	});

	test("keeps at most twelve", async () => {
		const names = Array.from({ length: 20 }, (_, i) => `i${i}`);
		routes.set(`${RAW}README.md`, () =>
			textAnswer(names.map((n) => `![${n}](${n}.png)`).join("\n")),
		);
		for (const n of names) routes.set(`${RAW}${n}.png`, () => imageAnswer(PNG));
		const view = await service().readme(source());
		expect(view.images).toHaveLength(MAX_GALLERY);
		expect(view.images.map((i) => i.alt)).toEqual(names.slice(0, MAX_GALLERY));
	});

	test("an image that fails is left out; the README still shows", async () => {
		routes.set(`${RAW}README.md`, () =>
			textAnswer("![a](a.png) ![b](b.png)\n\nText"),
		);
		routes.set(`${RAW}a.png`, () => {
			throw new Error("reset");
		});
		routes.set(`${RAW}b.png`, () => imageAnswer(PNG));
		const view = await service().readme(source());
		expect(view.state).toBe("ok");
		expect(view.images.map((i) => i.alt)).toEqual(["b"]);
	});
});

describe("the size of the cache", () => {
	const folders = () => readdirSync(dir).sort();
	const bigPng = Buffer.concat([PNG, Buffer.alloc(5000)]);
	const keyed = (key: string) => ({
		key: key as never,
		repo: REPO,
		documentation: null,
	});
	const fetchApp = async (s: ReadmeService, key: string) => {
		routes.set(`${RAW}README.md`, () => textAnswer("![a](a.png)"));
		routes.set(`${RAW}a.png`, () => imageAnswer(bigPng));
		await s.readme(keyed(key));
	};
	const openedAt = (key: string, seconds: number) =>
		utimesSync(join(dir, key, "readme.json"), seconds, seconds);

	test("drops the app opened longest ago when the folder would grow over its limit", async () => {
		const s = new ReadmeService({
			dir,
			clock: () => now,
			get: { transport },
			maxBytes: 12_000,
		});
		await fetchApp(s, "coolify.one");
		openedAt("coolify.one", 1000);
		await fetchApp(s, "coolify.two");
		openedAt("coolify.two", 2000);
		expect(folders()).toEqual(["coolify.one", "coolify.two"]);
		await fetchApp(s, "coolify.three");
		// one and two together with three are over 12 KB: the oldest goes, the app just fetched stays
		expect(folders()).toEqual(["coolify.three", "coolify.two"]);
	});

	test("an app that was opened again is kept before one that was not", async () => {
		const s = new ReadmeService({
			dir,
			clock: () => now,
			get: { transport },
			maxBytes: 12_000,
		});
		await fetchApp(s, "coolify.one");
		openedAt("coolify.one", 1000);
		await fetchApp(s, "coolify.two");
		openedAt("coolify.two", 2000);
		await s.readme(keyed("coolify.one")); // from the cache: marks it as opened now
		await new Promise((resolve) => setTimeout(resolve, 50));
		await fetchApp(s, "coolify.three");
		expect(folders()).toEqual(["coolify.one", "coolify.three"]);
	});

	test("the folders of apps that left the catalog go", async () => {
		const s = service();
		await fetchApp(s, "coolify.one");
		await fetchApp(s, "coolify.two");
		await s.prune(new Set(["coolify.two"]));
		expect(folders()).toEqual(["coolify.two"]);
		await s.prune(new Set());
		expect(folders()).toEqual([]);
	});

	test("an empty or missing cache folder is no error", async () => {
		await expect(
			new ReadmeService({ dir: join(dir, "nowhere"), clock: () => now }).prune(
				new Set(),
			),
		).resolves.toBeUndefined();
	});
});
