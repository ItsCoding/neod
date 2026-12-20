import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WALLPAPER } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lanOf } from "../../test/signin.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { registerWallpaperRoutes, WallpaperStore } from "./wallpaper.js";
import { webpLossless } from "./webp-fixture.js";

// The upload route on a bare Fastify instance (no app-wide hooks): the order of the checks. Session, CSRF token and
// feature are decided in an onRequest hook, so a caller without them never gets its body read.

let dir: string;
let app: FastifyInstance;
let db: ReturnType<typeof openDb>;
/** How many requests reached body parsing (the `preParsing` hook runs after every `onRequest` hook, and not if one replied). */
let parsed: number;
let enabled: boolean;
let csrfOk: boolean;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-wallpaper-routes-"));
	db = openDb(":memory:");
	runMigrations(db);
	parsed = 0;
	enabled = true;
	csrfOk = true;
	app = Fastify();
	app.addHook("preParsing", async () => {
		parsed += 1;
	});
	registerWallpaperRoutes(app, {
		networkOf: lanOf,
		store: () => new WallpaperStore(join(dir, "wallpaper")),
		auth: {
			validate: (cookie: string) =>
				cookie === "neo_session=good"
					? { id: "s1", ownerId: "owner", expiresAt: Date.now() + 1e6 }
					: null,
			isActive: () => true,
		} as never,
		csrf: { valid: () => csrfOk } as never,
		db,
		clock: () => 1_800_000_000_000,
		policy: { clientIp: () => "10.0.0.9" } as never,
		enabled: () => enabled,
		current: () => null,
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const post = (body: Buffer, cookie: string | null = "neo_session=good") =>
	app.inject({
		method: "POST",
		url: WALLPAPER.PATH,
		headers: {
			"content-type": "image/webp",
			...(cookie ? { cookie } : {}),
			"x-neo-csrf": "t",
		},
		payload: body,
	});

describe("POST /desktop/wallpaper: nothing is read before the caller is known", () => {
	const big = Buffer.alloc(WALLPAPER.MAX_BYTES, 1);

	test("no session, a forged cookie: 401 and the 4 MB body is never parsed", async () => {
		expect((await post(big, null)).statusCode).toBe(401);
		expect((await post(big, "neo_session=forged")).statusCode).toBe(401);
		expect(parsed).toBe(0);
	});

	test("no CSRF token: 403 and the body is never parsed", async () => {
		csrfOk = false;
		expect((await post(big)).statusCode).toBe(403);
		expect(parsed).toBe(0);
	});

	test("feature off: 404 and the body is never parsed", async () => {
		enabled = false;
		expect((await post(big)).statusCode).toBe(404);
		expect(parsed).toBe(0);
	});

	test("a signed-in caller with the token is parsed and stored", async () => {
		const res = await post(webpLossless(16, 16));
		expect(res.statusCode).toBe(200);
		expect(parsed).toBe(1);
		// still refused at the parser's limit
		expect((await post(Buffer.alloc(WALLPAPER.MAX_BYTES + 1))).statusCode).toBe(
			413,
		);
	});
});
