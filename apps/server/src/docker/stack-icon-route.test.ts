import { createHash } from "node:crypto";
import type { StackIconRef } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { lanOf } from "../../test/signin.js";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { png, svg } from "../desktop/icon-fixtures.js";
import { registerStackIconRoute } from "./stack-icon-route.js";
import { StackIcons } from "./stack-icons.js";

const ID = "abcdefghij12";
const etagOf = (bytes: Buffer) =>
	`"${createHash("sha256").update(bytes).digest("hex")}"`;

let app: FastifyInstance;
let db: Db;
let icons: StackIcons;
let enabled: boolean;

beforeEach(async () => {
	db = openDb(":memory:");
	runMigrations(db);
	enabled = true;
	icons = new StackIcons({
		db,
		clock: () => 1,
		web: () => ({
			version: "v",
			load: async () => ({ bytes: svg(), mime: "image/svg+xml" }),
		}),
	});
	icons.setUpload(ID, png());
	app = Fastify();
	registerStackIconRoute(app, {
		networkOf: lanOf,
		auth: {
			validate: (cookie: string) =>
				cookie === "neo_session=good"
					? { id: "s1", ownerId: "owner", expiresAt: Date.now() + 1e6 }
					: null,
			isActive: () => true,
		} as never,
		icons: () => (enabled ? icons : undefined),
		stackExists: (id) => id === ID,
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
	db.$client.close();
});

const get = (
	kind: StackIconRef["kind"] | string = "own",
	id = ID,
	headers: Record<string, string> = {},
	cookie: string | null = "neo_session=good",
) =>
	app.inject({
		method: "GET",
		url: `/api/docker/stack-icon/${id}/${kind}?v=abc`,
		headers: { ...(cookie ? { cookie } : {}), ...headers },
	});

describe("GET /api/docker/stack-icon/:stackId/:kind", () => {
	test("needs a session", async () => {
		expect((await get("own", ID, {}, null)).statusCode).toBe(401);
		expect((await get("own", ID, {}, "neo_session=bad")).statusCode).toBe(401);
	});

	test("answers only an image load of the panel's own pages", async () => {
		for (const headers of [
			{ "sec-fetch-site": "same-site" },
			{ "sec-fetch-site": "cross-site" },
			{ "sec-fetch-dest": "document" },
		] as Record<string, string>[])
			expect((await get("own", ID, headers)).statusCode).toBe(403);
		expect(
			(
				await get("own", ID, {
					"sec-fetch-site": "same-origin",
					"sec-fetch-dest": "image",
				})
			).statusCode,
		).toBe(200);
	});

	test("serves the picture with the headers that let nothing run", async () => {
		const answer = await get();
		expect(answer.statusCode).toBe(200);
		expect(answer.rawPayload).toEqual(png());
		expect(answer.headers).toMatchObject({
			"content-type": "image/png",
			"x-content-type-options": "nosniff",
			"content-security-policy":
				"default-src 'none'; sandbox; frame-ancestors 'none'",
			"cross-origin-resource-policy": "same-origin",
			"cache-control": "private, max-age=86400",
			etag: etagOf(png()),
		});
		const again = await get("own", ID, { "if-none-match": etagOf(png()) });
		expect(again.statusCode).toBe(304);
		expect(again.rawPayload).toHaveLength(0);
	});

	test("an SVG of a web page names its charset", async () => {
		const answer = await get("web");
		expect(answer.statusCode).toBe(200);
		expect(answer.headers["content-type"]).toBe("image/svg+xml; charset=utf-8");
	});

	test("anything else is 404 and not kept", async () => {
		const answers = [
			await get("own", "bad!"),
			await get("other"),
			await get("own", "zzzzzzzzzzzz"),
			await get("store"),
		];
		enabled = false;
		answers.push(await get());
		for (const answer of answers) {
			expect(answer.statusCode).toBe(404);
			expect(answer.headers["cache-control"]).toBe("no-store");
		}
	});
});
