import { type ContainerRecord, createHost } from "@neo/host";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { BackupService } from "./backups/engine.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";

// The start of the real app on the mock host: Fastify fails it when one `onReady` hook takes 10 s.

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	vi.unstubAllEnvs();
});

describe("start", () => {
	// A worker container stuck on a NAS that is off (the mounts are `hard`) is not stopped until the NAS answers.
	test.each(["dev.neo.icloud", "dev.neo.takeout"])(
		"a leftover %s container that does not stop does not hold it up",
		async (label) => {
			vi.stubEnv("NEO_HOST", "mock");
			const db = openDb(":memory:");
			runMigrations(db);
			const host = createHost({ NEO_HOST: "mock" });
			const containers = host.docker.containers.bind(host.docker);
			host.docker.containers = async (filter) => {
				const found = await containers(filter);
				const stuck: ContainerRecord = {
					...(found[0] as ContainerRecord),
					id: "stuck",
					name: "stuck",
					state: "running",
					labels: { [label]: "1", "dev.neo.job": "over" },
				};
				return [...found, stuck];
			};
			const action = host.docker.containerAction.bind(host.docker);
			const stopped: string[] = [];
			host.docker.containerAction = (id, what) => {
				if (id !== "stuck") return action(id, what);
				stopped.push(what);
				return new Promise<never>(() => {});
			};
			const app = await createApp({
				db,
				auth: createAuth(db, { now: () => Date.now() }),
				host,
				clock: () => Date.now(),
				dataKey: Buffer.alloc(32, 1),
				config: {
					origins: ["https://neo.test"],
					features: ["docker", "docker.backups", "settings.storage"],
					version: "1",
					cookieSecure: "false",
				},
			});
			cleanup.push(async () => {
				await app.close();
				db.$client.close();
			});
			await app.ready();
			// the sweep did find the container, and is still waiting for it
			await vi.waitFor(() => expect(stopped).toEqual(["stop"]));
		},
	);
});

describe("stop", () => {
	// onClose hooks run last-registered first, and some of them wait: no layer merge may begin while they do
	test("the backups stop merging before anything else is taken down", async () => {
		vi.stubEnv("NEO_HOST", "mock");
		const db = openDb(":memory:");
		runMigrations(db);
		const app = await createApp({
			db,
			auth: createAuth(db, { now: () => Date.now() }),
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => Date.now(),
			dataKey: Buffer.alloc(32, 1),
			config: {
				origins: ["https://neo.test"],
				features: ["machines", "machines.backups", "settings.storage"],
				version: "1",
				cookieSecure: "false",
			},
		});
		cleanup.push(() => {
			db.$client.close();
		});
		const merging = vi.spyOn(BackupService.prototype, "stopMerging");
		let stoppedFirst = false;
		app.addHook("onClose", async () => {
			stoppedFirst = merging.mock.calls.length > 0;
		});
		await app.ready();
		await app.close();
		expect(stoppedFirst).toBe(true);
		merging.mockRestore();
	});
});
