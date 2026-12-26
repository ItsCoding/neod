// neod while Docker does not answer: it comes up and answers, and nothing it starts by itself ends the process. A hung daemon
// (one container that cannot be inspected is enough) is when the owner needs the panel.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, type HostDrivers } from "@neo/host";
import { FeatureId } from "@neo/shared";
import { NeoError } from "@neo/shared/errors";
import { desc, eq, like } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { runMigrations } from "./db/migrate.js";
import { type Db, openDb } from "./db/open.js";
import { job, setting, stack, stackRevision } from "./db/schema.js";
import { Gateway } from "./gateway/service.js";

const cleanup: Array<() => Promise<void> | void> = [];
/** The real clock, also while a test turns the hands of its own. */
const realTimeout = globalThis.setTimeout;
afterEach(async () => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** Puts `instead` in the place of every call of the Docker driver that answers with a promise (`watch` and `wall` do not wait). */
function everyCall(
	host: HostDrivers,
	instead: (real: (...args: unknown[]) => unknown, args: unknown[]) => unknown,
): void {
	for (const part of [host.docker, host.docker.compose]) {
		const methods = part as unknown as Record<string, unknown>;
		const names = new Set<string>();
		for (let p = methods; p && p !== Object.prototype; ) {
			for (const name of Object.getOwnPropertyNames(p)) names.add(name);
			p = Object.getPrototypeOf(p);
		}
		for (const name of names) {
			const real = methods[name];
			if (["constructor", "watch", "wall"].includes(name)) continue;
			if (typeof real !== "function") continue;
			methods[name] = (...args: unknown[]) =>
				instead(real.bind(part) as (...a: unknown[]) => unknown, args);
		}
	}
}

/**
 * A server with a past: stacks, a deploy that ended while neod was down, and the old update settings not yet moved. Each of them
 * makes a step of the next start ask Docker.
 */
async function usedServer() {
	const dir = mkdtempSync(join(tmpdir(), "neo-docker-hang-"));
	const db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	cleanup.push(() => {
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
	});
	const build = async () => {
		const app = await createApp({
			db,
			auth: createAuth(db, { now: () => Date.now() }),
			host,
			clock: () => Date.now(),
			stacks: { projects: join(dir, "stacks"), state: join(dir, "state") },
			config: {
				origins: ["https://neo.test"],
				features: [...FeatureId.options],
				version: "9.9.9",
				cookieSecure: "false",
			},
		});
		return app;
	};
	// the mock host seeds its stacks at a start
	vi.stubEnv("NEO_HOST", "mock");
	const before = await build();
	await before.ready();
	await before.close();
	vi.unstubAllEnvs();
	interruptedDeploy(db);
	db.delete(setting).where(like(setting.key, "autoupdate%")).run();
	const start = async (): Promise<FastifyInstance> => {
		const app = await build();
		cleanup.push(() => app.close());
		return app;
	};
	return { db, host, start };
}

/** The newest revision of a stack still says "running", its job says it succeeded: the next start settles it. */
function interruptedDeploy(db: Db): void {
	const row = db.select().from(stack).where(eq(stack.name, "jellyfin")).get();
	if (!row) throw new Error("the mock seed has no jellyfin");
	const rev = db
		.select()
		.from(stackRevision)
		.where(eq(stackRevision.stackId, row.id))
		.orderBy(desc(stackRevision.rev))
		.get();
	if (!rev) throw new Error("the seeded stack has no revision");
	db.insert(job)
		.values({
			id: "deploy-of-before",
			kind: "stack.deploy",
			state: "succeeded",
			target: row.name,
			params: { stack: row.name, rev: rev.rev },
			createdAt: rev.at,
			updatedAt: rev.at,
			runner: "in-process",
		})
		.run();
	db.update(stackRevision)
		.set({ result: "running", jobId: "deploy-of-before" })
		.where(eq(stackRevision.stackId, row.id))
		.run();
}

describe("neod while Docker does not answer", () => {
	test("starts and answers, and does what needs Docker once it answers again", async () => {
		const server = await usedServer();
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		const asked: string[] = [];
		everyCall(server.host, async (real, args) => {
			asked.push(real.name);
			await answered;
			return real(...args);
		});
		const app = await server.start();

		await app.ready();

		expect(asked.length).toBeGreaterThan(0);
		expect((await app.inject("/healthz")).statusCode).toBe(200);
		const moved = () =>
			server.db
				.select()
				.from(setting)
				.where(like(setting.key, "autoupdate%"))
				.all().length;
		expect(moved()).toBe(0);
		answer();
		await vi.waitFor(() => expect(moved()).toBeGreaterThan(0), {
			timeout: 10_000,
		});
	}, 60_000);

	test("a removal of left-over containers that failed is made again after a pause", async () => {
		const server = await usedServer();
		const docker = server.host.docker;
		// a restic container that a killed neod left: its job is no more, and it holds the repository's lock
		const removed: string[] = [];
		const containers = docker.containers.bind(docker);
		const action = docker.containerAction.bind(docker);
		docker.containers = async (filter) => [
			...(await containers(filter)),
			...(removed.length === 0
				? [
						{
							id: "leftover",
							name: "neo-restic-leftover",
							state: "exited",
							labels: { "dev.neo.backup": "1", "dev.neo.job": "job-of-before" },
						} as never,
					]
				: []),
		];
		docker.containerAction = async (id, what) => {
			if (id !== "leftover") return action(id, what);
			removed.push(what);
		};
		let down = true;
		everyCall(server.host, async (real, args) => {
			if (down)
				throw new NeoError("UNAVAILABLE", "docker did not finish in time");
			return real(...args);
		});
		vi.useFakeTimers({
			toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
		});
		const app = await server.start();
		const ready = app.ready();
		await vi.advanceTimersByTimeAsync(5_000);
		await ready;
		expect(removed).toEqual([]);

		down = false;
		await vi.advanceTimersByTimeAsync(61_000);

		expect(removed).toEqual(["remove"]);
	}, 60_000);

	test("app routes are judged again when the networks are read after the gateway started", async () => {
		const server = await usedServer();
		const judged = vi.spyOn(Gateway.prototype, "recheckApps");
		cleanup.push(() => judged.mockRestore());
		let answer = () => {};
		const answered = new Promise<void>((resolve) => {
			answer = resolve;
		});
		everyCall(server.host, async (real, args) => {
			await answered;
			return real(...args);
		});
		const app = await server.start();
		await app.ready();
		expect(judged).not.toHaveBeenCalled();

		answer();

		await vi.waitFor(() => expect(judged).toHaveBeenCalled(), {
			timeout: 10_000,
		});
	}, 60_000);

	test("no call it makes by itself is left to fail unheard", async () => {
		const server = await usedServer();
		const unheard: string[] = [];
		const listen = (error: unknown) => unheard.push(String(error));
		process.on("unhandledRejection", listen);
		cleanup.push(() => void process.off("unhandledRejection", listen));
		vi.useFakeTimers();
		everyCall(
			server.host,
			() =>
				new Promise((_, reject) =>
					setTimeout(
						() =>
							reject(
								new NeoError("UNAVAILABLE", "docker did not finish in time"),
							),
						30_000,
					),
				),
		);
		const app = await server.start();
		const passes = async (halfSeconds: number) => {
			for (let i = 0; i < halfSeconds; i++)
				await vi.advanceTimersByTimeAsync(500);
		};
		let started = false;
		const ready = Promise.resolve(app.ready()).finally(() => {
			started = true;
		});
		// The steps of the start read the disk too, which takes real time. On a busy machine the clock of the test must not run ahead
		// of them, or a step seems to take longer than it may.
		for (let i = 0; i < 120 && !started; i++) {
			await passes(1);
			await new Promise((resolve) => realTimeout(resolve, 100));
		}
		// ten minutes: past every first delay of a timed job
		await passes(1200);
		await ready;
		// closing waits for what is under way, so the calls still out have to end while it does
		const closed = app.close();
		await passes(120);
		await closed;
		vi.useRealTimers();
		// Node names a rejection as unhandled after the turn it happened in
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(unheard).toEqual([]);
	}, 60_000);
});
