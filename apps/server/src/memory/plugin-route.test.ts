import { createHash } from "node:crypto";
import fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTokenService } from "../api-tokens/service.js";
import { BUNDLE } from "../claude-view/plugin/bundle.gen.js";
import { markTunnelRequest } from "../ingress/mark.js";
import { createDevices, type Devices } from "./devices.js";
import { createPluginPackage } from "./plugin-package.js";
import { registerMemoryPluginRoute } from "./plugin-route.js";
import { makeStorage, type StorageHarness } from "./test-support.js";

const ORIGIN = "https://neo.lab.example.com";
const VERSION = BUNDLE.version;
const PATHS = [
	"/memory/plugin/marketplace.json",
	`/memory/plugin/neo-${VERSION}.zip`,
	"/memory/connect/ABCDEFGHJKMNPQRSTUVWXYZ234",
];

let h: StorageHarness;
let devices: Devices;
let app: FastifyInstance;
let origin: string | undefined;
let tunnel: boolean;
const logged: string[] = [];

beforeEach(async () => {
	h = await makeStorage();
	devices = createDevices({
		db: h.db,
		tokens: createTokenService(h.db, h.clock),
		clock: h.clock,
	});
	origin = ORIGIN;
	tunnel = false;
	logged.length = 0;
	app = fastify({
		logger: { level: "info", stream: { write: (l) => void logged.push(l) } },
	});
	app.addHook("onRequest", async (request) => {
		if (tunnel)
			markTunnelRequest(request.raw, {
				subject: "s",
				email: "owner@example.com",
			});
	});
	registerMemoryPluginRoute(app, {
		devices,
		origin: () => origin,
		originAllowed: (o) => o === ORIGIN,
	});
});
afterEach(async () => {
	await app.close();
	await h.cleanup();
});

const get = (
	url: string,
	headers: Record<string, string> = {},
	remoteAddress = "127.0.0.1",
) =>
	app.inject({
		method: "GET",
		url,
		remoteAddress,
		headers: { "x-neo-listener": "internal", ...headers },
	});

describe("what a computer fetches", () => {
	test("the marketplace names the zip that is served, with its checksum, without sign-in", async () => {
		const market = await get("/memory/plugin/marketplace.json");
		expect(market.statusCode).toBe(200);
		expect(market.headers["content-type"]).toContain("application/json");
		const source = market.json().plugins[0].source;
		expect(source.url).toBe(`${ORIGIN}/memory/plugin/neo-${VERSION}.zip`);
		const zip = await get(new URL(source.url).pathname);
		expect(zip.statusCode).toBe(200);
		expect(zip.headers["content-type"]).toBe("application/zip");
		expect(createHash("sha256").update(zip.rawPayload).digest("hex")).toBe(
			source.sha256,
		);
		expect(zip.rawPayload.equals(createPluginPackage().zip)).toBe(true);
	});

	test("the script for an open code connects, and fetching it does not use the code", async () => {
		const { code } = devices.invite();
		for (let i = 0; i < 2; i++) {
			const res = await get(`/memory/connect/${code}`);
			expect(res.statusCode).toBe(200);
			expect(res.headers["content-type"]).toContain("text/plain");
			expect(res.headers["cache-control"]).toBe("no-store");
			expect(res.body).toContain(`code='${code}'`);
			expect(res.body).toContain(`url='${ORIGIN}'`);
		}
		expect(devices.redeem(code)).toBe(true);
	});

	test("a used, old, unknown or odd code gets a script that only says so", async () => {
		const used = devices.invite().code;
		devices.redeem(used);
		const old = devices.invite().code;
		h.now.value += 10 * 60_000 + 1;
		for (const code of [
			used,
			old,
			"ABCDEFGHJKMNPQRSTUVWXYZ234",
			encodeURIComponent("a';reboot;'"),
			"x".repeat(3000),
		]) {
			const res = await get(`/memory/connect/${code}`);
			expect(res.statusCode, code).toBe(200);
			expect(res.body).toContain("already used or has expired");
			expect(res.body).not.toContain("reboot");
			expect(res.body).not.toContain("url=");
		}
	});

	test("the address comes from neod's private name, never from the request", async () => {
		const { code } = devices.invite();
		const res = await get(`/memory/connect/${code}`, {
			host: "evil.example.net",
			"x-forwarded-host": "evil.example.net",
		});
		expect(res.body).not.toContain("evil");
		origin = undefined;
		for (const path of PATHS) expect((await get(path)).statusCode).toBe(404);
	});

	test("the private listener on loopback only, no tunnel, no LAN port, no foreign page", async () => {
		for (const path of PATHS) {
			expect((await get(path, { "x-neo-listener": "lan" })).statusCode).toBe(
				404,
			);
			expect((await get(path, {}, "192.168.1.5")).statusCode).toBe(404);
			expect(
				(await get(path, { origin: "https://evil.example.net" })).statusCode,
			).toBe(403);
			tunnel = true;
			expect((await get(path)).statusCode).toBe(404);
			tunnel = false;
			expect((await get(path)).statusCode).toBe(200);
		}
		const bare = await app.inject({
			method: "GET",
			url: PATHS[0] as string,
			remoteAddress: "127.0.0.1",
		});
		expect(bare.statusCode).toBe(404);
	});

	test("the code is in no log line", async () => {
		const { code } = devices.invite();
		await get(`/memory/connect/${code}`);
		await get(`/memory/connect/${code}`, { "x-neo-listener": "lan" });
		expect(logged.join("")).not.toContain(code);
	});
});
