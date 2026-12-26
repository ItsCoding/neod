import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	DEFAULT_DESKTOP_PREFS,
	type DesktopPrefs,
	type FeatureId,
	WALLPAPER,
} from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { audit } from "./db/schema.js";
import {
	canvasJpeg,
	chromeCanvasJpeg,
	markersOf,
	segment,
	webkitCanvasJpeg,
} from "./desktop/jpeg-fixture.js";
import {
	chunk,
	riff,
	vp8lPayload,
	webpLossless,
} from "./desktop/webp-fixture.js";

// The desktop preferences and the custom wallpaper through the whole app: session, CSRF token and Origin rule on the upload,
// what the served file's headers say, and the one-file-at-a-time rule.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

let dir: string;
let db: ReturnType<typeof openDb>;
let app: FastifyInstance;
let session: { cookie: string; csrf: string };

async function boot(features: FeatureId[] = ["home", "desktop"]) {
	db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => T0,
		desktop: { wallpaperDir: join(dir, "desktop", "wallpaper") },
		config: {
			origins: [ORIGIN],
			features,
			version: "9.9.9",
			cookieSecure: "false",
		},
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	expect(login.statusCode).toBe(200);
	session = {
		cookie: sessionCookieOf(login.headers["set-cookie"]) as string,
		csrf: login.json().result.data.csrfToken as string,
	};
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-app-wallpaper-"));
});
afterEach(async () => {
	await app.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const wallpaperDir = () => join(dir, "desktop", "wallpaper");
const files = () =>
	existsSync(wallpaperDir()) ? readdirSync(wallpaperDir()).sort() : [];

const upload = (
	body: Buffer | string,
	over: {
		cookie?: string | null;
		csrf?: string | null;
		origin?: string | null;
		type?: string;
	} = {},
) => {
	const headers: Record<string, string> = {
		"content-type": over.type ?? "image/webp",
	};
	const cookie = over.cookie === undefined ? session.cookie : over.cookie;
	if (cookie) headers.cookie = cookie;
	const csrf = over.csrf === undefined ? session.csrf : over.csrf;
	if (csrf) headers["x-neo-csrf"] = csrf;
	const origin = over.origin === undefined ? ORIGIN : over.origin;
	if (origin) headers.origin = origin;
	return app.inject({
		method: "POST",
		url: WALLPAPER.PATH,
		headers,
		payload: body,
	});
};

const fetchWallpaper = (
	hash: string,
	headers: Record<string, string> = { cookie: session.cookie },
) => app.inject({ method: "GET", url: `${WALLPAPER.PATH}/${hash}`, headers });

const trpc = (
	path: string,
	body: unknown,
	over: { cookie?: string; csrf?: string; origin?: string } = {},
) =>
	app.inject({
		method: "POST",
		url: `/trpc/${path}`,
		headers: {
			origin: over.origin ?? ORIGIN,
			cookie: over.cookie ?? session.cookie,
			"x-neo-csrf": over.csrf ?? session.csrf,
			"content-type": "application/json",
		},
		payload: JSON.stringify(body),
	});
const getPrefs = () =>
	app.inject({
		method: "GET",
		url: "/trpc/desktop.prefs.get",
		headers: { cookie: session.cookie },
	});
const setPrefs = (prefs: unknown) => trpc("desktop.prefs.set", prefs);
const withWallpaper = (wallpaper: DesktopPrefs["wallpaper"]) => ({
	...DEFAULT_DESKTOP_PREFS,
	wallpaper,
});

describe("POST /desktop/wallpaper", () => {
	beforeEach(async () => {
		await boot();
	});

	test("stores a WebP under its hash and answers the hash", async () => {
		const body = webpLossless(320, 200);
		const res = await upload(body);
		expect(res.statusCode).toBe(200);
		const { hash } = res.json() as { hash: string };
		expect(hash).toMatch(/^[a-f0-9]{64}$/);
		expect(files()).toEqual([`${hash}.webp`]);
		expect(
			db
				.select()
				.from(audit)
				.all()
				.some((row) => row.action === "desktop.wallpaper.upload"),
		).toBe(true);
	});

	test("stores a canvas-style JPEG under its hash as .jpg, with either label", async () => {
		const body = canvasJpeg(320, 200);
		const res = await upload(body, { type: "image/jpeg" });
		expect(res.statusCode).toBe(200);
		const { hash } = res.json() as { hash: string };
		expect(files()).toEqual([`${hash}.jpg`]);
		// the label is only a parser choice: the same bytes as octet-stream are the same file
		const again = await upload(body, { type: "application/octet-stream" });
		expect(again.json()).toEqual({ hash });
		expect(files()).toEqual([`${hash}.jpg`]);
	});

	test("a JPEG that is not a bare picture is refused with 400 and leaves no file, whatever its label", async () => {
		const bodies: Buffer[] = [
			canvasJpeg(64, 48, {
				trailing: Buffer.from("<script>alert(1)</script>"),
			}),
			canvasJpeg(64, 48).subarray(0, 100),
			canvasJpeg(WALLPAPER.MAX_SIDE + 1, 100),
		];
		for (const body of bodies) {
			for (const type of [
				"image/jpeg",
				"image/webp",
				"application/octet-stream",
			]) {
				const res = await upload(body, { type });
				expect(res.statusCode, `${body.length} ${type}`).toBe(400);
				expect(res.json()).toEqual({ error: expect.any(String) });
			}
		}
		expect(files()).toEqual([]);
	});

	test("a JPEG with Exif, GPS, Adobe or comments is stored and served without them (what Safari's canvas writes)", async () => {
		for (const body of [
			webkitCanvasJpeg(),
			chromeCanvasJpeg(),
			canvasJpeg(64, 48, {
				extra: [
					segment(0xe1, Buffer.from("Exif\0\0GPS 52.52N", "latin1")),
					segment(0xee, Buffer.from("Adobe\0\0\0\0\0\0\0", "latin1")),
					segment(0xfe, Buffer.from("a comment")),
				],
			}),
		]) {
			const res = await upload(body, { type: "image/jpeg" });
			expect(res.statusCode, res.body).toBe(200);
			const { hash: stored } = res.json() as { hash: string };
			expect(files()).toEqual([`${stored}.jpg`]);
			const served = await fetchWallpaper(stored);
			expect(served.statusCode).toBe(200);
			expect(served.headers["content-type"]).toBe("image/jpeg");
			const markers = markersOf(served.rawPayload);
			expect(markers[0]).toBe(0xe0);
			expect(
				markers.filter((m) => (m >= 0xe0 && m <= 0xef) || m === 0xfe),
			).toEqual([0xe0]);
			for (const needle of ["Exif", "GPS", "Adobe", "comment", "ICC_PROFILE"])
				expect(served.rawPayload.includes(needle), needle).toBe(false);
			// the name is the hash of what is served (the stored file), not of what was uploaded
			expect(createHash("sha256").update(served.rawPayload).digest("hex")).toBe(
				stored,
			);
			expect(served.rawPayload.equals(body)).toBe(false);
		}
	});

	test("a JPEG over the byte cap is 413", async () => {
		expect(
			(
				await upload(Buffer.alloc(WALLPAPER.MAX_BYTES + 1), {
					type: "image/jpeg",
				})
			).statusCode,
		).toBe(413);
		expect(files()).toEqual([]);
	});

	test("the client's content type and file name decide nothing: a PNG labelled image/webp is refused, a WebP labelled octet-stream is stored", async () => {
		const png = Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			Buffer.alloc(64),
		]);
		expect((await upload(png)).statusCode).toBe(400);
		expect(
			(await upload(webpLossless(), { type: "application/octet-stream" }))
				.statusCode,
		).toBe(200);
		// other labels get no parser at all
		expect(
			(await upload(webpLossless(), { type: "text/html" })).statusCode,
		).toBe(415);
		expect(
			(await upload(webpLossless(), { type: "image/svg+xml" })).statusCode,
		).toBe(415);
		expect(files()).toHaveLength(1);
	});

	test("SVG with a script, a polyglot and metadata are refused and leave no file", async () => {
		const svg =
			'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
		const polyglot = Buffer.concat([
			webpLossless(),
			Buffer.from("<script>alert(1)</script>"),
		]);
		const exif = riff(
			chunk("VP8L", vp8lPayload(8, 8)),
			chunk("EXIF", Buffer.from("GPS")),
		);
		for (const body of [svg, polyglot, exif, "", Buffer.alloc(10)]) {
			const res = await upload(body);
			expect(res.statusCode, String(body).slice(0, 20)).toBe(400);
			expect(res.json()).toEqual({ error: expect.any(String) });
		}
		expect(files()).toEqual([]);
	});

	test("an oversized body is 413, by its length and by its dimensions", async () => {
		expect(
			(await upload(Buffer.alloc(WALLPAPER.MAX_BYTES + 1))).statusCode,
		).toBe(413);
		expect((await upload(webpLossless(4000, 100))).statusCode).toBe(400);
		expect(files()).toEqual([]);
	});

	test("needs a session, the CSRF token and an allow-listed Origin", async () => {
		const body = webpLossless();
		expect((await upload(body, { cookie: null })).statusCode).toBe(401);
		expect(
			(await upload(body, { cookie: "neo_session=forged" })).statusCode,
		).toBe(401);
		expect((await upload(body, { csrf: null })).statusCode).toBe(403);
		expect((await upload(body, { csrf: "wrong" })).statusCode).toBe(403);
		expect((await upload(body, { origin: null })).statusCode).toBe(403);
		expect(
			(await upload(body, { origin: "https://evil.test" })).statusCode,
		).toBe(403);
		// the same refusals with a full-size body: decided before the body is of interest
		const big = Buffer.alloc(WALLPAPER.MAX_BYTES, 1);
		expect((await upload(big, { cookie: null })).statusCode).toBe(401);
		expect((await upload(big, { csrf: null })).statusCode).toBe(403);
		expect(
			(await upload(big, { origin: "https://evil.test" })).statusCode,
		).toBe(403);
		expect(files()).toEqual([]);
	});

	test("an upload that is never applied is replaced by the next one; the one in use survives", async () => {
		const a = (await upload(webpLossless(10, 10))).json().hash as string;
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: a }))).statusCode,
		).toBe(200);
		const b = (await upload(webpLossless(11, 10))).json().hash as string;
		expect(files()).toEqual([`${a}.webp`, `${b}.webp`].sort());
		const c = (await upload(webpLossless(12, 10))).json().hash as string;
		// b was never applied and is gone, a is the one in use
		expect(files()).toEqual([`${a}.webp`, `${c}.webp`].sort());
	});
});

describe("GET /desktop/wallpaper/<hash>", () => {
	let hash: string;
	beforeEach(async () => {
		await boot();
		hash = (await upload(webpLossless(64, 48))).json().hash as string;
	});

	test("serves the picture as a picture and nothing else", async () => {
		const res = await fetchWallpaper(hash);
		expect(res.statusCode).toBe(200);
		expect(res.rawPayload.equals(webpLossless(64, 48))).toBe(true);
		expect(res.headers["content-type"]).toBe("image/webp");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.headers["content-security-policy"]).toBe(
			"default-src 'none'; sandbox; frame-ancestors 'none'",
		);
		expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
		expect(res.headers["cache-control"]).toBe(
			"private, max-age=31536000, immutable",
		);
	});

	test("serves a JPEG wallpaper as image/jpeg with the same hardening headers", async () => {
		const body = canvasJpeg(64, 48);
		const jpgHash = (await upload(body, { type: "image/jpeg" })).json()
			.hash as string;
		const res = await fetchWallpaper(jpgHash);
		expect(res.statusCode).toBe(200);
		expect(res.rawPayload.equals(body)).toBe(true);
		expect(res.headers["content-type"]).toBe("image/jpeg");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(res.headers["content-security-policy"]).toBe(
			"default-src 'none'; sandbox; frame-ancestors 'none'",
		);
		expect(res.headers["cross-origin-resource-policy"]).toBe("same-origin");
		// the WebP uploaded in beforeEach was dropped by that upload's cleanup, as for any unapplied picture
		expect((await fetchWallpaper(hash)).statusCode).toBe(404);
	});

	test("needs a session; a cross-site fetch is refused", async () => {
		expect((await fetchWallpaper(hash, {})).statusCode).toBe(401);
		expect(
			(await fetchWallpaper(hash, { cookie: "neo_session=forged" })).statusCode,
		).toBe(401);
		expect(
			(
				await fetchWallpaper(hash, {
					cookie: session.cookie,
					"sec-fetch-site": "cross-site",
				})
			).statusCode,
		).toBe(403);
		// a sibling app of the same site is refused as well; only the panel itself, the address bar and a missing header pass
		for (const site of ["same-site", "cross-site", "bogus"])
			expect(
				(
					await fetchWallpaper(hash, {
						cookie: session.cookie,
						"sec-fetch-site": site,
					})
				).statusCode,
				site,
			).toBe(403);
		for (const site of ["same-origin", "none"])
			expect(
				(
					await fetchWallpaper(hash, {
						cookie: session.cookie,
						"sec-fetch-site": site,
					})
				).statusCode,
				site,
			).toBe(200);
		// the 401 carries the panel's policy, not the picture's
		const denied = await fetchWallpaper(hash, {});
		expect(denied.headers["content-security-policy"]).toContain(
			"script-src 'self'",
		);
	});

	test("a bad or unknown hash is 404, and no path is built from it", async () => {
		writeFileSync(join(dir, "secret.webp"), "x");
		for (const name of [
			"0".repeat(64),
			"A".repeat(64),
			"a".repeat(63),
			"..%2F..%2Fsecret",
			"..%2F..%2F..%2Fsecret.webp",
			"%2e%2e%2f%2e%2e%2fsecret",
			`${hash}.webp`,
			`${hash}/..`,
			"..",
		]) {
			const res = await fetchWallpaper(name);
			expect([404, 400], name).toContain(res.statusCode);
			expect(res.headers["content-type"], name).not.toBe("image/webp");
		}
	});
});

describe("desktop.prefs", () => {
	beforeEach(async () => {
		await boot();
	});

	test("get returns the defaults, set stores the whole object and audits it", async () => {
		const first = await getPrefs();
		expect(first.json().result.data).toEqual(DEFAULT_DESKTOP_PREFS);
		const next = {
			...DEFAULT_DESKTOP_PREFS,
			accent: "violet",
			defaultView: "desktop",
			dock: { ...DEFAULT_DESKTOP_PREFS.dock, position: "left" },
		};
		const res = await setPrefs(next);
		expect(res.statusCode).toBe(200);
		expect((await getPrefs()).json().result.data).toEqual(next);
		const entry = db
			.select()
			.from(audit)
			.all()
			.find((row) => row.action.startsWith("desktop.prefs.set"));
		expect(entry?.action).toBe("desktop.prefs.set dock,accent,defaultView");
		expect(entry?.actor).toBeTruthy();
	});

	test("set needs the CSRF token and an allow-listed Origin", async () => {
		expect(
			(await trpc("desktop.prefs.set", {}, { csrf: "wrong" })).statusCode,
		).toBe(403);
		expect(
			(await trpc("desktop.prefs.set", {}, { origin: "https://evil.test" }))
				.statusCode,
		).toBe(403);
	});

	test("both calls need a signed-in session", async () => {
		const anonymous = await app.inject({
			method: "GET",
			url: "/trpc/desktop.prefs.get",
		});
		expect(anonymous.statusCode).toBe(401);
		const forged = await trpc("desktop.prefs.set", DEFAULT_DESKTOP_PREFS, {
			cookie: "neo_session=forged",
		});
		expect(forged.statusCode).toBe(401);
	});

	test("set validates strictly: unknown keys, out-of-range numbers and paths as wallpaper hashes are 400", async () => {
		for (const bad of [
			{ ...DEFAULT_DESKTOP_PREFS, extra: true },
			{
				...DEFAULT_DESKTOP_PREFS,
				dock: { ...DEFAULT_DESKTOP_PREFS.dock, size: 500 },
			},
			{ ...DEFAULT_DESKTOP_PREFS, defaultView: "tablet" },
			withWallpaper({ kind: "custom", hash: "../../etc/passwd" } as never),
			withWallpaper({ kind: "custom", hash: `${"a".repeat(63)}/` } as never),
		]) {
			expect((await setPrefs(bad)).statusCode, JSON.stringify(bad)).toBe(400);
		}
		expect((await getPrefs()).json().result.data).toEqual(
			DEFAULT_DESKTOP_PREFS,
		);
	});

	test("an object over 64 KB is 400, and override keys like __proto__ and constructor are neither stored nor followed (R3 test gap)", async () => {
		const ref = `app:${"a".repeat(64)}`;
		const huge = {
			...DEFAULT_DESKTOP_PREFS,
			placement: {
				...DEFAULT_DESKTOP_PREFS.placement,
				drawer: {
					order: [],
					folders: Array.from({ length: 32 }, (_, i) => ({
						id: `f${i}`,
						title: "t",
						refs: Array.from({ length: 256 }, () => ref),
					})),
				},
			},
		};
		expect(JSON.stringify(huge).length).toBeGreaterThan(64 * 1024);
		expect((await setPrefs(huge)).statusCode).toBe(400);
		expect((await getPrefs()).json().result.data).toEqual(
			DEFAULT_DESKTOP_PREFS,
		);

		const proto = JSON.parse(
			`{"overrides":{"__proto__":{"hidden":true}}}`,
		) as object;
		const stored = await setPrefs({ ...DEFAULT_DESKTOP_PREFS, ...proto });
		expect([200, 400]).toContain(stored.statusCode);
		const read = (await getPrefs()).json().result.data;
		expect(Object.keys(read.overrides)).toEqual([]);
		expect(({} as Record<string, unknown>).hidden).toBeUndefined();
		const constructorKey = await setPrefs({
			...DEFAULT_DESKTOP_PREFS,
			overrides: { constructor: { hidden: true } },
		});
		expect(constructorKey.statusCode).toBe(400);
	});

	test("a custom wallpaper that was never uploaded is refused", async () => {
		const res = await setPrefs(
			withWallpaper({ kind: "custom", hash: "b".repeat(64) }),
		);
		expect(res.statusCode).toBe(400);
		expect((await getPrefs()).json().result.data.wallpaper).toEqual({
			kind: "preset",
			id: "neo",
		});
	});

	test("replace: a new custom wallpaper deletes the previous file", async () => {
		const a = (await upload(webpLossless(10, 10))).json().hash as string;
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: a }))).statusCode,
		).toBe(200);
		const b = (await upload(webpLossless(11, 10))).json().hash as string;
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: b }))).statusCode,
		).toBe(200);
		expect(files()).toEqual([`${b}.webp`]);
		expect((await fetchWallpaper(a)).statusCode).toBe(404);
		expect((await fetchWallpaper(b)).statusCode).toBe(200);
	});

	test("a WebP to JPEG switch keeps one file: applying the JPEG deletes the WebP, and back", async () => {
		const a = (await upload(webpLossless(10, 10))).json().hash as string;
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: a }))).statusCode,
		).toBe(200);
		const j = (await upload(canvasJpeg(11, 10), { type: "image/jpeg" })).json()
			.hash as string;
		// the one in use stays until the preference changes
		expect(files()).toEqual([`${a}.webp`, `${j}.jpg`].sort());
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: j }))).statusCode,
		).toBe(200);
		expect(files()).toEqual([`${j}.jpg`]);
		expect((await fetchWallpaper(a)).statusCode).toBe(404);
		expect((await fetchWallpaper(j)).headers["content-type"]).toBe(
			"image/jpeg",
		);
		// and back to a WebP
		const b = (await upload(webpLossless(12, 10))).json().hash as string;
		expect(files()).toEqual([`${b}.webp`, `${j}.jpg`].sort());
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: b }))).statusCode,
		).toBe(200);
		expect(files()).toEqual([`${b}.webp`]);
		// a preset removes whichever extension the file has
		await setPrefs(withWallpaper({ kind: "custom", hash: b }));
		const k = (await upload(canvasJpeg(13, 10), { type: "image/jpeg" })).json()
			.hash as string;
		await setPrefs(withWallpaper({ kind: "custom", hash: k }));
		await setPrefs(withWallpaper({ kind: "preset", id: "aurora" }));
		expect(files()).toEqual([]);
		expect((await fetchWallpaper(k)).statusCode).toBe(404);
	});

	test("a save of something else that lands after a fresh upload does not delete it (R3 m5)", async () => {
		const a = (await upload(webpLossless(10, 10))).json().hash as string;
		await setPrefs(withWallpaper({ kind: "custom", hash: a }));
		// the browser uploads b; before it can apply b, a debounced save of another change (still on a) arrives
		const b = (await upload(webpLossless(11, 10))).json().hash as string;
		const other = await setPrefs({
			...withWallpaper({ kind: "custom", hash: a }),
			accent: "pink",
		});
		expect(other.statusCode).toBe(200);
		expect(files()).toEqual([`${a}.webp`, `${b}.webp`].sort());
		// applying b still works and replaces a
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: b }))).statusCode,
		).toBe(200);
		expect(files()).toEqual([`${b}.webp`]);
		// a hash that was never uploaded is still refused
		expect(
			(await setPrefs(withWallpaper({ kind: "custom", hash: "c".repeat(64) })))
				.statusCode,
		).toBe(400);
		expect(files()).toEqual([`${b}.webp`]);
	});

	test("delete: choosing a preset removes the file, and so does reset", async () => {
		const a = (await upload(webpLossless(10, 10))).json().hash as string;
		await setPrefs(withWallpaper({ kind: "custom", hash: a }));
		expect(files()).toHaveLength(1);
		const res = await setPrefs(withWallpaper({ kind: "preset", id: "aurora" }));
		expect(res.statusCode).toBe(200);
		expect(files()).toEqual([]);
		expect((await fetchWallpaper(a)).statusCode).toBe(404);

		const b = (await upload(webpLossless(12, 10))).json().hash as string;
		await setPrefs({
			...withWallpaper({ kind: "custom", hash: b }),
			accent: "pink",
		});
		const reset = await trpc("desktop.prefs.reset", {});
		expect(reset.statusCode).toBe(200);
		expect(reset.json().result.data).toEqual(DEFAULT_DESKTOP_PREFS);
		expect(files()).toEqual([]);
		expect((await getPrefs()).json().result.data).toEqual(
			DEFAULT_DESKTOP_PREFS,
		);
	});

	test("reset leaves the date and time format: it is the owner's, not the desktop's", async () => {
		const regional = { date: "iso", time: "24h" };
		await setPrefs({ ...DEFAULT_DESKTOP_PREFS, accent: "pink", regional });
		const reset = await trpc("desktop.prefs.reset", {});
		expect(reset.json().result.data).toEqual({
			...DEFAULT_DESKTOP_PREFS,
			regional,
		});
	});
});

describe("without the desktop feature", () => {
	beforeEach(async () => {
		await boot(["home"]);
	});

	test("the wallpaper routes and the prefs calls are not there", async () => {
		expect((await upload(webpLossless())).statusCode).toBe(404);
		expect((await fetchWallpaper("a".repeat(64))).statusCode).toBe(404);
		expect((await getPrefs()).statusCode).toBe(503);
		expect((await setPrefs(DEFAULT_DESKTOP_PREFS)).statusCode).toBe(503);
		expect(files()).toEqual([]);
	});
});

describe("the panel's CSP is the rule; only a route that opts in keeps its own (R3 test gap)", () => {
	test("a route without ownCsp that sets its own policy still gets the panel's", async () => {
		db = openDb(":memory:");
		runMigrations(db);
		app = await createApp({
			db,
			auth: createAuth(db, { now: () => T0 }),
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [ORIGIN],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
		});
		const own = "default-src *; script-src * 'unsafe-inline'";
		app.get("/__csp/plain", async (_request, reply) =>
			reply.header("content-security-policy", own).send("x"),
		);
		app.get(
			"/__csp/opted-in",
			{ config: { ownCsp: true } },
			async (_request, reply) =>
				reply.header("content-security-policy", own).send("x"),
		);
		app.get(
			"/__csp/opted-in-silent",
			{ config: { ownCsp: true } },
			async (_request, reply) => reply.send("x"),
		);
		const plain = await app.inject({ method: "GET", url: "/__csp/plain" });
		expect(plain.headers["content-security-policy"]).toContain(
			"script-src 'self'",
		);
		expect(plain.headers["content-security-policy"]).not.toContain(
			"default-src *",
		);
		const opted = await app.inject({ method: "GET", url: "/__csp/opted-in" });
		expect(opted.headers["content-security-policy"]).toBe(own);
		// opting in without a policy of its own gets the panel's, never none
		const silent = await app.inject({
			method: "GET",
			url: "/__csp/opted-in-silent",
		});
		expect(silent.headers["content-security-policy"]).toContain(
			"script-src 'self'",
		);
	});
});
