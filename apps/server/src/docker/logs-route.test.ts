import { createHost, type DockerDriver } from "@neo/host";
import { NeoError } from "@neo/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, test } from "vitest";
import { lanOf } from "../../test/signin.js";
import type { Auth } from "../auth/sessions.js";
import { MAX_DOWNLOAD_BYTES, registerLogsDownload } from "./logs-route.js";

const ORIGIN = "https://neo.example.test";
const NOW = 1_800_000_000_000;

let app: FastifyInstance | undefined;
let signedIn = true;
let enabled = true;
const auth = {
	validate: (cookie: string) =>
		signedIn && cookie.includes("neo_session=ok") ? { id: "s1" } : null,
	isActive: () => signedIn,
} as unknown as Auth;

afterEach(async () => {
	await app?.close();
	app = undefined;
});

async function boot(docker?: DockerDriver) {
	signedIn = true;
	enabled = true;
	const driver = docker ?? createHost({ NEO_HOST: "mock" }).docker;
	app = Fastify();
	registerLogsDownload(app, {
		docker: () => (enabled ? driver : undefined),
		auth,
		networkOf: lanOf,
		origins: [ORIGIN],
		clock: () => NOW,
	});
	await app.ready();
	return driver;
}

const get = (
	file: string,
	headers: Record<string, string> = { origin: ORIGIN },
	query = "",
) =>
	app?.inject({
		method: "GET",
		url: `/api/docker/logs/${file}${query}`,
		headers: { cookie: "neo_session=ok", ...headers },
	});

async function aStack(driver: DockerDriver): Promise<string> {
	const all = await driver.containers({ all: true });
	const project = all.find((c) => c.project)?.project;
	if (!project) throw new Error("the mock has no stack");
	return project;
}

describe("GET /api/docker/logs/<stack>.txt", () => {
	test("gives the lines of the stack's containers as an attachment", async () => {
		const driver = await boot();
		const stack = await aStack(driver);
		const res = await get(`${stack}.txt`, { origin: ORIGIN }, "?since=0");
		expect(res?.statusCode).toBe(200);
		expect(res?.headers["content-type"]).toMatch(/^text\/plain/);
		expect(res?.headers["content-disposition"]).toBe(
			`attachment; filename="${stack}-logs.txt"`,
		);
		expect(res?.headers["cache-control"]).toBe("no-store");
		expect(res?.body.length).toBeGreaterThan(0);
		expect(res?.body).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z \S+ (stdout|stderr) /);
	});

	test("says so when the computer of the stack is away", async () => {
		const driver = createHost({ NEO_HOST: "mock" }).docker;
		await boot({
			...driver,
			containers: async () => {
				throw new NeoError("UNAVAILABLE", "box-2 is offline.");
			},
		});
		const res = await get("web.txt");
		expect(res?.statusCode).toBe(503);
		expect(res?.json()).toEqual({ error: "box-2 is offline." });
	});

	test("needs the session cookie", async () => {
		const driver = await boot();
		const stack = await aStack(driver);
		const none = await app?.inject({
			method: "GET",
			url: `/api/docker/logs/${stack}.txt`,
			headers: { origin: ORIGIN },
		});
		expect(none?.statusCode).toBe(401);
		const wrong = await get(`${stack}.txt`, {
			origin: ORIGIN,
			cookie: "neo_session=bad",
		});
		expect(wrong?.statusCode).toBe(401);
		signedIn = false;
		expect((await get(`${stack}.txt`))?.statusCode).toBe(401);
	});

	test("needs an allow-listed Origin, or a Referer from the page when the browser sends no Origin", async () => {
		const driver = await boot();
		const stack = await aStack(driver);
		const file = `${stack}.txt`;
		expect(
			(await get(file, { origin: "https://evil.example" }))?.statusCode,
		).toBe(403);
		expect((await get(file, {}))?.statusCode).toBe(403);
		expect(
			(await get(file, { referer: "https://evil.example/neo" }))?.statusCode,
		).toBe(403);
		expect(
			(await get(file, { referer: `${ORIGIN}/docker/${stack}` }))?.statusCode,
		).toBe(200);
		// a foreign Origin is not rescued by a good Referer
		expect(
			(
				await get(file, {
					origin: "https://evil.example",
					referer: `${ORIGIN}/x`,
				})
			)?.statusCode,
		).toBe(403);
	});

	test("hostile or unknown names are 404 and a bad since is 400; the feature switch closes the route", async () => {
		const driver = await boot();
		const stack = await aStack(driver);
		for (const file of [
			"nope.txt",
			"..%2F..%2Fetc%2Fpasswd.txt",
			"a.b.txt",
			`${stack}.log`,
			`${stack}`,
		])
			expect((await get(file))?.statusCode, file).toBe(404);
		expect(
			(await get(`${stack}.txt`, undefined, "?since=abc"))?.statusCode,
		).toBe(400);
		expect(
			(await get(`${stack}.txt`, undefined, `?since=${NOW + 1}`))?.statusCode,
		).toBe(400);
		enabled = false;
		expect((await get(`${stack}.txt`))?.statusCode).toBe(404);
	});

	test("stops at the size limit and says so", async () => {
		const driver = await boot();
		const stack = await aStack(driver);
		const container = (
			await driver.containers({ project: stack, all: true })
		)[0];
		const big = "x".repeat(8000);
		const fake = {
			containers: async () => [container],
			logs: (_ids: string[], _o: unknown, onLine: (l: unknown) => void) => {
				let stopped = false;
				const done = (async () => {
					for (let i = 0; i < 20_000 && !stopped; i++)
						onLine({
							container: container?.id,
							stream: "stdout",
							at: NOW - 1000,
							text: big,
						});
				})();
				return {
					stop: () => {
						stopped = true;
					},
					done,
				};
			},
		} as unknown as DockerDriver;
		await app?.close();
		await boot(fake);
		const res = await get(`${stack}.txt`);
		expect(
			res?.body.endsWith(
				"the download stops here: it reached its size limit]\n",
			),
		).toBe(true);
		expect(res?.body.length).toBeLessThan(MAX_DOWNLOAD_BYTES + 1000);
	});
});
