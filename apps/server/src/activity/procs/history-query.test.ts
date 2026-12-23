import {
	HISTORY_STEPS,
	type HistoryNas,
	PROCESS_HISTORY_KEEP_MS,
	ProcessHistoryTop,
	ProcessTimeline,
} from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { historyTimeline, historyTop } from "./history-query.js";
import { HistoryStore, type ShareRow, type UserRow } from "./history-store.js";

const MINUTE = 60_000;
const NOW = Date.parse("2026-10-20T12:00:00Z");
/** Two hours before now. */
const T = NOW - 120 * MINUTE;

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const share = (name: string, o: Partial<ShareRow> = {}): ShareRow => ({
	share: name,
	readBytes: 0,
	writeBytes: 0,
	dataOps: 0,
	listOps: 0,
	checkOps: 1,
	neodChecks: 1,
	named: "nobody",
	...o,
});

const user = (program: string, o: Partial<UserRow> = {}): UserRow => ({
	appKind: "service",
	app: program,
	service: null,
	program,
	processes: 1,
	command: `${program} --run`,
	readBytes: 100,
	writeBytes: 0,
	netRxBytes: 0,
	netTxBytes: 0,
	cpuMs: 0,
	nas: null,
	...o,
});

const holding = (
	name: string,
	certainty: HistoryNas["certainty"],
	paths: string[] = [],
	more = 0,
): HistoryNas[] => [
	{
		share: name,
		certainty,
		files: paths.map((path) => ({ path, place: "share" as const })),
		more,
	},
];

function history() {
	const db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	const store = new HistoryStore({
		db,
		onError: (error) => {
			throw error;
		},
	});
	return {
		db,
		/** `at`: minutes after `T`. */
		add(
			at: number,
			shares: ShareRow[] = [],
			users: UserRow[] = [],
			seconds = 60,
		) {
			store.write({
				minute: T + at * MINUTE,
				seconds,
				diskBytes: 1000,
				shares,
				users,
			});
		},
		timeline: (from: number, to: number, step: 1 | 2 | 5 | 20 | 30 | 180) =>
			ProcessTimeline.parse(historyTimeline(db, { from, to, step }, NOW)),
		top: (from = T, to = NOW) =>
			ProcessHistoryTop.parse(historyTop(db, { from, to }, NOW)),
	};
}

describe("the timeline", () => {
	const filled = () => {
		const h = history();
		// 0 to 59 recorded with a read that somebody is named for, 60 to 69 not recorded, 70 to 119 idle
		for (let i = 0; i < 60; i += 1)
			h.add(i, [
				share("photos", {
					readBytes: 10,
					writeBytes: 1,
					dataOps: 3,
					checkOps: 2,
					named: i % 2 ? "likely" : "possible",
				}),
				share("media", { readBytes: 5, dataOps: 1 }),
			]);
		for (let i = 70; i < 120; i += 1) h.add(i);
		return h;
	};

	it("has one bar per step, and the sums do not change with the step", () => {
		const h = filled();
		const totals = HISTORY_STEPS.map((step) => {
			const { bars } = h.timeline(T, NOW, step);
			expect(bars).toHaveLength(Math.ceil(120 / step));
			const sum = {
				recorded: 0,
				disk: 0,
				named: 0,
				unnamed: 0,
				namedRequests: 0,
				unnamedRequests: 0,
			};
			for (const bar of bars) {
				sum.recorded += bar.recordedMinutes;
				sum.disk += bar.diskBytes;
				for (const s of bar.shares) {
					sum.named += s.namedBytes;
					sum.unnamed += s.unnamedBytes;
					sum.namedRequests += s.namedRequests;
					sum.unnamedRequests += s.unnamedRequests;
				}
			}
			return sum;
		});
		for (const sum of totals)
			expect(sum).toEqual({
				recorded: 110,
				disk: 110_000,
				named: 660,
				unnamed: 300,
				// photos: all five requests; media: only neod's own check
				namedRequests: 300 + 60,
				unnamedRequests: 60,
			});
	});

	it("cuts the bars at whole minutes from the start of the range, the last one short", () => {
		const { bars } = filled().timeline(T + 1500, T + 7 * MINUTE - 1, 5);
		expect(
			bars.map((b) => [(b.from - T) / MINUTE, (b.to - T) / MINUTE]),
		).toEqual([
			[0, 5],
			[5, 7],
		]);
	});

	it("shows what was not recorded as minutes missing, and says where the history starts", () => {
		const h = filled();
		const { start, bars } = h.timeline(T - 10 * MINUTE, NOW, 5);
		expect(start).toBe(T);
		expect(bars[0]).toMatchObject({ recordedMinutes: 0, shares: [] });
		expect(bars.find((b) => b.from === T + 60 * MINUTE)).toMatchObject({
			recordedMinutes: 0,
			recordedSeconds: 0,
			diskBytes: 0,
			shares: [],
		});
		// recorded and nothing on any share: not a gap
		expect(bars.find((b) => b.from === T + 70 * MINUTE)).toMatchObject({
			recordedMinutes: 5,
			shares: [],
		});
	});

	it("has no start before anything was recorded", () => {
		expect(history().timeline(T, NOW, 20).start).toBeNull();
	});

	it("says how many seconds were really seen, for rates that are not over whole minutes", () => {
		const h = history();
		h.add(0, [], [], 10);
		h.add(1, [], [], 45);
		h.add(6);
		const { bars } = h.timeline(T, T + 10 * MINUTE, 5);
		expect(bars.map((b) => [b.recordedMinutes, b.recordedSeconds])).toEqual([
			[2, 55],
			[1, 60],
		]);
		expect(h.top()).toMatchObject({
			recordedMinutes: 3,
			recordedSeconds: 115,
		});
	});

	it("shows nothing older than 7 days, pruned or not", () => {
		const h = history();
		const old = -(PROCESS_HISTORY_KEEP_MS / MINUTE);
		h.add(old, [share("photos", { readBytes: 9 })], [user("old")]);
		const from = T + old * MINUTE;
		const { start, bars } = h.timeline(from, from + 60 * MINUTE, 20);
		expect(start).toBeNull();
		expect(bars.every((b) => b.recordedMinutes === 0)).toBe(true);
		expect(h.top(from, from + 60 * MINUTE)).toEqual({
			recordedMinutes: 0,
			recordedSeconds: 0,
			shares: [],
			users: [],
		});
	});
});

describe("the biggest users of a span", () => {
	it("adds a program up over its minutes", () => {
		const h = history();
		h.add(
			0,
			[],
			[
				user("immich-server", {
					appKind: "stack",
					app: "immich",
					service: "immich-server",
					processes: 2,
					command: "quiet",
					readBytes: 10,
					writeBytes: 1,
					netRxBytes: 2,
					netTxBytes: 3,
				}),
			],
		);
		h.add(
			5,
			[],
			[
				user("immich-server", {
					appKind: "stack",
					app: "immich",
					service: "immich-server",
					processes: 1,
					command: "busy",
					readBytes: 1000,
				}),
			],
		);
		// the same program name in another app is another program
		h.add(6, [], [user("immich-server", { app: "other" })]);
		const { recordedMinutes, users } = h.top();
		expect(recordedMinutes).toBe(3);
		expect(users).toHaveLength(2);
		expect(users[0]).toEqual({
			app: { kind: "stack", name: "immich", service: "immich-server" },
			program: "immich-server",
			processes: 2,
			command: "busy",
			readBytes: 1010,
			writeBytes: 1,
			netBytes: 5,
			minutes: 2,
			nas: [],
		});
		// only the span asked for
		expect(h.top(T, T + 5 * MINUTE).users[0]?.readBytes).toBe(10);
	});

	it("keeps the strongest certainty of a share and merges its files without doubles", () => {
		const h = history();
		const nas = (n: HistoryNas[]) => [user("rsync", { nas: n })];
		h.add(0, [], nas(holding("photos", "open", ["/a", "/b"])));
		h.add(1, [], nas(holding("photos", "likely", ["/c", "/a", "/d"])));
		h.add(2, [], nas(holding("photos", "possible", ["/e", "/f", "/a"], 7)));
		h.add(3, [], nas(holding("media", "possible", ["/film"])));
		expect(h.top().users[0]?.nas).toEqual([
			{
				share: "photos",
				certainty: "likely",
				files: ["/a", "/c", "/e", "/b", "/f"].map((path) => ({
					path,
					place: "share",
				})),
				// one minute saw 10: 3 listed and 7 more
				more: 5,
			},
			{
				share: "media",
				certainty: "possible",
				files: [{ path: "/film", place: "share" }],
				more: 0,
			},
		]);
	});

	it("lists programs with files on a share first, and the cut at 50 keeps them", () => {
		const h = history();
		for (let i = 0; i < 6; i += 1)
			h.add(
				i,
				[],
				Array.from({ length: 10 }, (_, j) =>
					user(`local${i * 10 + j}`, { readBytes: 1_000_000 + i * 10 + j }),
				),
			);
		h.add(
			7,
			[],
			[
				user("jellyfin", {
					readBytes: 0,
					nas: holding("media", "open", ["/Movies"]),
				}),
			],
		);
		const { users } = h.top();
		expect(users).toHaveLength(50);
		expect(users[0]?.program).toBe("jellyfin");
		expect(users[1]?.program).toBe("local59");
		expect(users.at(-1)?.program).toBe("local11");
	});

	it("says for each share what moved, how much of it nobody was named for, and who had files open", () => {
		const h = history();
		const restic = (certainty: HistoryNas["certainty"]) =>
			user("restic", {
				appKind: "host",
				app: "Host",
				writeBytes: 900,
				nas: holding("backups", certainty, ["/data/3f"]),
			});
		h.add(
			0,
			[share("backups", { writeBytes: 900, dataOps: 9, named: "likely" })],
			[restic("likely")],
		);
		h.add(
			1,
			[share("backups", { writeBytes: 100, listOps: 2 })],
			[restic("open")],
		);
		h.add(2, [share("backups")]);
		expect(h.top().shares).toEqual([
			{
				share: "backups",
				readBytes: 0,
				writeBytes: 1000,
				requests: 9 + 2 + 3,
				neodChecks: 3,
				unnamedBytes: 100,
				likely: {
					program: "restic",
					app: { kind: "host", name: "Host", service: null },
					minutesOpen: 2,
				},
				openPrograms: ["restic"],
			},
		]);
	});

	it("names nobody for a span by a few likely minutes: they must hold a quarter of the share's bytes", () => {
		const h = history();
		const minute = (at: number, bytes: number, named: boolean) =>
			h.add(
				at,
				[
					share("photos", {
						readBytes: bytes,
						named: named ? "likely" : "nobody",
					}),
				],
				named
					? [user("rsync", { nas: holding("photos", "likely", ["/x"]) })]
					: [],
			);
		minute(0, 249, true);
		minute(1, 751, false);
		expect(h.top().shares[0]?.likely).toBeNull();
		minute(2, 1, true);
		// 250 of 1001: still under a quarter
		expect(h.top().shares[0]?.likely).toBeNull();
		minute(3, 1, true);
		// 251 of 1002
		expect(h.top().shares[0]?.likely?.program).toBe("rsync");
	});

	it("takes the program whose likely minutes moved the most, and names at most three that had files open", () => {
		const h = history();
		const one = (at: number, program: string, bytes: number, open: string[]) =>
			h.add(
				at,
				[share("photos", { readBytes: bytes, named: "likely" })],
				[
					user(program, { nas: holding("photos", "likely", ["/x"]) }),
					...open.map((p) =>
						user(p, { nas: holding("photos", "open", ["/y"]) }),
					),
				],
			);
		one(0, "small", 100, ["d", "c"]);
		one(1, "big", 500, ["c", "b"]);
		const [photos] = h.top().shares;
		expect(photos?.likely?.program).toBe("big");
		// by the minutes they had files open, then by name
		expect(photos?.openPrograms).toEqual(["c", "b", "big"]);
	});
});
