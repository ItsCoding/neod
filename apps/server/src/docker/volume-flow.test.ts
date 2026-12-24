import { createMockDocker, type MockDocker } from "@neo/host";
import { refusalMessage, TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import { fastifyTRPCPlugin } from "@trpc/server/adapters/fastify";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../test/signin.js";
import { tokenContext } from "../api-tokens/session.js";
import type { Auth } from "../auth/sessions.js";
import type { Context } from "../context.js";
import type { Csrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { Tickets } from "../files/tickets.js";
import type { PanelPolicy } from "../panel-policy.js";
import { appRouter } from "../routers/index.js";
import type { VolumeTicketValue, VolumeViewTicketValue } from "./services.js";
import { FirstListings, VolumeFiles } from "./volume-files.js";
import { volumePlaces } from "./volume-places.js";
import { registerVolumeFileRoute } from "./volume-route.js";

// The whole way of a file of a volume: `docker.volumes.files.list`, `.prepareDownload`, and `GET /api/docker/volume-file`.

const ORIGIN = "https://neo.example.test";
const IMAGE = `restic/restic@sha256:${"a".repeat(64)}`;
let docker: MockDocker;
let db: ReturnType<typeof openDb>;
let app: FastifyInstance;
let caller: ReturnType<typeof appRouter.createCaller>;
let base: Context;
let services: { volumeFiles: VolumeFiles };
let network: "lan" | "tailscale" | "internet" = "lan";
let transport = "interim";
let peerAddress = "127.0.0.1";
const refusal = vi.fn();
const tickets = { current: new Tickets<VolumeTicketValue>() };

beforeEach(async () => {
	network = "lan";
	transport = "interim";
	peerAddress = "127.0.0.1";
	refusal.mockClear();
	db = openDb(":memory:");
	runMigrations(db);
	docker = createMockDocker();
	await docker.createVolume({
		name: "vf_data",
		driver: "local",
		options: {},
		labels: {},
	});
	docker.setVolumeFiles("vf_data", {
		"/notes.txt": "plain notes",
		"/secrets.env": "TOKEN=abc",
		"/keys/id_rsa": "PRIVATE",
	});
	tickets.current = new Tickets<VolumeTicketValue>();
	const dockerServices = {
		volumeFiles: new VolumeFiles({ docker, image: () => IMAGE }),
		volumeTickets: tickets.current,
		volumeViews: new Tickets<VolumeViewTicketValue>(),
		volumeListed: new FirstListings(),
		volumePlaces: async () =>
			volumePlaces({
				volumes: await docker.volumes(),
				containers: await docker.containers({ all: true }),
				isStackHere: () => false,
				shares: [],
			}),
	};
	services = dockerServices;
	const auth = {
		validate: (cookie: string) =>
			cookie.includes("neo_session=ok")
				? { id: "s1", ownerId: "owner1" }
				: null,
		isActive: () => true,
		anyLive: () => true,
	} as unknown as Auth;
	const policy = {
		allowedOrigins: () => [ORIGIN],
		hostAllowed: () => true,
		transportMode: () => transport,
		clientIp: () => "9.9.9.9",
	} as unknown as PanelPolicy;
	const ctx = {
		deps: { db, auth, clock: () => 1_800_000_000_000 },
		csrf: { valid: () => true, token: () => "t" },
		services: {
			dockerServices,
			apiTokens: { isActive: () => true, get: () => null },
		},
		session: { id: "s1", ownerId: "owner1" },
		ip: "127.0.0.1",
		get network() {
			return network;
		},
		get peer() {
			return peerAddress;
		},
		forwardedProto: undefined,
		policy,
		refusal,
		csrfHeader: "t",
	} as unknown as Context;
	base = ctx;
	caller = appRouter.createCaller(ctx);
	app = Fastify();
	registerVolumeFileRoute(app, {
		db,
		clock: () => 1_800_000_000_000,
		auth,
		networkOf: lanOf,
		csrf: { token: () => "t", valid: () => true } as unknown as Csrf,
		policy,
		refusal,
		peerAddress: () => "127.0.0.1",
		docker: () => dockerServices as never,
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
	db.$client.close();
});

const get = (
	ticket: string,
	headers: Record<string, string> = { origin: ORIGIN },
) =>
	app.inject({
		method: "GET",
		url: `/api/docker/volume-file?ticket=${ticket}`,
		headers: { cookie: "neo_session=ok", ...headers },
	});
const rows = () =>
	db
		.select()
		.from(audit)
		.all()
		.filter((r) => r.action.startsWith("volume.files"));

describe("docker.volumes.files", () => {
	test("lists a volume, and audits the opening of the volume but not each folder after it", async () => {
		const top = await caller.docker.volumes.files.list({
			volume: "vf_data",
			path: "/",
		});
		expect(top.entries.map((e) => e.name)).toEqual([
			"keys",
			"notes.txt",
			"secrets.env",
		]);
		await caller.docker.volumes.files.list({
			volume: "vf_data",
			path: "/keys",
		});
		expect(rows().map((r) => [r.action, r.target])).toEqual([
			["volume.files.list", "vf_data"],
		]);
	});

	test("a first listing deep in a volume is audited too, once", async () => {
		for (const path of ["/keys", "/", "/keys"])
			await caller.docker.volumes.files.list({ volume: "vf_data", path });
		expect(rows().map((r) => [r.action, r.target])).toEqual([
			["volume.files.list", "vf_data"],
		]);
	});

	test("refuses hostile input in the schema: paths with .., control characters, a volume name with a comma", async () => {
		for (const path of ["/a/../b", "/a\nb", "rel", "/a//b", "/a/"])
			await expect(
				caller.docker.volumes.files.list({ volume: "vf_data", path }),
			).rejects.toThrow();
		await expect(
			caller.docker.volumes.files.list({ volume: "a,target=/etc", path: "/" }),
		).rejects.toThrow();
		expect(docker.readVolumeCalls).toHaveLength(0);
	});

	test("needs the transport rule, and no fresh login", async () => {
		await expect(
			caller.docker.volumes.files.list({ volume: "vf_data", path: "/" }),
		).resolves.toBeTruthy();
		const reads = docker.readVolumeCalls.length;
		peerAddress = "198.51.100.5";
		await expect(
			caller.docker.volumes.files.list({ volume: "vf_data", path: "/" }),
		).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
		expect(docker.readVolumeCalls).toHaveLength(reads);
	});
});

describe("a download of a volume file", () => {
	test("prepare gives a ticket and the size, the route streams the file with its length, and both are audited", async () => {
		const prepared = await caller.docker.volumes.files.prepareDownload({
			volume: "vf_data",
			path: "/notes.txt",
		});
		expect(prepared).toMatchObject({
			name: "notes.txt",
			size: 11,
			secret: false,
		});
		const res = await get(prepared.ticket);
		expect(res.statusCode).toBe(200);
		expect(res.payload).toBe("plain notes");
		expect(res.headers["content-length"]).toBe("11");
		expect(res.headers["content-disposition"]).toContain(
			'filename="notes.txt"',
		);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(rows().map((r) => [r.action, r.target])).toEqual([
			["volume.files.download", "vf_data:/notes.txt"],
		]);
	});

	test("a ticket works once, and not for another session or without the page's origin", async () => {
		const { ticket } = await caller.docker.volumes.files.prepareDownload({
			volume: "vf_data",
			path: "/notes.txt",
		});
		expect(
			(await get(ticket, { origin: "https://evil.example" })).statusCode,
		).toBe(403);
		expect((await get(ticket)).statusCode).toBe(200);
		expect((await get(ticket)).statusCode).toBe(404);
		const other = tickets.current.issue("another-session", {
			volume: "vf_data",
			path: "/notes.txt",
			secret: false,
		});
		expect((await get(other)).statusCode).toBe(404);
		expect((await get("short")).statusCode).toBe(400);
	});

	test("a secret-looking name gets a ticket like any file: no fresh login, the answer says it is a secret", async () => {
		const ok = await caller.docker.volumes.files.prepareDownload({
			volume: "vf_data",
			path: "/secrets.env",
		});
		expect(ok.secret).toBe(true);
		expect((await get(ok.ticket)).payload).toBe("TOKEN=abc");
		await expect(
			caller.docker.volumes.files.prepareDownload({
				volume: "vf_data",
				path: "/notes.txt",
			}),
		).resolves.toBeTruthy();
	});

	test("a folder, a link and a missing file give no ticket", async () => {
		for (const path of ["/keys", "/nope"])
			await expect(
				caller.docker.volumes.files.prepareDownload({
					volume: "vf_data",
					path,
				}),
			).rejects.toThrow();
		expect(tickets.current.size).toBe(0);
	});

	test("the route needs a session", async () => {
		const { ticket } = await caller.docker.volumes.files.prepareDownload({
			volume: "vf_data",
			path: "/notes.txt",
		});
		const anon = await app.inject({
			method: "GET",
			url: `/api/docker/volume-file?ticket=${ticket}`,
			headers: { origin: ORIGIN },
		});
		expect(anon.statusCode).toBe(401);
		expect((await get(ticket)).statusCode).toBe(200);
	});
});

// App data is read as root: what may be seen is Docker's level on the caller's network, whoever calls.
describe("a volume and the network access policy", () => {
	const file = { volume: "vf_data", path: "/notes.txt" };
	const callers = {
		"the panel": () => appRouter.createCaller(base),
		"an API token": () =>
			appRouter.createCaller(tokenContext(base, { id: "t1", name: "ci" })),
		"the Assistant": () =>
			appRouter.createCaller({ ...base, assistant: { chatId: "c1" } }),
	};

	for (const [who, call] of Object.entries(callers)) {
		test(`view only (Tailscale), ${who}: names yes, contents no`, async () => {
			network = "tailscale";
			const { docker: api } = call();
			const places = await api.volumes.places();
			expect(places.map((p) => p.name)).toContain("vf_data");
			await expect(
				api.volumes.files.list({ volume: "vf_data", path: "/" }),
			).resolves.toBeTruthy();
			await expect(api.volumes.files.prepareDownload(file)).rejects.toThrow(
				refusalMessage("docker", "tailscale", "view"),
			);
			expect(tickets.current.size).toBe(0);
		});

		test(`hidden (internet), ${who}: nothing`, async () => {
			network = "internet";
			const { docker: api } = call();
			const refused = refusalMessage("docker", "internet", "hidden");
			await expect(api.volumes.places()).rejects.toThrow(refused);
			await expect(
				api.volumes.files.list({ volume: "vf_data", path: "/" }),
			).rejects.toThrow(refused);
			await expect(api.volumes.files.prepareDownload(file)).rejects.toThrow(
				refused,
			);
			expect(docker.readVolumeCalls).toHaveLength(0);
			expect(tickets.current.size).toBe(0);
		});
	}

	test("the list of volumes never carries a volume's driver options", async () => {
		await docker.createVolume({
			name: "vf_cifs",
			driver: "local",
			options: {
				type: "cifs",
				device: "//192.168.1.5/data",
				o: "username=user,password=hunter2",
			},
			labels: {},
		});
		const places = await caller.docker.volumes.places();
		expect(places.find((p) => p.name === "vf_cifs")?.closed).toBeTruthy();
		expect(JSON.stringify(places)).not.toMatch(/hunter2|192\.168\.1\.5/);
	});
});

describe("a listing over real HTTP", () => {
	test("is stopped when the browser closes the request", async () => {
		const http = Fastify();
		await http.register(fastifyTRPCPlugin, {
			prefix: "/trpc",
			trpcOptions: { router: appRouter, createContext: () => base },
		});
		await http.listen({ port: 0, host: "127.0.0.1" });
		let seen: AbortSignal | undefined;
		vi.spyOn(services.volumeFiles, "list").mockImplementation(
			(_volume, _path, signal) => {
				seen = signal;
				return new Promise(() => {});
			},
		);
		const { port } = http.server.address() as { port: number };
		const input = encodeURIComponent(
			JSON.stringify({ volume: "vf_data", path: "/" }),
		);
		const leave = new AbortController();
		const request = fetch(
			`http://127.0.0.1:${port}/trpc/docker.volumes.files.list?input=${input}`,
			{ signal: leave.signal },
		).catch(() => undefined);
		await vi.waitFor(() => expect(seen).toBeDefined());
		expect(seen?.aborted).toBe(false);
		leave.abort();
		await request;
		await vi.waitFor(() => expect(seen?.aborted).toBe(true));
		http.server.closeAllConnections();
		await http.close();
	});
});
