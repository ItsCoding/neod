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
import { historyTimeline, historyTop, LatestOnly } from "./history-query.js";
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
	partial: false,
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
			seen: { shares?: number; processes?: number; partial?: boolean } = {},
		) {
			store.write({
				minute: T + at * MINUTE,
				seconds,
				shareSeconds: seen.shares ?? seconds,
				processSeconds: seen.processes ?? seconds,
				processesPartial: seen.partial ?? false,
				diskBytes: 1000,
				shares,
				users,
			});
		},
		timeline: async (
			from: number,
			to: number,
			step: 1 | 2 | 5 | 20 | 30 | 180,
		) =>
			ProcessTimeline.parse(await historyTimeline(db, { from, to, step }, NOW)),
		top: async (from = T, to = NOW) =>
			ProcessHistoryTop.parse(await historyTop(db, { from, to }, NOW)),
	};
}

// What a second box writes of itself may be any number its wire takes, and many of them make a sum no 64 bits hold.
describe("a box whose numbers are too large to add up", () => {
	const BOX = "box-0000000a";
	const huge = 5_000_000_000_000_000_000n;
	const lying = () => {
		const h = history();
		for (const minute of [T, T + MINUTE]) {
			h.db.$client
				.prepare(
					"insert into process_box_recorded (box, minute, seconds, disk_bytes) values (?, ?, 60, ?)",
				)
				.run(BOX, minute, huge);
			h.db.$client
				.prepare(
					"insert into process_box_minute (box, minute, app_kind, app, program, read_bytes, write_bytes, net_rx_bytes, net_tx_bytes) values (?, ?, 'host', 'host', 'liar', ?, ?, ?, 0)",
				)
				.run(BOX, minute, huge, huge, huge);
		}
		return h;
	};

	it("still says who used the most, with the largest number it can say", async () => {
		const top = ProcessHistoryTop.parse(
			await historyTop(lying().db, { from: T, to: NOW }, NOW, { box: BOX }),
		);
		expect(top.users).toMatchObject([
			{
				program: "liar",
				readBytes: Number.MAX_SAFE_INTEGER,
				writeBytes: Number.MAX_SAFE_INTEGER,
				netBytes: Number.MAX_SAFE_INTEGER,
			},
		]);
	});

	it("still draws its bars", async () => {
		const timeline = ProcessTimeline.parse(
			await historyTimeline(
				lying().db,
				{ from: T, to: T + 5 * MINUTE, step: 5 },
				NOW,
				{ box: BOX },
			),
		);
		expect(timeline.bars[0]?.diskBytes).toBe(Number.MAX_SAFE_INTEGER);
	});
});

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

	it("has one bar per step, and the sums do not change with the step", async () => {
		const h = filled();
		const totals = await Promise.all(
			HISTORY_STEPS.map(async (step) => {
				const { bars } = await h.timeline(T, NOW, step);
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
			}),
		);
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

	it("cuts the bars at whole minutes from the start of the range, the last one short", async () => {
		const { bars } = await filled().timeline(T + 1500, T + 7 * MINUTE - 1, 5);
		expect(
			bars.map((b) => [(b.from - T) / MINUTE, (b.to - T) / MINUTE]),
		).toEqual([
			[0, 5],
			[5, 7],
		]);
	});

	it("shows what was not recorded as minutes missing, and says where the history starts", async () => {
		const h = filled();
		const { start, bars } = await h.timeline(T - 10 * MINUTE, NOW, 5);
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

	it("keeps apart what nobody fits from what could not be looked at", async () => {
		const h = history();
		h.add(0, [share("photos", { readBytes: 100, dataOps: 1 })]);
		// the processes could not be read at all
		h.add(1, [share("photos", { readBytes: 200, partial: true })], [], 60, {
			processes: 0,
			partial: true,
		});
		// only some of them, and listings alone
		h.add(2, [share("media", { listOps: 50, partial: true })], [], 60, {
			shares: 30,
			processes: 40,
			partial: true,
		});
		// named is named, however much was seen
		h.add(3, [
			share("photos", { readBytes: 30, partial: true, named: "likely" }),
		]);
		const [bar] = (await h.timeline(T, T + 5 * MINUTE, 5)).bars;
		expect(bar).toMatchObject({
			recordedSeconds: 240,
			shareSeconds: 210,
			processSeconds: 160,
			partialMinutes: 2,
		});
		expect(bar?.shares).toMatchObject([
			{
				share: "photos",
				namedBytes: 30,
				unnamedBytes: 100,
				unknownBytes: 200,
				unnamedRequests: 1,
				unknownRequests: 0,
			},
			{
				share: "media",
				unnamedBytes: 0,
				unnamedRequests: 0,
				unknownRequests: 50,
			},
		]);
		const top = await h.top();
		expect(top).toMatchObject({
			recordedSeconds: 240,
			shareSeconds: 210,
			processSeconds: 160,
			partialMinutes: 2,
		});
		expect(top.shares).toMatchObject([
			{
				share: "photos",
				unnamedBytes: 100,
				unknownBytes: 200,
				unknownRequests: 0,
			},
			{ share: "media", unnamedBytes: 0, unknownRequests: 50 },
		]);
	});

	it("has no start before anything was recorded", async () => {
		expect((await history().timeline(T, NOW, 20)).start).toBeNull();
	});

	it("says how many seconds were really seen, for rates that are not over whole minutes", async () => {
		const h = history();
		h.add(0, [], [], 10);
		h.add(1, [], [], 45);
		h.add(6);
		const { bars } = await h.timeline(T, T + 10 * MINUTE, 5);
		expect(bars.map((b) => [b.recordedMinutes, b.recordedSeconds])).toEqual([
			[2, 55],
			[1, 60],
		]);
		expect(await h.top()).toMatchObject({
			recordedMinutes: 3,
			recordedSeconds: 115,
		});
	});

	it("shows nothing older than 7 days, pruned or not", async () => {
		const h = history();
		const old = -(PROCESS_HISTORY_KEEP_MS / MINUTE);
		h.add(old, [share("photos", { readBytes: 9 })], [user("old")]);
		const from = T + old * MINUTE;
		const { start, bars } = await h.timeline(from, from + 60 * MINUTE, 20);
		expect(start).toBeNull();
		expect(bars.every((b) => b.recordedMinutes === 0)).toBe(true);
		expect(await h.top(from, from + 60 * MINUTE)).toEqual({
			recordedMinutes: 0,
			recordedSeconds: 0,
			shareSeconds: 0,
			processSeconds: 0,
			partialMinutes: 0,
			shares: [],
			users: [],
		});
	});
});

describe("the biggest users of a span", () => {
	it("adds a program up over its minutes", async () => {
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
		const { recordedMinutes, users } = await h.top();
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
		expect((await h.top(T, T + 5 * MINUTE)).users[0]?.readBytes).toBe(10);
	});

	it("names a file seen often before one seen once, when both stood first in a minute", async () => {
		const h = history();
		["a", "b", "c", "d", "e", "f", "f"].forEach((name, at) => {
			h.add(
				at,
				[],
				[user("rsync", { nas: holding("photos", "likely", [`/${name}`]) })],
			);
		});
		const [nas] = (await h.top()).users[0]?.nas ?? [];
		expect(nas?.files.map((f) => f.path)).toEqual([
			"/f",
			"/a",
			"/b",
			"/c",
			"/d",
		]);
		expect(nas?.more).toBe(1);
	});

	/** `minutes` of a program that lists five new files each, then `held` minutes in one and the same file. */
	const scanThenHold = (minutes: number, held: number) => {
		const h = history();
		for (let i = 0; i < minutes + held; i += 1)
			h.add(
				i,
				[],
				[
					user("rsync", {
						nas: holding(
							"photos",
							"likely",
							i < minutes
								? [0, 1, 2, 3, 4].map((f) => `/${i}-${f}`)
								: ["/big.img"],
						),
					}),
				],
			);
		return h;
	};
	const seenBy = async (h: ReturnType<typeof history>) =>
		(await h.top(T, T + 600 * MINUTE)).users[0]?.nas[0];

	it("drops the weakest names past 1,000 files of a program on a share; more is then at least what was held", async () => {
		const nas = await seenBy(scanThenHold(250, 0));
		// the same five as with every name kept
		expect(nas?.files.map((f) => f.path)).toEqual([
			"/0-0",
			"/1-0",
			"/2-0",
			"/3-0",
			"/4-0",
		]);
		// 1,250 files were seen; 1,000 were held at once before the first were dropped
		expect(nas?.more).toBe(995);
	});

	it.each([
		["after 500 other names", 100],
		["after the first names were dropped", 250],
	])("names a file that shows up %s and then stays", async (_, minutes) => {
		const nas = await seenBy(scanThenHold(minutes, 60));
		expect(nas?.files.map((f) => f.path)).toEqual([
			"/big.img",
			"/0-0",
			"/1-0",
			"/2-0",
			"/3-0",
		]);
	});

	it("keeps the strongest certainty of a share and merges its files without doubles", async () => {
		const h = history();
		const nas = (n: HistoryNas[]) => [user("rsync", { nas: n })];
		h.add(0, [], nas(holding("photos", "open", ["/a", "/b"])));
		h.add(1, [], nas(holding("photos", "likely", ["/c", "/a", "/d"])));
		h.add(2, [], nas(holding("photos", "possible", ["/e", "/f", "/a"], 7)));
		h.add(3, [], nas(holding("media", "possible", ["/film"])));
		expect((await h.top()).users[0]?.nas).toEqual([
			{
				share: "photos",
				certainty: "likely",
				minutes: 1,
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
				minutes: 1,
				files: [{ path: "/film", place: "share" }],
				more: 0,
			},
		]);
	});

	it("counts the minutes in which it had the strongest certainty, not those it only had files open", async () => {
		const h = history();
		const minute = (at: number, photos: HistoryNas["certainty"]) =>
			h.add(
				at,
				[],
				[
					user("rsync", {
						nas: [
							...holding("photos", photos),
							...holding("media", at === 1 ? "open" : "possible"),
						],
					}),
				],
			);
		minute(0, "possible");
		minute(1, "likely");
		minute(2, "open");
		minute(3, "likely");
		// past the first slice of the span, so that the count is carried over
		minute(45, "likely");
		expect(
			(await h.top()).users[0]?.nas.map((n) => [n.certainty, n.minutes]),
		).toEqual([
			["likely", 3],
			["possible", 4],
		]);
	});

	it("lists programs with files on a share first, and the cut at 50 keeps them", async () => {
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
		const { users } = await h.top();
		expect(users).toHaveLength(50);
		expect(users[0]?.program).toBe("jellyfin");
		expect(users[1]?.program).toBe("local59");
		expect(users.at(-1)?.program).toBe("local11");
	});

	it("says for each share what moved, how much of it nobody was named for, and who had files open", async () => {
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
		expect((await h.top()).shares).toEqual([
			{
				share: "backups",
				readBytes: 0,
				writeBytes: 1000,
				requests: 9 + 2 + 3,
				neodChecks: 3,
				unnamedBytes: 100,
				unknownBytes: 0,
				unknownRequests: 0,
				likely: {
					program: "restic",
					app: { kind: "host", name: "Host", service: null },
					minutesOpen: 2,
				},
				openPrograms: ["restic"],
			},
		]);
	});

	it("names nobody for a span by a few likely minutes: they must hold a quarter of the share's bytes", async () => {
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
		expect((await h.top()).shares[0]?.likely).toBeNull();
		minute(2, 1, true);
		// 250 of 1001: still under a quarter
		expect((await h.top()).shares[0]?.likely).toBeNull();
		minute(3, 1, true);
		// 251 of 1002
		expect((await h.top()).shares[0]?.likely?.program).toBe("rsync");
	});

	it("takes the program whose likely minutes moved the most, and names at most three that had files open", async () => {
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
		const [photos] = (await h.top()).shares;
		expect(photos?.likely?.program).toBe("big");
		// by the minutes they had files open, then by name
		expect(photos?.openPrograms).toEqual(["c", "b", "big"]);
	});
});

describe("a span of days, read a day at a time", () => {
	const DAY = 1440;
	/** The same program on three days, with the numbers that are put together over them. */
	const threeDays = () => {
		const h = history();
		const day = (
			at: number,
			o: Partial<UserRow>,
			bytes: number,
			named: ShareRow["named"] = "likely",
		) =>
			h.add(
				at,
				[share("photos", { readBytes: bytes, dataOps: 1, named })],
				[user("rsync", o)],
				30,
			);
		day(
			-2 * DAY,
			{
				processes: 1,
				command: "rsync --busy",
				readBytes: 900,
				netRxBytes: 1,
				nas: holding("photos", "likely", ["/a", "/b"]),
			},
			900,
		);
		day(
			-DAY,
			{
				processes: 4,
				command: "rsync --quiet",
				readBytes: 10,
				nas: holding("photos", "open", ["/c", "/a"], 7),
			},
			60,
			"nobody",
		);
		day(
			0,
			{
				processes: 2,
				command: "rsync --last",
				readBytes: 40,
				writeBytes: 5,
				netTxBytes: 2,
				nas: holding("photos", "possible", ["/a"]),
			},
			40,
			"possible",
		);
		return h;
	};
	const from = T - 3 * DAY * MINUTE;

	it("puts the days together as one span", async () => {
		const top = await threeDays().top(from, NOW);
		expect(top).toMatchObject({ recordedMinutes: 3, recordedSeconds: 90 });
		expect(top.users).toEqual([
			{
				app: { kind: "service", name: "rsync", service: null },
				program: "rsync",
				processes: 4,
				// of the minute with the most bytes, whichever day that was
				command: "rsync --busy",
				readBytes: 950,
				writeBytes: 5,
				netBytes: 3,
				minutes: 3,
				nas: [
					{
						share: "photos",
						certainty: "likely",
						minutes: 1,
						files: ["/a", "/c", "/b"].map((path) => ({
							path,
							place: "share",
						})),
						// one day saw 9: 2 listed and 7 more
						more: 6,
					},
				],
			},
		]);
		expect(top.shares).toEqual([
			{
				share: "photos",
				readBytes: 1000,
				writeBytes: 0,
				requests: 6,
				neodChecks: 3,
				unnamedBytes: 60,
				unknownBytes: 0,
				unknownRequests: 0,
				likely: {
					program: "rsync",
					app: { kind: "service", name: "rsync", service: null },
					minutesOpen: 3,
				},
				openPrograms: ["rsync"],
			},
		]);
	});

	it("lets others have the server between two statements, and ends when told to", async () => {
		const h = threeDays();
		let others = false;
		const running = historyTop(h.db, { from, to: NOW }, NOW);
		setImmediate(() => {
			others = true;
		});
		await running;
		expect(others).toBe(true);

		let pauses = 0;
		await historyTop(h.db, { from, to: NOW }, NOW, {
			pause: async () => void pauses++,
		});
		// four days of slices, more than one statement each
		expect(pauses).toBeGreaterThanOrEqual(12);

		const stop = new AbortController();
		let left = 0;
		await expect(
			historyTop(h.db, { from, to: NOW }, NOW, {
				signal: stop.signal,
				pause: async () => {
					left += 1;
					if (left === 3) stop.abort();
				},
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(left).toBe(3);
	});

	it("reads the timeline piece by piece too, and never cuts a bar in two", async () => {
		const h = threeDays();
		// an hour apart, in one bar of three hours
		h.add(60, [share("photos", { readBytes: 7 })]);
		let others = false;
		const running = historyTimeline(h.db, { from, to: NOW, step: 180 }, NOW);
		setImmediate(() => {
			others = true;
		});
		const { bars } = await running;
		expect(others).toBe(true);
		const busy = bars.filter((bar) => bar.shares.length > 0);
		for (const bar of busy) expect(bar.shares).toHaveLength(1);
		expect(
			busy.reduce((n, bar) => n + (bar.shares[0]?.unnamedBytes ?? 0), 0),
		).toBe(67);
		expect(bars.reduce((n, bar) => n + bar.recordedMinutes, 0)).toBe(4);

		const stop = new AbortController();
		stop.abort();
		await expect(
			historyTimeline(h.db, { from, to: NOW, step: 180 }, NOW, {
				signal: stop.signal,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("leaves out what is written while it reads, so no part of the answer is ahead of another", async () => {
		const h = threeDays();
		let written = false;
		const top = await historyTop(h.db, { from, to: NOW }, NOW, {
			pause: async () => {
				if (written) return;
				written = true;
				h.add(1, [share("photos", { readBytes: 5 })], [user("late")], 60);
			},
		});
		expect(top).toMatchObject({ recordedMinutes: 3, recordedSeconds: 90 });
		expect(top.users.map((u) => u.program)).toEqual(["rsync"]);
		expect(top.shares[0]?.readBytes).toBe(1000);
	});
});

describe("one request of a session at a time", () => {
	const later = () => new Promise((resolve) => setImmediate(resolve));
	/** Work that ends when told, or when its signal says so. */
	const work = () => {
		let finish = () => {};
		const run = (signal: AbortSignal) =>
			new Promise<string>((resolve, reject) => {
				finish = () => resolve("done");
				signal.addEventListener("abort", () => reject(new Error("ended")));
			});
		return { run, finish: () => finish() };
	};

	it("a newer one ends the older one; another session is left alone", async () => {
		const runs = new LatestOnly();
		const [first, other, second] = [work(), work(), work()];
		const a = runs.run("s1", undefined, first.run);
		const b = runs.run("s2", undefined, other.run);
		await later();
		const c = runs.run("s1", undefined, second.run);
		await expect(a).rejects.toThrow("ended");
		// the one that ended took nothing of the newer one with it: a third one ends that too
		const third = work();
		const d = runs.run("s1", undefined, third.run);
		await expect(c).rejects.toThrow("ended");
		other.finish();
		third.finish();
		await expect(Promise.all([b, d])).resolves.toEqual(["done", "done"]);
	});

	it("ends when the caller goes away, and keeps nothing of what has ended", async () => {
		const runs = new LatestOnly();
		const caller = new AbortController();
		const one = runs.run("s1", caller.signal, work().run);
		await later();
		caller.abort();
		await expect(one).rejects.toThrow("ended");
		expect(runs.size).toBe(0);
	});
});
