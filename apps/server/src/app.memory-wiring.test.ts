import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeatureId } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type AppHarness,
	createAppHarness,
	ORIGIN,
} from "../test/assistant-app.js";
import { apiToken, sealedSecret } from "./db/schema.js";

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

const start = async (features: FeatureId[]) => {
	h = await createAppHarness({
		features,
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
		const session = await login();
		const invite = await session.mutate("memory.invite", undefined);
		expect(invite.status).not.toBe(200);
		expect(db.select().from(apiToken).all()).toEqual([]);
		expect(db.select().from(sealedSecret).all()).toEqual([]);
		await expect(stat(join(dir, "memory"))).rejects.toThrow();
		await expect(stat(join(dir, "memory-deletions"))).rejects.toThrow();
	});

	test("on: the app's code connects a computer, which then sends without a cookie or an Origin", async () => {
		const { login } = await start(["home", "memory"]);
		const session = await login();
		const invite = await session.mutate("memory.invite", undefined);
		expect(invite.status).toBe(200);
		const { command, expiresAt } = invite.body.result.data;
		expect(expiresAt).toBeGreaterThan(0);
		const code = new RegExp(
			`^curl -fsSL ${ORIGIN}/memory/connect/([0-9A-Z]{4}-[0-9A-Z]{4}) \\| sh$`,
		).exec(command)?.[1];
		expect(code).toBeDefined();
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
