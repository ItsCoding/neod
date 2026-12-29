import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { createLocalExecutor } from "./files/executor.js";
import { FilesService } from "./files/service.js";

// Wiring: createApp is what tells the file browser's service which folders of the shares must not be touched, and what
// the question before a change reads.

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
		known: () => [share("media", () => state), share("nas", () => "mounted")],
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
			fenceDisks: () => {},
		} as unknown as FilesService,
		services: { storage: storage as never },
	});
	expect(avoided?.()).toEqual(["/mnt/neo/media"]);
	state = "mounted";
	expect(avoided?.()).toEqual([]);
});

test("the question names what Docker binds and what a machine shares, from this app's own drivers", async () => {
	db = openDb(":memory:");
	runMigrations(db);
	const T0 = 1_800_000_000_000;
	const ORIGIN = "http://127.0.0.1:8080";
	const PASSWORD = "correct horse battery";
	const root = mkdtempSync(join(tmpdir(), "neo-question-"));
	mkdirSync(join(root, "srv/films"), { recursive: true });
	const host = createHost({ NEO_HOST: "mock" });
	// two volumes that are folders: a NAS share's and a bind. Docker says of a mount of one only the volume's `_data`
	await host.docker.createVolume({
		name: "films",
		driver: "local",
		options: {
			type: "nfs",
			o: "addr=192.168.1.10",
			device: ":/volume1/media/Films",
		},
		labels: { "dev.neo.nas": "media" },
	});
	await host.docker.createVolume({
		name: "books",
		driver: "local",
		options: { type: "none", o: "bind", device: "/srv/books" },
		labels: {},
	});
	const mounted = (name: string, labels: Record<string, string> = {}) =>
		({
			name,
			project: null,
			box: "local",
			labels,
			mounts: ["films", "books"].map((volume) => ({
				type: "volume",
				source: `/var/lib/docker/volumes/${volume}/_data`,
				target: `/${volume}`,
				rw: true,
				volume,
			})),
		}) as never;
	host.dockers.containers = async () => [
		mounted("kodi"),
		// the volume reader of Docker > Volumes is no user of the folder
		mounted("neo-volread-0a1b", { "dev.neo.volume-browser": "1" }),
		{
			name: "plex",
			project: null,
			box: "local",
			mounts: [
				{
					type: "bind",
					source: "/srv/films",
					target: "/films",
					rw: true,
					volume: null,
				},
			],
		} as never,
	];
	const dumpXml = host.vm.dumpXml.bind(host.vm);
	host.vm.dumpXml = async (name) =>
		(await dumpXml(name)).replace(
			"</devices>",
			"<filesystem type='mount'><source dir='/srv/guest'/><target dir='g'/></filesystem></devices>",
		);
	const auth = createAuth(db, { now: () => T0 });
	app = await createApp({
		db,
		auth,
		host,
		clock: () => T0,
		dataKey: Buffer.alloc(32, 1),
		config: {
			port: 8080,
			origins: [ORIGIN],
			features: ["home", "terminal", "docker", "machines"],
			version: "9.9.9",
			cookieSecure: "false",
		},
		files: new FilesService({
			user: "user",
			maxUploadBytes: 1024,
			executor: createLocalExecutor({ root, user: "user" }),
		}),
		services: {
			storage: {
				known: () => [
					{
						spec: { name: "media", export: "/volume1/media" },
						purposes: [],
						status: { name: "media", state: "mounted" },
					},
				],
				shareNames: () => [],
				attention: () => [],
				list: async () => [],
				pathOf: (name: string) => `/mnt/neo/${name}`,
				onChange: () => () => {},
				onShareCheck: () => () => {},
				registerUser: () => () => {},
				start: () => {},
				stop: () => {},
			} as never,
		},
	});
	await app.ready();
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
	const headers = {
		origin: ORIGIN,
		cookie: sessionCookieOf(login.headers["set-cookie"]) as string,
		"x-neo-csrf": login.json().result.data.csrfToken as string,
		"content-type": "application/json",
	};
	const server = app;
	const users = async (path: string) => {
		const answer = await server.inject({
			method: "POST",
			url: "/trpc/files.placeInfo",
			headers,
			payload: JSON.stringify({ paths: [path] }),
		});
		return (
			answer.json().result.data.users as { type: string; name: string }[]
		).map((u) => `${u.type} ${u.name}`);
	};
	try {
		expect(await users("/srv/films")).toEqual(["container plex"]);
		for (const path of ["/mnt/neo/media/Films", "/srv/books"])
			expect(await users(path), path).toEqual(["container kodi"]);
		// the machines are read from libvirt after the start
		await vi.waitFor(async () =>
			expect(await users("/srv/guest")).toContainEqual(
				expect.stringMatching(/^machine /),
			),
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}, 20_000);
