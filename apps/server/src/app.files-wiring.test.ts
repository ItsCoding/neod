import { createHost } from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, test } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import type { FilesService } from "./files/service.js";

// Wiring: createApp is what tells the file browser's service which folders of the shares must not be touched.

let app: FastifyInstance | undefined;
let db: ReturnType<typeof openDb>;

afterEach(async () => {
	await app?.close();
	app = undefined;
	db.$client.close();
});

test("the files service is told which shares do not answer, by their state of now", async () => {
	db = openDb(":memory:");
	runMigrations(db);
	let state = "stalled";
	let avoided: (() => string[]) | undefined;
	const share = (name: string, of: () => string) => ({
		spec: { name },
		purposes: [],
		get status() {
			return { name, state: of() };
		},
	});
	const storage = {
		known: () => [
			share("media", () => state),
			share("nas", () => "mounted"),
		],
		shareNames: () => [],
		attention: () => [],
		list: async () => [],
		onChange: () => () => {},
		onShareCheck: () => () => {},
		registerUser: () => () => {},
		start: () => {},
		stop: () => {},
	};
	app = await createApp({
		db,
		auth: createAuth(db, { now: () => 1_800_000_000_000 }),
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => 1_800_000_000_000,
		config: {
			port: 8080,
			origins: ["http://127.0.0.1:8080"],
			features: ["home"],
			version: "9.9.9",
			cookieSecure: "auto",
		},
		files: {
			avoidFrom: (of: () => string[]) => {
				avoided = of;
			},
		} as unknown as FilesService,
		services: { storage: storage as never },
	});
	expect(avoided?.()).toEqual(["/mnt/neo/media"]);
	state = "mounted";
	expect(avoided?.()).toEqual([]);
});
