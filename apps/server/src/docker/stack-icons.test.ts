import { createHash } from "node:crypto";
import { DESKTOP_ICON, type GatewayRoute } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Transport } from "../catalog/readme/fetch.js";
import type { CatalogService } from "../catalog/service.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { gif, jpeg, png, svg, webp } from "../desktop/icon-fixtures.js";
import type { DesktopIcons } from "../desktop/icons.js";
import { safeLookup } from "../iso/ssrf.js";
import {
	inlineInput,
	opId,
	type StackHarness,
	stackHarness,
	waitFor,
} from "../stacks/test-support.js";
import {
	type IconSource,
	StackIcons,
	type StackIconsDeps,
	storeIconSource,
	webIconSource,
	wireStackIcons,
} from "./stack-icons.js";

const ID = "abcdefghij12";
const sha = (value: Buffer | string) =>
	createHash("sha256").update(value).digest("hex");

let db: Db;
beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => {
	db.$client.close();
});

const icons = (over: Partial<StackIconsDeps> = {}) =>
	new StackIcons({ db, clock: () => 1_800_000_000_000, ...over });
const source = (version: string, bytes = png(16, 16)): IconSource => ({
	version,
	load: async () => ({ bytes, mime: "image/png" }),
});
const stored = () =>
	db.$client.prepare("select count(*) from stack_icon").pluck().get();

describe("StackIcons.pick", () => {
	test("the owner's icon beats the App Store's, which beats the web page's", () => {
		let store: IconSource | null = source("storev1");
		let web: IconSource | null = source("webv1");
		const s = icons({ store: () => store, web: () => web });
		s.setUpload(ID, png(32, 32));
		expect(s.pick(ID)).toEqual({
			kind: "own",
			url: `/api/docker/stack-icon/${ID}/own?v=${sha(png(32, 32)).slice(0, 12)}`,
		});
		s.remove(ID);
		s.remove(ID);
		expect(s.pick(ID)).toEqual({
			kind: "store",
			url: `/api/docker/stack-icon/${ID}/store?v=storev1`,
		});
		store = null;
		expect(s.pick(ID)).toEqual({
			kind: "web",
			url: `/api/docker/stack-icon/${ID}/web?v=webv1`,
		});
		web = null;
		expect(s.pick(ID)).toBeNull();
		expect(icons().pick(ID)).toBeNull();
	});

	test("load answers exactly the asked kind", async () => {
		const s = icons({ store: () => source("s") });
		expect(await s.load(ID, "own")).toBeNull();
		expect(await s.load(ID, "web")).toBeNull();
		expect(await s.load(ID, "store")).toEqual({
			bytes: png(16, 16),
			mime: "image/png",
			etag: sha(png(16, 16)),
		});
	});
});

describe("StackIcons.setUpload", () => {
	test("a PNG is stored, replaces the one before and is served as a PNG", async () => {
		const s = icons();
		s.setUpload(ID, png(16, 16));
		s.setUpload(ID, png(32, 32));
		expect(stored()).toBe(1);
		expect(await s.load(ID, "own")).toEqual({
			bytes: png(32, 32),
			mime: "image/png",
			etag: sha(png(32, 32)),
		});
		s.forget(ID);
		s.forget(ID);
		expect(await s.load(ID, "own")).toBeNull();
	});

	test.each<[string, Buffer]>([
		["a JPEG", jpeg()],
		["a GIF", gif()],
		["a WebP", webp()],
		["an SVG", svg()],
		["a PNG with a tail", png(32, 32, { trailing: Buffer.from("<script>") })],
		["a PNG too wide", png(2000, 2000)],
		["an animated PNG", png(32, 32, { animated: true })],
		["too many bytes", Buffer.alloc(DESKTOP_ICON.MAX_BYTES + 1)],
		["nothing", Buffer.alloc(0)],
	])("%s is refused and nothing is stored", (_name, bytes) => {
		expect(() => icons().setUpload(ID, bytes)).toThrow(
			expect.objectContaining({ code: "INVALID" }),
		);
		expect(stored()).toBe(0);
	});
});

const answer = (
	status: number,
	headers: Record<string, string>,
	body: Buffer = Buffer.alloc(0),
) => ({
	status,
	headers,
	body: (async function* () {
		yield body;
	})(),
	destroy: () => {},
});
const serving = (type: string, body: Buffer) =>
	vi.fn<Transport>(async () => answer(200, { "content-type": type }, body));
const from = (transport: Transport) => icons({ fetch: { transport } });
const URL_A = "https://icons.example/a.png";

describe("StackIcons.setFromAddress", () => {
	test("stores the picture as the type read from its bytes", async () => {
		for (const [type, bytes, kind] of [
			["image/png", png(32, 32), "png"],
			["image/jpeg", jpeg(), "jpeg"],
		] as const) {
			const s = from(serving(type, bytes));
			await s.setFromAddress(ID, URL_A);
			expect(await s.load(ID, "own")).toMatchObject({ bytes, mime: type });
			expect(
				db.$client.prepare("select kind from stack_icon").pluck().get(),
			).toBe(kind);
		}
	});

	test.each<[string, string, Buffer]>([
		["SVG bytes called PNG", "image/png", svg()],
		["JPEG bytes called PNG", "image/png", jpeg()],
		["an SVG said to be one", "image/svg+xml", svg()],
		["too many bytes", "image/png", Buffer.alloc(DESKTOP_ICON.MAX_BYTES + 1)],
	])("%s is INVALID and nothing is stored", async (_name, type, bytes) => {
		await expect(
			from(serving(type, bytes)).setFromAddress(ID, URL_A),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(stored()).toBe(0);
	});

	test("a missing picture is INVALID, a server that fails is UNAVAILABLE", async () => {
		for (const [status, code] of [
			[404, "INVALID"],
			[500, "UNAVAILABLE"],
		] as const)
			await expect(
				from(vi.fn<Transport>(async () => answer(status, {}))).setFromAddress(
					ID,
					URL_A,
				),
			).rejects.toMatchObject({ code });
		expect(stored()).toBe(0);
	});

	test.each([
		"http://icons.example/a.png",
		"https://icons.example:8443/a.png",
		"https://10.0.0.1/a.png",
		"https://[::1]/a.png",
		"https://u:p@icons.example/a.png",
		"not a url",
	])("%s is refused before anything is asked", async (address) => {
		const transport = serving("image/png", png());
		await expect(
			from(transport).setFromAddress(ID, address),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(transport).not.toHaveBeenCalled();
		expect(stored()).toBe(0);
	});

	test("a redirect to an address is judged again and not followed", async () => {
		const transport = vi.fn<Transport>(async () =>
			answer(302, { location: "https://127.0.0.1/a.png" }),
		);
		await expect(
			from(transport).setFromAddress(ID, URL_A),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(transport).toHaveBeenCalledTimes(1);
		expect(stored()).toBe(0);
	});

	test("a name that leads to a private address is refused, also after a redirect", async () => {
		const addresses: Record<string, string> = {
			"inside.example": "192.168.1.10",
			"public.example": "93.184.216.34",
			"loop.example": "127.0.0.1",
		};
		const lookup = safeLookup(false, {
			resolve: (hostname, _options, callback) =>
				callback(null, [{ address: addresses[hostname] ?? "", family: 4 }]),
		});
		const reached: string[] = [];
		// resolves through the lookup it is given, as `https.request` would, and only then "connects"
		const transport: Transport = async (url, o) => {
			await new Promise<void>((resolve, reject) =>
				o.lookup(url.hostname, { all: true }, ((error: Error | null) =>
					error ? reject(error) : resolve()) as never),
			);
			reached.push(url.hostname);
			return url.hostname === "public.example"
				? answer(302, { location: "https://loop.example/a.png" })
				: answer(200, { "content-type": "image/png" }, png());
		};
		const s = icons({ fetch: { transport, lookup } });
		for (const host of ["inside.example", "public.example"])
			await expect(
				s.setFromAddress(ID, `https://${host}/a.png`),
			).rejects.toMatchObject({
				message: expect.stringMatching(/not allowed/),
			});
		expect(reached).toEqual(["public.example"]);
		expect(stored()).toBe(0);
	});
});

describe("storeIconSource", () => {
	const catalog = (over: Record<string, unknown> = {}) =>
		({
			origin: (id: string) => (id === ID ? { key: "neo:app" } : null),
			get: () => ({ icon: "apps/app/icon.png" }),
			icon: async () => png(),
			...over,
		}) as unknown as CatalogService;

	test("the icon of the app the stack was installed from", async () => {
		const found = storeIconSource(() => catalog())(ID);
		expect(found?.version).toBe(sha("apps/app/icon.png").slice(0, 12));
		expect(await found?.load()).toEqual({ bytes: png(), mime: "image/png" });
	});

	test("no origin, no app, no icon or no catalog is no source", async () => {
		expect(storeIconSource(() => catalog())("other0000000")).toBeNull();
		expect(storeIconSource(() => undefined)(ID)).toBeNull();
		expect(
			storeIconSource(() =>
				catalog({
					get: () => {
						throw new Error("gone");
					},
				}),
			)(ID),
		).toBeNull();
		expect(
			storeIconSource(() => catalog({ get: () => ({ icon: null }) }))(ID),
		).toBeNull();
		const unreadable = storeIconSource(() =>
			catalog({ icon: async () => Buffer.from("not a picture") }),
		)(ID);
		expect(await unreadable?.load()).toBeNull();
	});
});

describe("webIconSource", () => {
	const route = (id: string, label: string, stack: string) =>
		({ id, label, owner: { kind: "stack", id: stack } }) as GatewayRoute;
	const routes = () => [
		route("zzzzzzzzzzzz", "zeta", ID),
		route("oooooooooooo", "aaa", "other0000000"),
		route("aaaaaaaaaaaa", "alpha", ID),
	];
	const desktop = (url: string | null | undefined) =>
		({
			peek: (r: GatewayRoute) => ({
				url: url && `/api/desktop/icon/${r.id}?v=${url}`,
				name: null,
			}),
			get: async (id: string) => ({
				bytes: Buffer.from(id),
				mime: "image/png",
				kind: "png",
				etag: "e",
			}),
		}) as unknown as DesktopIcons;

	test("the icon of the stack's first internal name by host name", async () => {
		const found = webIconSource({
			routes,
			icons: () => desktop("abc123"),
		})(ID);
		expect(found?.version).toBe("abc123");
		expect(await found?.load()).toEqual({
			bytes: Buffer.from("aaaaaaaaaaaa"),
			mime: "image/png",
		});
	});

	test("no route, no picture (yet) or no desktop is no source", () => {
		for (const url of [null, undefined])
			expect(
				webIconSource({ routes, icons: () => desktop(url) })(ID),
			).toBeNull();
		expect(webIconSource({ routes, icons: () => undefined })(ID)).toBeNull();
		expect(
			webIconSource({ routes, icons: () => desktop("v") })("nothing00000"),
		).toBeNull();
	});
});

describe("wireStackIcons", () => {
	let h: StackHarness;
	beforeEach(() => {
		h = stackHarness();
	});
	afterEach(async () => {
		await h.close();
	});

	test("lists carry the icon, and a deleted stack's picture goes with it", async () => {
		await h.service.create(inlineInput("pictured"));
		expect((await h.service.list())[0]).not.toHaveProperty("icon");

		const s = new StackIcons({ db: h.db, clock: () => 1 });
		wireStackIcons(h.service, s);
		expect((await h.service.list())[0]?.icon).toBeNull();
		const id = h.service.store.byName("pictured")?.id ?? "";
		s.setUpload(id, png());
		const icon = {
			kind: "own",
			url: expect.stringContaining(`/api/docker/stack-icon/${id}/own?v=`),
		};
		expect((await h.service.list())[0]?.icon).toEqual(icon);
		expect((await h.service.get("pictured"))?.icon).toEqual(icon);

		const { jobId } = await h.service.delete({
			name: "pictured",
			confirm: "pictured",
			removeVolumes: false,
			removeProjectDir: false,
			opId: opId(),
		});
		await h.jobs.ended(jobId);
		await waitFor(
			() =>
				h.db.$client
					.prepare("select count(*) from stack_icon")
					.pluck()
					.get() === 0,
			"the picture to be gone",
		);
	});
});
