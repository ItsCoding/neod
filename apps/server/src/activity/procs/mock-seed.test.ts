import { readFileSync } from "node:fs";
import {
	type FeatureId,
	PROCESS_HISTORY_KEEP_MS,
	ProcessHistoryTop,
} from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { historyTimeline, historyTop } from "./history-query.js";
import { seedMockHistory } from "./mock-seed.js";

const MINUTE = 60_000;
/** A Wednesday afternoon, by the server's own clock: the script's times of day are local. */
const NOW = new Date(2026, 11, 23, 14, 30, 20).getTime();
const at = (daysAgo: number, hour: number, minute = 0) =>
	new Date(2026, 11, 23 - daysAgo, hour, minute).getTime();

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

function seeded(host = "mock", features: FeatureId[] = ["activity"]) {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	seedMockHistory(db, { host, features, now: NOW });
	const count = (table: string) =>
		db.$client.prepare(`select count(*) from ${table}`).pluck().get() as number;
	const top = async (from: number, to: number) =>
		ProcessHistoryTop.parse(await historyTop(db, { from, to }, NOW));
	return { db, count, top };
}

describe("the mock host's seeded history", () => {
	it("is never made on a real host, and main asks for it with the host it runs on", async () => {
		for (const host of ["real", "", "Mock"]) {
			const h = seeded(host);
			expect(h.count("process_recorded")).toBe(0);
			expect(h.count("share_minute")).toBe(0);
			expect(h.count("process_minute")).toBe(0);
		}
		const main = readFileSync(
			new URL("../../main.ts", import.meta.url),
			"utf8",
		);
		expect(main).toContain(
			"seedMockHistory(db, { host: env.NEO_HOST, features, now: Date.now() });",
		);
		expect(main.match(/seedMockHistory\(/g)).toHaveLength(1);
	});

	it("makes none without the feature activity: nothing there would read or prune it", () => {
		expect(seeded("mock", ["docker"]).count("process_recorded")).toBe(0);
	});

	it("leaves a history that is there as it is", async () => {
		const h = seeded();
		const rows = h.count("process_minute");
		seedMockHistory(h.db, {
			host: "mock",
			features: ["activity"],
			now: NOW + 60 * MINUTE,
		});
		expect(h.count("process_minute")).toBe(rows);
	});

	it("covers the 7 days up to the minute before this one, with a gap", async () => {
		const h = seeded();
		const { first, last } = h.db.$client
			.prepare(
				"select min(minute) as first, max(minute) as last from process_recorded",
			)
			.get() as { first: number; last: number };
		expect(first).toBeGreaterThanOrEqual(NOW - PROCESS_HISTORY_KEEP_MS);
		expect(first).toBeLessThan(NOW - PROCESS_HISTORY_KEEP_MS + MINUTE);
		// the recorder writes the running minute itself
		expect(last).toBe(at(0, 14, 29));
		expect((await h.top(at(0, 5, 40), at(0, 6, 20))).recordedMinutes).toBe(0);
		expect((await h.top(at(0, 6, 20), at(0, 7, 0))).recordedMinutes).toBe(40);
	});

	it("has the night's backup named, and the library scan as listings with jellyfin's folder open", async () => {
		const h = seeded();
		const night = await h.top(at(0, 3), at(0, 3, 30));
		const share = (name: string) => night.shares.find((s) => s.share === name);
		expect(share("backups")?.likely).toMatchObject({
			program: "restic",
			minutesOpen: 24,
		});
		expect(share("media")).toMatchObject({
			readBytes: 0,
			writeBytes: 0,
			likely: null,
			openPrograms: ["jellyfin"],
		});
		const media = share("media");
		expect(
			(media?.requests ?? 0) - (media?.neodChecks ?? 0),
		).toBeGreaterThanOrEqual(1000);
		const restic = night.users.find((u) => u.program === "restic");
		expect(restic?.nas[0]).toMatchObject({
			share: "backups",
			certainty: "likely",
			more: 212,
		});
		expect(restic?.nas[0]?.files).toHaveLength(5);
	});

	it("has quiet minutes with only neod's check, minutes with the shares away and reads nobody is named for", async () => {
		const h = seeded();
		const quiet = await h.top(at(0, 1), at(0, 2));
		for (const share of quiet.shares)
			expect(share).toMatchObject({
				readBytes: 0,
				requests: 60,
				neodChecks: 60,
			});
		const away = await h.top(at(1, 16), at(1, 16, 35));
		expect([away.recordedMinutes, away.shares]).toEqual([35, []]);
		const media = (await h.top(at(0, 9, 16), at(0, 9, 27))).shares.find(
			(s) => s.share === "media",
		);
		expect(media?.unnamedBytes).toBeGreaterThan(0);
		expect(media?.likely).toBeNull();
		const { bars } = await historyTimeline(
			h.db,
			{ from: at(1, 14, 30), to: NOW, step: 20 },
			NOW,
		);
		expect(bars.some((b) => b.recordedMinutes === 0)).toBe(true);
	});
});
