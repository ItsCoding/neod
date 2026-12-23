import { createHost } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, expect, test, vi } from "vitest";
import { createApp } from "../../app.js";
import { createAuth } from "../../auth/sessions.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { createHistoryKeeper } from "./wiring.js";

const DAY = 24 * 3_600_000;
const NOW = 1_800_000_000_000;

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0)) await fn();
	vi.useRealTimers();
});

async function panel(features: FeatureId[]) {
	const db = openDb(":memory:");
	runMigrations(db);
	const app = await createApp({
		db,
		auth: createAuth(db, { now: () => NOW }),
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => NOW,
		config: {
			origins: ["https://neo.test"],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	/** A minute of history, `days` before now, with a file name in it. */
	const recorded = (days: number) => {
		const minute = NOW - days * DAY;
		db.$client
			.prepare("insert into process_recorded (minute, seconds) values (?, 60)")
			.run(minute);
		db.$client
			.prepare(
				"insert into process_minute (minute, app_kind, app, program, command, read_bytes, write_bytes, nas) values (?, 'host', 'Host', 'cp', 'cp /a /b', 1, 0, ?)",
			)
			.run(minute, '[{"share":"photos","files":[{"path":"/a"}]}]');
	};
	const minutes = (table: string) =>
		db.$client
			.prepare(`select minute from ${table} order by minute`)
			.pluck()
			.all();
	return { app, recorded, minutes };
}

test("without the feature activity what is older than 7 days still goes, at the start and every hour", async () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const { app, recorded, minutes } = await panel(["home"]);
	recorded(8);
	recorded(1);
	await app.ready();
	for (const table of ["process_recorded", "process_minute"])
		expect(minutes(table)).toEqual([NOW - DAY]);

	recorded(9);
	await vi.advanceTimersByTimeAsync(3_600_000 - 1);
	expect(minutes("process_minute")).toHaveLength(2);
	await vi.advanceTimersByTimeAsync(1);
	expect(minutes("process_minute")).toEqual([NOW - DAY]);

	await app.close();
	// none is left, the history's hourly one among them
	expect(vi.getTimerCount()).toBe(0);
});

test("stopping the keeper ends its hourly pruning, however often it was started", () => {
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => db.$client.close());
	const keeper = createHistoryKeeper({
		db,
		clock: () => NOW,
		onError: (error) => {
			throw error;
		},
	});
	keeper.start();
	keeper.start();
	expect(vi.getTimerCount()).toBe(1);
	keeper.stop();
	expect(vi.getTimerCount()).toBe(0);
});
