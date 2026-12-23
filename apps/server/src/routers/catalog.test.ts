import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fastify from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { checkoutIcons, fetchCoolify } from "../catalog/fetch.js";
import { registerCatalogIconRoute } from "../catalog/icon-route.js";
import { locationOf } from "../catalog/locations.js";
import type { Answer, Transport } from "../catalog/readme/fetch.js";
import { mockPng } from "../catalog/readme/mock.js";
import { registerReadmeImageRoute } from "../catalog/readme/route.js";
import { ReadmeService } from "../catalog/readme/service.js";
import { CatalogService } from "../catalog/service.js";
import type { Context } from "../context.js";
import { type StackHarness, stackHarness } from "../stacks/test-support.js";
import { locationsOf } from "./catalog.js";
import { appRouter } from "./index.js";

let h: StackHarness;
let catalog: CatalogService;
let srv: string;

beforeEach(async () => {
	h = stackHarness();
	srv = join(h.dirs.base, "srv");
	mkdirSync(srv);
	const source = { dir: "", mock: true };
	catalog = new CatalogService({
		db: h.db,
		clock: () => h.now.value,
		fetch: () =>
			fetchCoolify({
				...source,
				exec: async () => {
					throw new Error("no git in a test");
				},
			}),
		icon: checkoutIcons(source),
		validate: (input, o) => h.service.validate(input, o),
		onError: () => {},
	});
	await catalog.refresh();
});
afterEach(async () => {
	await catalog.stop();
	await h.close();
});

const signedOut = {
	session: null,
	services: {},
	deps: { auth: { isActive: () => false } },
	csrf: { valid: () => false },
	csrfHeader: undefined,
} as unknown as Context;

function signedIn(withCatalog = true): Context {
	return {
		session: { id: "s1", ownerId: "owner" },
		peer: "127.0.0.1",
		ip: "127.0.0.1",
		network: "lan",
		services: withCatalog ? { catalog, stacks: h.service, jobs: h.jobs } : {},
		deps: {
			db: h.db,
			clock: () => h.now.value,
			host: h.host,
			auth: { isActive: () => true },
			catalog: { localRoot: srv },
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		refusal: () => undefined,
	} as unknown as Context;
}
const caller = (ctx: Context = signedIn()) => appRouter.createCaller(ctx);

describe("the local disk the App Store offers", () => {
	test("is /srv/data while that folder is there: no stack folder and nothing of neod's lies in it", async () => {
		// a test cannot make /srv/data: the folder of the test stands in for it, the rules are the same
		const ctx = signedIn();
		const locations = await locationsOf({
			...ctx,
			services: {},
			deps: { ...ctx.deps, catalog: { localRoot: srv } },
		} as Context);
		expect(locations.find((l) => l.id === "local")?.path).toBe(srv);
		expect(locationOf(locations, `${srv}/gallery/photos`)).not.toBeNull();
		for (const path of [
			"/srv",
			srv,
			`${srv}/../stacks/other`,
			"/srv/stacks/other",
			"/srv/neo-state/x",
		])
			expect(locationOf(locations, path), path).toBeNull();
	});

	test("is not offered on a host without /srv/data (a fresh install no longer makes it)", async () => {
		const ctx = signedIn();
		const locations = await locationsOf({
			...ctx,
			services: {},
			deps: { ...ctx.deps, catalog: { localRoot: join(srv, "missing") } },
		} as Context);
		expect(locations.some((l) => l.id === "local")).toBe(false);
	});
});

const preview = (over: Record<string, unknown> = {}) => ({
	key: "coolify.demo-gallery",
	name: "gallery",
	values: { ADMIN_EMAIL: "owner@example.org" },
	folders: [],
	...over,
});

describe("catalog router", () => {
	test("every procedure needs a session", async () => {
		const c = caller(signedOut);
		for (const call of [
			() => c.catalog.list(),
			() => c.catalog.get({ key: "coolify.demo-gallery" }),
			() => c.catalog.refresh(),
			() => c.catalog.context(),
			() => c.catalog.preview(preview()),
		])
			await expect(call()).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("is unavailable without the docker feature", async () => {
		await expect(caller(signedIn(false)).catalog.list()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});

	test("list, get and an audited refresh", async () => {
		const c = caller();
		const list = await c.catalog.list();
		expect(list.apps.map((a) => a.key)).toEqual([
			"coolify.demo-gallery",
			"coolify.docker-panel",
			"coolify.old-app",
			"coolify.signed-keys",
			"coolify.starter-files",
			"coolify.web-server",
		]);
		expect(
			(await c.catalog.get({ key: "coolify.demo-gallery" })).compose,
		).toContain("gallery-photos");
		await expect(c.catalog.get({ key: "coolify.nope" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		// the answer comes at once, the refresh runs on and the audit row is written when it ends
		expect(await c.catalog.refresh()).toEqual({ started: true });
		expect((await c.catalog.list()).refreshing).toBe(true);
		await catalog.refresh();
		expect((await c.catalog.list()).refreshing).toBe(false);
		expect(
			h.db.$client.prepare("select action, target from audit").all(),
		).toEqual([{ action: "catalog.refresh", target: "6 apps" }]);
	});

	test("pressing Refresh twice during one refresh writes one audit row", async () => {
		const c = caller();
		await c.catalog.refresh();
		await c.catalog.refresh();
		await catalog.refresh();
		expect(
			h.db.$client.prepare("select action, target from audit").all(),
		).toEqual([{ action: "catalog.refresh", target: "6 apps" }]);
	});

	test("a press that joins a refresh nobody started writes the row, a second press none", async () => {
		const c = caller();
		const daily = catalog.refresh();
		await c.catalog.refresh();
		await c.catalog.refresh();
		await daily;
		expect(
			h.db.$client.prepare("select action, target from audit").all(),
		).toEqual([{ action: "catalog.refresh", target: "6 apps" }]);
	});

	test("a template's category is the store's own, and its original category and tags stay searchable", async () => {
		const c = caller();
		const list = await c.catalog.list();
		const gallery = list.apps.find((a) => a.key === "coolify.demo-gallery");
		// `media` is the store's `photos`, `development` its `developer`
		expect(gallery).toMatchObject({ category: "photos" });
		expect(gallery?.tags).toEqual(["photo", "gallery", "backup", "media"]);
		const signed = list.apps.find((a) => a.key === "coolify.signed-keys");
		expect(signed).toMatchObject({ category: "developer" });
		expect(signed?.tags).toEqual(["api", "development"]);
		const details = await c.catalog.get({ key: "coolify.signed-keys" });
		expect(details).toMatchObject({
			category: "developer",
			tags: ["api", "development"],
		});
	});

	test("context lists the places for folders", async () => {
		const context = await caller().catalog.context();
		expect(context).toMatchObject({ homeSuffix: null, zones: [] });
		expect(context.locations[0]).toMatchObject({
			id: "local",
			path: srv,
		});
		expect(context.locations[0]?.freeBytes).toBeGreaterThan(0);
	});

	test("preview checks what would be installed and returns no value", async () => {
		const check = await caller().catalog.preview(
			preview({
				folders: [
					{ id: "gallery:/usr/src/photos", path: join(srv, "data/gallery") },
				],
			}),
		);
		expect(check.issues.filter((i) => i.severity === "error")).toEqual([]);
		expect(check.issues.filter((i) => i.code === "variable")).toEqual([]);
		// by name, as `docker compose config` prints the services
		expect(check.services.map((s) => s.name)).toEqual(["db", "gallery"]);
		expect(check.compose).toContain(join(srv, "data/gallery"));
		expect(JSON.stringify(check)).not.toContain("owner@example.org");
		expect(h.service.store.list()).toEqual([]);
	});

	test("preview reports a socket mount", async () => {
		const check = await caller().catalog.preview(
			preview({ key: "coolify.docker-panel", values: {} }),
		);
		expect(check.risks).toContain("docker_socket");
	});

	test.each([
		["a manual app", { key: "coolify.signed-keys", values: {} }],
		[
			"a folder outside the places",
			{ folders: [{ id: "gallery:/usr/src/photos", path: "/etc" }] },
		],
		["an unknown setting", { values: { ADMIN_EMAIL: "a@b.example", X: "y" } }],
		["a missing required value", { values: {} }],
	])("preview refuses %s", async (_what, over) => {
		await expect(caller().catalog.preview(preview(over))).rejects.toMatchObject(
			{ code: "BAD_REQUEST" },
		);
	});
});

describe("catalog icons", () => {
	function app() {
		const server = fastify();
		registerCatalogIconRoute(server, {
			auth: {
				validate: (cookie: string) =>
					cookie === "neo_session=ok" ? { id: "s1" } : null,
				isActive: () => true,
			} as never,
			networkOf: () => "lan",
			catalog: () => catalog,
		});
		return server;
	}
	const get = async (path: string, cookie = "neo_session=ok") => {
		const server = app();
		const reply = await server.inject({
			url: path,
			headers: cookie ? { cookie } : {},
		});
		await server.close();
		return reply;
	};

	test("serves the stored icon with headers that let nothing run", async () => {
		const reply = await get("/api/catalog/icon/coolify.demo-gallery");
		expect(reply.statusCode).toBe(200);
		expect(reply.headers["content-type"]).toBe("image/png");
		expect(reply.headers["content-security-policy"]).toBe(
			"sandbox; default-src 'none'",
		);
		expect(reply.headers["x-content-type-options"]).toBe("nosniff");
		expect(reply.body).toContain("PNG");
	});

	test("needs a session", async () => {
		for (const cookie of ["", "neo_session=no"])
			expect(
				(await get("/api/catalog/icon/coolify.demo-gallery", cookie))
					.statusCode,
			).toBe(401);
	});

	test.each(["coolify.nope", "coolify.docker-panel", "..%2F..%2Fetc%2Fpasswd"])(
		"answers 404 for %s",
		async (key) => {
			expect((await get(`/api/catalog/icon/${key}`)).statusCode).toBe(404);
		},
	);
});

describe("the details page of an app", () => {
	test("links to the project, its documentation and the template it came from", async () => {
		const gallery = await caller().catalog.get({ key: "coolify.demo-gallery" });
		expect(gallery.links).toEqual({
			repo: "https://github.com/example/demo-gallery",
			documentation: "https://github.com/example/demo-gallery",
			template:
				"https://github.com/coollabsio/coolify/blob/main/templates/compose/demo-gallery.yaml",
		});
		// a template without a documentation address and without a ghcr.io image names no repository
		const panel = await caller().catalog.get({ key: "coolify.docker-panel" });
		expect(panel.links).toMatchObject({ repo: null, documentation: null });
	});

	test("an app stored before the documentation was read still opens", async () => {
		const row = h.db.$client
			.prepare("select manifest from catalog_app where key = ?")
			.get("coolify.demo-gallery") as { manifest: string };
		const old = JSON.parse(row.manifest);
		old.documentation = undefined;
		old.templateFile = undefined;
		h.db.$client
			.prepare("update catalog_app set manifest = ? where key = ?")
			.run(JSON.stringify(old), "coolify.demo-gallery");
		const details = await caller().catalog.get({ key: "coolify.demo-gallery" });
		expect(details).toMatchObject({
			documentation: null,
			links: { repo: null, documentation: null, template: null },
		});
		expect(
			(await caller().catalog.readme({ key: "coolify.demo-gallery" })).state,
		).toBe("no-source");
	});

	test("without the README service the page says so: offline for a known repository, none for an unknown", async () => {
		const c = caller();
		expect(
			await c.catalog.readme({ key: "coolify.demo-gallery" }),
		).toMatchObject({
			state: "offline",
			markdown: "",
			images: [],
		});
		expect(
			await c.catalog.readme({ key: "coolify.docker-panel" }),
		).toMatchObject({
			state: "no-source",
		});
		await expect(
			c.catalog.readme({ key: "coolify.nope" }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("needs a session", async () => {
		await expect(
			caller(signedOut).catalog.readme({ key: "coolify.demo-gallery" }),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});
});

describe("the README of an app and its images", () => {
	const PNG = mockPng(16, 16, [1, 2, 3]);
	let readmeDir: string;
	let withReadme: CatalogService;

	beforeEach(() => {
		readmeDir = mkdtempSync(join(tmpdir(), "neo-readme-route-"));
		const reply = (type: string, data: Buffer): Answer => ({
			status: 200,
			headers: { "content-type": type },
			body: (async function* () {
				yield data;
			})(),
			destroy: () => {},
		});
		const transport: Transport = async (url) =>
			url.pathname.endsWith("/README.md")
				? reply(
						"text/plain",
						Buffer.from("# Gallery\n\n![shot](shot.png)\n\nHello."),
					)
				: url.pathname.endsWith("/shot.png")
					? reply("image/png", PNG)
					: {
							status: 404,
							headers: {},
							body: (async function* () {})(),
							destroy: () => {},
						};
		withReadme = new CatalogService({
			db: h.db,
			clock: () => h.now.value,
			fetch: () => {
				throw new Error("not used");
			},
			icon: async () => null,
			onError: () => {},
			readme: new ReadmeService({
				dir: readmeDir,
				clock: () => h.now.value,
				get: { transport },
			}),
		});
	});
	afterEach(() => rmSync(readmeDir, { recursive: true, force: true }));

	const ctx = (): Context =>
		({
			...signedIn(),
			services: { catalog: withReadme, stacks: h.service, jobs: h.jobs },
		}) as unknown as Context;

	function server() {
		const s = fastify();
		registerReadmeImageRoute(s, {
			auth: {
				validate: (cookie: string) =>
					cookie === "neo_session=ok" ? { id: "s1" } : null,
				isActive: () => true,
			} as never,
			networkOf: () => "lan",
			readme: () => withReadme.readmeService,
		});
		return s;
	}

	test("the README is fetched for the page, with its images under this server", async () => {
		const view = await caller(ctx()).catalog.readme({
			key: "coolify.demo-gallery",
		});
		expect(view).toMatchObject({
			state: "ok",
			markdown: "# Gallery\n\nHello.",
		});
		expect(view.images).toHaveLength(1);
		const [image] = view.images;
		expect(image?.src).toMatch(
			/^\/api\/catalog\/readme-image\/coolify\.demo-gallery\/[0-9a-f]{16}$/,
		);
		const s = server();
		const ok = await s.inject({
			url: image?.src ?? "",
			headers: { cookie: "neo_session=ok" },
		});
		expect(ok.statusCode).toBe(200);
		expect(ok.headers["content-type"]).toBe("image/png");
		expect(ok.headers["x-content-type-options"]).toBe("nosniff");
		expect(ok.headers["content-security-policy"]).toBe(
			"sandbox; default-src 'none'",
		);
		expect(ok.headers["cross-origin-resource-policy"]).toBe("same-origin");
		expect(Buffer.from(ok.rawPayload).equals(PNG)).toBe(true);
		await s.close();
	});

	test("the image route needs a session and serves only kept images by their id", async () => {
		const view = await caller(ctx()).catalog.readme({
			key: "coolify.demo-gallery",
		});
		const id = view.images[0]?.id ?? "";
		const s = server();
		const at = (path: string, cookie = "neo_session=ok") =>
			s.inject({ url: path, headers: cookie ? { cookie } : {} });
		expect(
			(await at(`/api/catalog/readme-image/coolify.demo-gallery/${id}`, ""))
				.statusCode,
		).toBe(401);
		expect(
			(
				await at(
					`/api/catalog/readme-image/coolify.demo-gallery/${id}`,
					"neo_session=no",
				)
			).statusCode,
		).toBe(401);
		for (const path of [
			`/api/catalog/readme-image/coolify.nope/${id}`,
			"/api/catalog/readme-image/coolify.demo-gallery/0000000000000000",
			"/api/catalog/readme-image/coolify.demo-gallery/readme.json",
			"/api/catalog/readme-image/coolify.demo-gallery/..%2Freadme.json",
			"/api/catalog/readme-image/..%2F..%2Fetc/passwd",
		])
			expect((await at(path)).statusCode, path).toBe(404);
		await s.close();
	});
});
