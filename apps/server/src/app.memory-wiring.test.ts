import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_GATEWAY_SETTINGS, type FeatureId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type AppHarness,
	createAppHarness,
	PASSWORD,
} from "../test/assistant-app.js";
import {
	apiToken,
	audit,
	memoryDevice,
	sealedSecret,
	setting,
} from "./db/schema.js";

let dir: string;
let h: AppHarness | undefined;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-memory-app-"));
});
afterEach(async () => {
	await h?.close();
	h = undefined;
	rmSync(dir, { recursive: true, force: true });
});

/** The gateway's private names, as the owner sets them up. */
const names = (db: AppHarness["db"]) =>
	db
		.insert(setting)
		.values({
			key: "gateway",
			value: {
				...DEFAULT_GATEWAY_SETTINGS,
				names: { base: "example.com", sub: "lab" },
			},
			updatedAt: 1,
		})
		.run();

/** What a computer fetches: the same way in, without a cookie. */
const get = (url: string) =>
	(h as AppHarness).app.inject({
		method: "GET",
		url,
		remoteAddress: "127.0.0.1",
		headers: { "x-neo-listener": "internal" },
	});

const start = async (features: FeatureId[], named = true) => {
	h = await createAppHarness({
		features,
		...(named && { seed: names }),
		appDeps: {
			dataKey: randomBytes(32),
			memory: { dir: join(dir, "memory") },
		},
	});
	return h;
};

/** A request of a computer: no cookie, no Origin, through Caddy on loopback. */
const post = (
	route: string,
	body: unknown,
	token?: string,
	headers: Record<string, string> = {},
	remoteAddress = "127.0.0.1",
) =>
	(h as AppHarness).app.inject({
		method: "POST",
		url: `/api/memory/device/${route}`,
		remoteAddress,
		headers: {
			"x-neo-listener": "internal",
			"content-type": "application/json",
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...headers,
		},
		payload: JSON.stringify(body),
	});

describe("Memory in the app", () => {
	test("off: the routes are a 404, and no folder, key or token is made", async () => {
		const { db, login } = await start(["home"]);
		for (const route of ["connect", "hello", "answer", "rows"])
			expect((await post(route, {})).statusCode).toBe(404);
		for (const url of [
			"/memory/plugin/marketplace.json",
			"/memory/connect/ABCDEFGHJKMNPQRSTUVWXYZ234",
		])
			expect((await get(url)).statusCode).toBe(404);
		const session = await login();
		const invite = await session.mutate("memory.invite", undefined);
		expect(invite.status).not.toBe(200);
		expect(db.select().from(apiToken).all()).toEqual([]);
		expect(db.select().from(sealedSecret).all()).toEqual([]);
		await expect(stat(join(dir, "memory"))).rejects.toThrow();
		await expect(stat(join(dir, "memory-deletions"))).rejects.toThrow();
	});

	test("without private names there is no command: computers could not reach it", async () => {
		for (const [features, named] of [
			[["home", "memory"], true],
			[["home", "memory", "gateway"], false],
		] as const) {
			const { login, db } = await start([...features], named);
			const invite = await (await login()).mutate("memory.invite", undefined);
			expect(invite.status).not.toBe(200);
			expect(JSON.stringify(invite.body)).toContain("private names");
			expect(db.select().from(apiToken).all()).toEqual([]);
			await h?.close();
			h = undefined;
		}
	});

	test("receiving: its state for the overview, and a confirmation only after the password", async () => {
		const { login, db } = await start(["home", "memory"]);
		const session = await login();
		const state = async () =>
			(await session.query("memory.receiving.state")).body.result.data;
		expect(await state()).toEqual({ open: true, reason: null });
		// a computer in the database and no list: a restore on a new machine
		db.insert(memoryDevice)
			.values({
				id: "d1",
				name: "laptop",
				platform: "linux",
				tokenId: "t1",
				createdAt: 1,
			})
			.run();
		expect(await state()).toEqual({ open: false, reason: "list-missing" });
		const refused = await session.mutate("memory.receiving.confirm", undefined);
		expect(refused.status).toBe(403);
		expect(await state()).toMatchObject({ open: false });
		await session.mutate("auth.confirm", { password: PASSWORD });
		const done = await session.mutate("memory.receiving.confirm", undefined);
		expect(done.status).toBe(200);
		expect(await state()).toEqual({ open: true, reason: null });
		expect(
			db
				.select()
				.from(audit)
				.all()
				.map((a) => a.action),
		).toContain("memory.receiving.confirm");
	});

	test("a computer's token ended in Settings removes the computer", async () => {
		const { login, db } = await start(["home", "memory", "gateway"]);
		const session = await login();
		const invite = await session.mutate("memory.invite", undefined);
		const code = /connect\/([0-9A-Z-]+) /.exec(invite.body.result.data.command);
		const connected = await post("connect", {
			v: 1,
			code: code?.[1],
			name: "laptop",
			platform: "linux",
		});
		const tokenId = db.select().from(apiToken).all()[0]?.id;
		await session.mutate("apiTokens.revoke", { id: tokenId });
		expect(db.select().from(memoryDevice).all()[0]?.revokedAt).not.toBeNull();
		const list = await readFile(
			join(dir, "memory-deletions", "decisions.jsonl"),
			"utf8",
		);
		expect(list).toContain(
			`{"kind":"removed","device":"${connected.json().device}"`,
		);
	});

	test("on: the app's code connects a computer, which then sends without a cookie or an Origin", async () => {
		const { login } = await start(["home", "memory", "gateway"]);
		const session = await login();
		const invite = await session.mutate("memory.invite", undefined);
		expect(invite.status).toBe(200);
		const { command, expiresAt } = invite.body.result.data;
		expect(expiresAt).toBeGreaterThan(0);
		const code =
			/^curl -fsS https:\/\/neo\.lab\.example\.com\/memory\/connect\/([2-9A-HJ-NP-Z]{26}) \| sh$/.exec(
				command,
			)?.[1];
		expect(code).toBeDefined();
		const script = await get(`/memory/connect/${code}`);
		expect(script.statusCode).toBe(200);
		expect(script.body).toContain("url='https://neo.lab.example.com'");
		const market = await get("/memory/plugin/marketplace.json");
		const source = market.json().plugins[0].source;
		expect((await get(new URL(source.url).pathname)).statusCode).toBe(200);
		const connected = await post("connect", {
			v: 1,
			code,
			name: "laptop",
			platform: "linux",
		});
		expect(connected.statusCode).toBe(200);
		const { token } = connected.json();
		const localId = randomUUID();
		const answered = await post(
			"answer",
			{ v: 1, localId, name: "app", answer: "yes" },
			token,
		);
		expect(answered.json()).toMatchObject({ answer: "yes" });
		const sent = await post(
			"rows",
			{
				v: 1,
				localId,
				session: "claude-1",
				yesAt: answered.json().yesAt,
				rows: [{ uuid: "u1", at: 1, kind: "message", text: "hello" }],
			},
			token,
		);
		expect(sent.json()).toEqual({ stored: 1, known: 0 });
		expect((await stat(join(dir, "memory"))).isDirectory()).toBe(true);
		// the tunnel, the LAN port and a foreign page stay out
		const hello = { v: 1, folders: [] };
		expect(
			(await post("hello", hello, token, { "x-neo-listener": "tunnel" }))
				.statusCode,
		).toBe(403);
		expect(
			(await post("hello", hello, token, {}, "192.168.1.20")).statusCode,
		).toBe(404);
		expect(
			(
				await post("hello", hello, token, {
					origin: "https://evil.example.com",
				})
			).statusCode,
		).toBe(403);
		// a computer's token opens nothing else of the panel
		const trpc = await (h as AppHarness).app.inject({
			url: "/trpc/features.list",
			headers: { authorization: `Bearer ${token}` },
		});
		expect(trpc.statusCode).not.toBe(200);
		const elsewhere = await (h as AppHarness).app.inject({
			method: "POST",
			url: "/api/memory/device/hello/x",
			headers: { "content-type": "application/json" },
			payload: "{}",
		});
		expect(elsewhere.statusCode).toBeGreaterThanOrEqual(400);
	});
});
