import { get as httpGet } from "node:http";
import type { AddressInfo } from "node:net";
import { TRANSPORT_REFUSED_MESSAGE } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { lanOf } from "../../../test/signin.js";
import type { Auth } from "../../auth/sessions.js";
import type { Context } from "../../context.js";
import type { Csrf } from "../../csrf.js";
import { audit } from "../../db/schema.js";
import type { PanelPolicy } from "../../panel-policy.js";
import { appRouter } from "../../routers/index.js";
import { registerBackupDownloadRoute } from "../download-route.js";
import { type BrowseRig, browseRig } from "./test-support.js";

// The whole way of a download: `backups.items.downloadLink` and `GET /api/backups/download/<token>`.

const ORIGIN = "https://neo.example.test";
let rig: BrowseRig;
let app: FastifyInstance;
let caller: ReturnType<typeof appRouter.createCaller>;
let peerAddress = "127.0.0.1";
const refusal = vi.fn();

beforeEach(async () => {
	peerAddress = "127.0.0.1";
	refusal.mockClear();
	rig = await browseRig();
	const db = rig.rig.h.db;
	const auth = {
		validate: (cookie: string) =>
			cookie.includes("neo_session=ok")
				? { id: "s1", ownerId: "owner1" }
				: cookie.includes("neo_session=other")
					? { id: "s2", ownerId: "owner1" }
					: null,
		isActive: () => true,
	} as unknown as Auth;
	const policy = {
		allowedOrigins: () => [ORIGIN],
		hostAllowed: () => true,
		transportMode: () => "interim",
		clientIp: () => "9.9.9.9",
	} as unknown as PanelPolicy;
	const ctx = {
		deps: { db, auth, clock: () => rig.rig.h.now.value },
		csrf: { valid: () => true },
		services: { backupItems: rig.items },
		session: { id: "s1", ownerId: "owner1" },
		ip: "127.0.0.1",
		network: "lan",
		get peer() {
			return peerAddress;
		},
		forwardedProto: undefined,
		policy,
		refusal,
		csrfHeader: "t",
	} as unknown as Context;
	caller = appRouter.createCaller(ctx);
	app = Fastify();
	registerBackupDownloadRoute(app, {
		db,
		clock: () => rig.rig.h.now.value,
		auth,
		networkOf: lanOf,
		csrf: { token: () => "t", valid: () => true } as unknown as Csrf,
		policy,
		refusal,
		peerAddress: () => "127.0.0.1",
		browse: () => rig.items.browse,
	});
	await app.ready();
});
afterEach(async () => {
	await app.close();
	await rig.close();
});

const get = (
	url: string,
	headers: Record<string, string> = { origin: ORIGIN },
	cookie = "neo_session=ok",
) =>
	app.inject({
		method: "GET",
		url,
		headers: { ...(cookie ? { cookie } : {}), ...headers },
	});

const downloads = () =>
	rig.rig.h.db
		.select()
		.from(audit)
		.all()
		.filter((r) => r.action.startsWith("backup.item.download"));

async function link(path: string, contents?: Record<string, string>) {
	const { item, pointId } = await rig.stackBackup(contents);
	const made = await caller.backups.items.downloadLink({
		id: item.id,
		pointId,
		paths: [path],
	});
	return { item, made };
}

describe("a download of a backup", () => {
	test("the link, then the file with its length, a safe name and no caching; both are audited", async () => {
		const { item, made } = await link("/data/app_data/notes.txt", {
			"/data/app_data/notes.txt": "plain notes",
		});
		expect(made.url).toMatch(/^\/api\/backups\/download\/[0-9a-f]{64}$/);
		const res = await get(made.url);
		expect(res.statusCode).toBe(200);
		expect(res.payload).toBe("plain notes");
		expect(res.headers["content-length"]).toBe("11");
		expect(res.headers["content-type"]).toBe("application/octet-stream");
		expect(res.headers["content-disposition"]).toContain(
			'filename="notes.txt"',
		);
		expect(res.headers["cache-control"]).toBe("no-store");
		expect(res.headers["x-content-type-options"]).toBe("nosniff");
		expect(downloads().map((r) => [r.action, r.target])).toEqual([
			["backup.item.download-link", item.id],
			["backup.item.download", item.id],
		]);
	});

	test("a name from the backup cannot break out of the header", async () => {
		const { made } = await link('/data/app_data/we"ird;\\name.txt', {
			'/data/app_data/we"ird;\\name.txt': "x",
		});
		const res = await get(made.url);
		expect(res.statusCode).toBe(200);
		const header = String(res.headers["content-disposition"]);
		expect(header).toMatch(
			/^attachment; filename="[^"\\\n]*"; filename\*=UTF-8''/,
		);
		expect(header).not.toContain('we"ird');
	});

	test("a HEAD request (a download manager, a link preview) neither spends the token nor starts restic", async () => {
		const { made } = await link("/data/app_data/notes.txt", {
			"/data/app_data/notes.txt": "plain notes",
		});
		const streams = rig.rig.restic.streams.length;
		const head = await app.inject({
			method: "HEAD",
			url: made.url,
			headers: { cookie: "neo_session=ok", origin: ORIGIN },
		});
		expect(head.statusCode).toBe(405);
		expect(head.headers.allow).toBe("GET");
		expect(rig.rig.restic.streams.length).toBe(streams);
		// the link still works once
		const res = await get(made.url);
		expect(res.statusCode).toBe(200);
		expect(res.payload).toBe("plain notes");
		expect(
			downloads().filter((r) => r.action === "backup.item.download"),
		).toHaveLength(1);
	});

	test("a folder comes as a zip", async () => {
		const { made } = await link("/data/app_data/dir", {
			"/data/app_data/dir/one.txt": "1",
		});
		const res = await get(made.url);
		expect(res.statusCode).toBe(200);
		expect(res.headers["content-type"]).toBe("application/zip");
		expect(res.headers["content-disposition"]).toContain('filename="dir.zip"');
		expect(res.headers["content-length"]).toBeUndefined();
		expect(res.rawPayload.subarray(0, 2).toString()).toBe("PK");
	});

	test("it works once, not for another session, not without a session or the page's origin", async () => {
		const { made } = await link("/data/app_data/data.txt");
		expect((await get(made.url, { origin: ORIGIN }, "")).statusCode).toBe(401);
		expect(
			(await get(made.url, { origin: "https://evil.example" })).statusCode,
		).toBe(403);
		// another signed-in session gets nothing and does not use it up
		expect(
			(await get(made.url, { origin: ORIGIN }, "neo_session=other")).statusCode,
		).toBe(404);
		expect((await get(made.url)).statusCode).toBe(200);
		expect((await get(made.url)).statusCode).toBe(404);
	});

	test("a malformed or unknown token is 404, a link of a minute ago is gone", async () => {
		expect((await get("/api/backups/download/short")).statusCode).toBe(404);
		expect(
			(await get(`/api/backups/download/${"0".repeat(64)}`)).statusCode,
		).toBe(404);
		const { made } = await link("/data/app_data/data.txt");
		rig.rig.h.now.value += 61_000;
		expect((await get(made.url)).statusCode).toBe(404);
	});

	test("the link needs the transport rule, and checks the paths: nothing is prepared for a bad one", async () => {
		const { item, pointId } = await rig.stackBackup();
		await expect(
			caller.backups.items.downloadLink({
				id: item.id,
				pointId,
				paths: ["/etc/passwd"],
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		peerAddress = "198.51.100.5";
		await expect(
			caller.backups.items.downloadLink({
				id: item.id,
				pointId,
				paths: ["/data/app_data/data.txt"],
			}),
		).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
		expect(rig.items.browse && rig.rig.restic.streams.length).toBe(0);
	});

	test("a request that is closed while the file streams stops restic", async () => {
		const { made } = await link("/data/app_data/big.bin", {
			"/data/app_data/big.bin": "x".repeat(3_000_000),
		});
		const address = await app.listen({ port: 0, host: "127.0.0.1" });
		const port = (app.server.address() as AddressInfo).port;
		void address;
		await new Promise<void>((resolve, reject) => {
			const req = httpGet(
				{
					host: "127.0.0.1",
					port,
					path: made.url,
					headers: { origin: ORIGIN, cookie: "neo_session=ok" },
				},
				(res) => {
					res.once("data", () => {
						// the first bytes came: the client goes away
						req.destroy();
						resolve();
					});
				},
			);
			req.on("error", () => resolve());
			setTimeout(() => reject(new Error("no data")), 5000);
		});
		await vi.waitFor(() => expect(rig.rig.restic.streamKills).toBe(1), {
			timeout: 3000,
		});
	});
});
