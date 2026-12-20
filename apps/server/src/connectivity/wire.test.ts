import { createHost } from "@neo/host";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createConnectivity } from "./wire.js";

afterEach(() => {
	vi.useRealTimers();
});

describe("createConnectivity start", () => {
	test("a Docker daemon that never answers does not hold up the start: it waits two seconds at most", async () => {
		vi.useFakeTimers();
		const db = openDb(":memory:");
		runMigrations(db);
		const host = createHost({ NEO_HOST: "mock" });
		// the daemon hangs: the listing of its networks never comes back
		host.docker.networks = () => new Promise(() => {});
		const parts = createConnectivity(
			{
				db,
				clock: Date.now,
				host,
				cloudflare: () => undefined,
				onError: () => {},
			},
			{ mock: true },
		);
		let started = false;
		const start = parts.start().then(() => {
			started = true;
		});
		await vi.advanceTimersByTimeAsync(1900);
		expect(started).toBe(false);
		await vi.advanceTimersByTimeAsync(200);
		await start;
		expect(started).toBe(true);
		parts.stop();
	});

	test("with a daemon that answers, the start does not wait for the timer", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const parts = createConnectivity(
			{
				db,
				clock: Date.now,
				host: createHost({ NEO_HOST: "mock" }),
				cloudflare: () => undefined,
				onError: () => {},
			},
			{ mock: true },
		);
		const before = Date.now();
		await parts.start();
		expect(Date.now() - before).toBeLessThan(1500);
		parts.stop();
	});
});
