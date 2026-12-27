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

describe("the neod command", () => {
	const files = {
		sums: {
			"neod-linux-amd64": "a".repeat(64),
			"neod-linux-arm64": "b".repeat(64),
			"neod-darwin-amd64": "c".repeat(64),
			"neod-darwin-arm64": "d".repeat(64),
		},
		read: (name: string) =>
			name === "neod-linux-amd64" ? Buffer.from("program") : undefined,
	};

	async function served(cli: typeof files | null) {
		const other = fastify();
		registerMemoryPluginRoute(other, {
			devices,
			origin: () => origin,
			originAllowed: (o) => o === ORIGIN,
			cli,
		});
		const ask = (url: string, headers: Record<string, string> = {}) =>
			other.inject({
				method: "GET",
				url,
				remoteAddress: "127.0.0.1",
				headers: { "x-neo-listener": "internal", ...headers },
			});
		return ask;
	}

	test("serves the files and nothing else, to the private listener only", async () => {
		const ask = await served(files);
		const file = await ask("/memory/cli/neod-linux-amd64");
		expect(file.statusCode).toBe(200);
		expect(file.body).toBe("program");
		expect((await ask("/memory/cli/neod-linux-arm64")).statusCode).toBe(404);
		expect((await ask("/memory/cli/sums")).body).toContain(
			`${"a".repeat(64)}  neod-linux-amd64\n`,
		);
		expect((await ask("/memory/cli/..%2f..%2fx")).statusCode).toBe(404);
		expect(
			(await ask("/memory/cli/neod-linux-amd64", { "x-neo-listener": "lan" }))
				.statusCode,
		).toBe(404);
	});

	test("the code's script installs it and lets it connect, the code on standard input", async () => {
		const ask = await served(files);
		const { code } = devices.invite();
		const script = (await ask(`/memory/connect/${code}`)).body;
		expect(script).toContain(`darwin-arm64) want='${"d".repeat(64)}'`);
		expect(script).toContain(
			`printf '%s' "$code" | "$dir/neod" connect --code-stdin "$url"`,
		);
	});

	test("a computer connected before gets the command without a code", async () => {
		const script = (await (await served(files))("/memory/connect/cli")).body;
		expect(script).toContain('"$dir/neod" status');
		expect(script).not.toContain("code=");
		const without = (await (await served(null))("/memory/connect/cli")).body;
		expect(without).toContain("expired");
	});

	test("without the files the code's script connects by itself", async () => {
		const ask = await served(null);
		const { code } = devices.invite();
		const script = (await ask(`/memory/connect/${code}`)).body;
		expect(script).toContain("plugin install neo@neo-os");
		expect(script).not.toContain("neod connect");
	});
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
