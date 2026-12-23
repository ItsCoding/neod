import "@/test/locale-en-gb";
import {
	type HistoryShare,
	type HistoryUserNas,
	PROCESS_HISTORY_KEEP_MS,
	type ProcessHistoryTop,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import { historyShare, historyTop, historyUser } from "./history-fixtures";
import {
	badgeMinutes,
	coverageNotes,
	filesSeen,
	headline,
	historyWindow,
	noUsers,
	reasons,
	shareRow,
	spanText,
} from "./history-texts";

const MB = 1_000_000;
/** An instant given as UTC. */
const utc = (day: number, hour: number, minute = 0) =>
	Date.UTC(2026, 11, day, hour, minute);
const NIGHT = { from: utc(23, 3), to: utc(23, 3, 30) };

describe("the window of a range", () => {
	const now = utc(23, 14, 33) + 40_000;

	it("ends with the last whole minute neod has written", () => {
		expect(historyWindow("1h", false, now, "UTC")).toEqual({
			from: utc(23, 13, 33),
			to: utc(23, 14, 33),
			step: 1,
		});
		// the running minute, and the one just ended whose rows are not written yet, are not a gap
		expect(historyWindow("1h", false, utc(23, 14, 33) + 4_000, "UTC").to).toBe(
			utc(23, 14, 32),
		);
	});

	it.each([
		["1h", false, 1],
		["24h", false, 5],
		["7d", false, 20],
		["1h", true, 2],
		["24h", true, 30],
		["7d", true, 180],
	] as const)("%s, narrow %s: bars of %s min", (range, narrow, step) => {
		expect(historyWindow(range, narrow, now, "UTC").step).toBe(step);
	});

	it("starts its bars at round times, and never spans more than the range", () => {
		const day = historyWindow("24h", true, now, "UTC");
		expect(day.from).toBe(utc(22, 15));
		expect(day.to - day.from).toBeLessThanOrEqual(24 * 3_600_000);
		const week = historyWindow("7d", true, now, "UTC");
		expect(week.from).toBe(utc(16, 15));
		expect(week.to - week.from).toBeLessThanOrEqual(7 * 24 * 3_600_000);
	});

	it.each([false, true])(
		"never starts before what the server still keeps, narrow %s",
		(narrow) => {
			const cut: number[] = [];
			// every minute of three hours, so that every bar boundary is met; the latest moment of each
			for (let minute = 0; minute < 180; minute++) {
				const at = utc(23, 14, minute) + 74_999;
				if (
					historyWindow("7d", narrow, at, "UTC").from <
					at - PROCESS_HISTORY_KEEP_MS
				)
					cut.push(minute);
			}
			expect(cut).toEqual([]);
		},
	);

	it("is round in the host's time zone, not in UTC", () => {
		// +05:45: a round half hour there is a quarter past in UTC
		const day = historyWindow("24h", true, now, "Asia/Kathmandu");
		expect(new Date(day.from).getUTCMinutes()).toBe(45);
	});
});

describe("the words for a span", () => {
	it("says the times in the host's zone, with the day when they are not on one", () => {
		expect(spanText(NIGHT, "UTC")).toEqual(["03:00", "03:30"]);
		expect(spanText(NIGHT, "Europe/Berlin")).toEqual(["04:00", "04:30"]);
		expect(
			spanText({ from: utc(22, 14, 30), to: utc(23, 14, 30) }, "UTC"),
		).toEqual(["Tue 22 Dec 14:30", "Wed 23 Dec 14:30"]);
		// one day in UTC, two on the host
		expect(
			spanText({ from: utc(23, 22), to: utc(23, 23, 30) }, "Europe/Berlin"),
		).toEqual(["Wed 23 Dec 23:00", "Thu 24 Dec 00:30"]);
	});
});

const said = (top: ProcessHistoryTop) => headline(top, NIGHT, "UTC");

describe("the sentence for the span: the first that fits", () => {
	it.each([
		[
			"nothing recorded",
			historyTop({
				recordedMinutes: 0,
				recordedSeconds: 0,
				shareSeconds: 0,
				processSeconds: 0,
			}),
			"Nothing was recorded in this time.",
		],
		[
			"no request",
			historyTop({ shares: [] }),
			"From 03:00 to 03:30 this server did not use the NAS.",
		],
		[
			"only neod's checks",
			historyTop({
				shares: [historyShare("photos", { requests: 30, neodChecks: 30 })],
			}),
			"From 03:00 to 03:30 only neod's own share check touched the NAS.",
		],
		[
			"requests and no data",
			historyTop({
				shares: [historyShare("media", { requests: 40, neodChecks: 30 })],
			}),
			"From 03:00 to 03:30 this server moved no data on the NAS, but listed folders or checked files there.",
		],
		[
			"data, over all shares",
			historyTop({
				shares: [
					historyShare("backups", {
						readBytes: 200 * MB,
						writeBytes: 9 * MB,
						requests: 4000,
					}),
					historyShare("photos", { readBytes: 49 * MB, requests: 400 }),
				],
			}),
			"From 03:00 to 03:30 this server read 249 MB from and wrote 9.0 MB to the NAS.",
		],
		[
			"the share counters could not be read: not 'did not use'",
			historyTop({ shareSeconds: 0, shares: [] }),
			"From 03:00 to 03:30 neod could not read the share counters, so it is not known whether this server used the NAS.",
		],
	])("%s", (_name, top, line) => {
		expect(said(top).line).toBe(line);
	});

	it("says when it was, under 'Nothing was recorded'", () => {
		expect(
			said(historyTop({ recordedMinutes: 0, recordedSeconds: 0 })).when,
		).toBe("03:00 to 03:30");
		expect(said(historyTop({ shares: [] })).when).toBeNull();
	});
});

/** Seen whole, apart from what `over` says. */
const seen = (seconds: number, over: Partial<ProcessHistoryTop> = {}) =>
	historyTop({
		recordedMinutes: seconds / 60,
		recordedSeconds: seconds,
		shareSeconds: seconds,
		processSeconds: seconds,
		...over,
	});

describe("a time older than what is kept is not called unrecorded", () => {
	const nothing = historyTop({
		recordedMinutes: 0,
		recordedSeconds: 0,
		shareSeconds: 0,
		processSeconds: 0,
	});

	it("says so where nothing is left of the span", () => {
		expect(headline(nothing, NIGHT, "UTC", utc(23, 4))).toEqual({
			line: "This time is older than the 7 days neod keeps.",
			when: "03:00 to 03:30",
		});
		expect(headline(nothing, NIGHT, "UTC", NIGHT.from).line).toBe(
			"Nothing was recorded in this time.",
		);
	});

	it("says that of the whole span only when its end is older too", () => {
		expect(headline(nothing, NIGHT, "UTC", NIGHT.to).line).toBe(
			"This time is older than the 7 days neod keeps.",
		);
		expect(headline(nothing, NIGHT, "UTC", utc(23, 3, 15)).line).toBe(
			"Nothing was recorded in this time.",
		);
	});

	it("says so instead of counting the minutes, where part of the span is left", () => {
		const half = seen(900);
		expect(headline(half, NIGHT, "UTC", utc(23, 3, 15)).line).toBe(
			"In what was recorded from 03:00 to 03:30, this server did not use the NAS.",
		);
		expect(coverageNotes(half, NIGHT, utc(23, 3, 15))).toEqual([
			"The start of this time is older than the 7 days neod keeps; what is said here is about the rest.",
		]);
	});

	it("still counts the minutes that were not recorded in the time that is kept", () => {
		expect(coverageNotes(seen(600), NIGHT, utc(23, 3, 5))).toEqual([
			"The start of this time is older than the 7 days neod keeps; what is said here is about the rest.",
			"15 of these 30 minutes were not recorded; what is said here is about the rest.",
		]);
	});
});

describe("a span seen only in part: no sentence sounds as if all of it was seen", () => {
	const start = "In what was recorded from 03:00 to 03:30,";

	it.each([
		[
			"minutes are missing: quiet",
			seen(60),
			`${start} this server did not use the NAS.`,
		],
		[
			"minutes are missing: only neod's checks",
			seen(1200, {
				shares: [historyShare("photos", { requests: 20, neodChecks: 20 })],
			}),
			`${start} only neod's own share check touched the NAS.`,
		],
		[
			"minutes are missing: requests and no data",
			seen(1200, {
				shares: [historyShare("media", { requests: 40, neodChecks: 20 })],
			}),
			`${start} this server moved no data on the NAS, but listed folders or checked files there.`,
		],
		[
			"minutes are missing: data",
			seen(1200, {
				shares: [historyShare("photos", { readBytes: 49 * MB })],
			}),
			`${start} this server read 49 MB from and wrote 0 B to the NAS.`,
		],
		[
			"minutes are missing: counters never read",
			seen(1200, { shareSeconds: 0 }),
			`${start} neod could not read the share counters, so it is not known whether this server used the NAS.`,
		],
		[
			"share counters read in part of the time",
			historyTop({ shareSeconds: 600 }),
			`${start} this server did not use the NAS.`,
		],
		[
			"a minute of the share counters missing",
			historyTop({ shareSeconds: 1740 }),
			`${start} this server did not use the NAS.`,
		],
		// the sentence is made of the share counters: what was not seen of the programs is said in the notes below
		[
			"programs seen in part of the time",
			historyTop({ processSeconds: 600 }),
			"From 03:00 to 03:30 this server did not use the NAS.",
		],
		[
			"not every process could be looked at",
			historyTop({ partialMinutes: 1 }),
			"From 03:00 to 03:30 this server did not use the NAS.",
		],
		[
			"under a minute of slack in the looks is not said",
			historyTop({ shareSeconds: 1750, processSeconds: 1750 }),
			"From 03:00 to 03:30 this server did not use the NAS.",
		],
	])("%s", (_name, top, line) => {
		expect(said(top).line).toBe(line);
	});

	const scanned = historyShare("media", {
		requests: 30_430,
		neodChecks: 30,
		openPrograms: ["jellyfin"],
	});
	const about = "requests for folder lists and file details.";

	it.each([
		[
			"minutes are missing",
			seen(1200, { shares: [scanned] }),
			`In what was recorded, no data on media, but 30,400 ${about}`,
		],
		[
			"share counters read in part of the time",
			historyTop({ shareSeconds: 600, shares: [scanned] }),
			`In what was recorded, no data on media, but 30,400 ${about}`,
		],
		[
			"programs seen in part of the time",
			historyTop({
				processSeconds: 600,
				partialMinutes: 1,
				shares: [scanned],
			}),
			`No data on media, but 30,400 ${about}`,
		],
	])("the line of a share without data: %s", (_name, top, text) => {
		expect(reasons(top, NIGHT).map((r) => r.text)).toEqual([text]);
	});
});

describe("what was not seen of a span is said, so that it does not read as quiet", () => {
	it("says nothing of a span that was seen whole", () => {
		expect(coverageNotes(historyTop(), NIGHT)).toEqual([]);
	});

	it("counts the minutes that were not recorded", () => {
		expect(
			coverageNotes(
				historyTop({
					recordedMinutes: 19,
					recordedSeconds: 1140,
					shareSeconds: 1140,
					processSeconds: 1140,
				}),
				NIGHT,
			),
		).toEqual([
			"11 of these 30 minutes were not recorded; what is said here is about the rest.",
		]);
		expect(
			coverageNotes(
				historyTop({
					recordedMinutes: 29,
					recordedSeconds: 1740,
					shareSeconds: 1740,
					processSeconds: 1740,
				}),
				NIGHT,
			),
		).toEqual([
			"1 of these 30 minutes was not recorded; what is said here is about the rest.",
		]);
	});

	it("names what could not be read in the recorded time", () => {
		expect(
			coverageNotes(
				historyTop({
					shareSeconds: 600,
					processSeconds: 600,
					partialMinutes: 3,
				}),
				NIGHT,
			),
		).toEqual([
			"The share counters could be read in only part of the recorded time.",
			"neod could see the programs in only part of the recorded time.",
			"In 3 minutes neod could not look at every process, so names and files can be missing.",
		]);
	});

	it("says nothing more under 'Nothing was recorded'", () => {
		expect(
			coverageNotes(
				historyTop({
					recordedMinutes: 0,
					recordedSeconds: 0,
					shareSeconds: 0,
					processSeconds: 0,
				}),
				NIGHT,
			),
		).toEqual([]);
	});

	it("tells an empty list of users from one neod could not see", () => {
		expect(noUsers(historyTop({ processSeconds: 0 }))).toBe(
			"neod could not see the programs in this time.",
		);
		expect(noUsers(historyTop())).toBeNull();
		expect(
			noUsers(historyTop({ recordedSeconds: 0, processSeconds: 0 })),
		).toBeNull();
	});
});

const lines = (share: HistoryShare) =>
	reasons(historyTop({ shares: [share] }), NIGHT).map((r) => ({
		kind: r.kind,
		text: `${r.program}${r.text}${r.programs.length > 0 ? ` | ${r.programs.join(", ")}${r.after}` : ""}`,
	}));
const restic = {
	program: "restic",
	app: { kind: "host" as const, name: "Host", service: null },
	minutesOpen: 24,
};
const data = (over: Partial<HistoryShare>) =>
	historyShare("backups", {
		readBytes: 100 * MB,
		requests: 900,
		...over,
	});
const scan = (over: Partial<HistoryShare>) =>
	historyShare("media", { requests: 30_430, neodChecks: 30, ...over });

describe("the lines under the sentence", () => {
	it.each([
		[
			"likely",
			data({ likely: restic }),
			[
				{
					kind: "likely",
					text: "restic (Host) on backups, with its files open in 24 minutes.",
				},
			],
		],
		[
			"likely, one minute, a program that was never described",
			data({
				likely: {
					program: "cp",
					app: { kind: "unknown", name: "", service: null },
					minutesOpen: 1,
				},
			}),
			[
				{
					kind: "likely",
					text: "cp on backups, with its files open in 1 minute.",
				},
			],
		],
		[
			"not named",
			data({ unnamedBytes: 33 * MB }),
			[
				{
					kind: "unnamed",
					text: "33 MB on backups: no program had a file open there that fits.",
				},
			],
		],
		[
			"not known is not 'not named'",
			data({ unknownBytes: 33 * MB }),
			[
				{
					kind: "unknown",
					text: "33 MB on backups: neod could not look at every process then, so the program is not known.",
				},
			],
		],
		[
			"all three of one share, each with its own bytes",
			data({ likely: restic, unnamedBytes: 2 * MB, unknownBytes: MB }),
			[
				{
					kind: "likely",
					text: "restic (Host) on backups, with its files open in 24 minutes.",
				},
				{
					kind: "unnamed",
					text: "2.0 MB on backups: no program had a file open there that fits.",
				},
				{
					kind: "unknown",
					text: "1.0 MB on backups: neod could not look at every process then, so the program is not known.",
				},
			],
		],
		["named only as possible: nothing to add", data({}), []],
		[
			"a few bytes of nobody are not worth a line",
			data({ unnamedBytes: 400 }),
			[],
		],
		[
			"a folder scan, with who had files open",
			scan({ openPrograms: ["jellyfin"] }),
			[
				{
					kind: "open",
					text: "No data on media, but 30,400 requests for folder lists and file details. | jellyfin had files open there.",
				},
			],
		],
		[
			"a folder scan nobody had a file open for",
			scan({}),
			[
				{
					kind: "unnamed",
					text: "No data on media, but 30,400 requests for folder lists and file details.",
				},
			],
		],
		[
			"a folder scan while neod could not look",
			scan({ unknownRequests: 500 }),
			[
				{
					kind: "unknown",
					text: "No data on media, but 30,400 requests for folder lists and file details. neod could not look at every process then, so it is not known who had files open there.",
				},
			],
		],
		[
			"a folder scan with programs seen in part of it",
			scan({ openPrograms: ["jellyfin"], unknownRequests: 500 }),
			[
				{
					kind: "open",
					text: "No data on media, but 30,400 requests for folder lists and file details. | jellyfin had files open there. neod could not look at every process then, so there may have been more.",
				},
			],
		],
		[
			"under 1,000 requests beyond neod's: no line",
			historyShare("media", {
				requests: 1029,
				neodChecks: 30,
				openPrograms: ["jellyfin"],
			}),
			[],
		],
	])("%s", (_name, share, expected) => {
		expect(lines(share)).toEqual(expected);
	});

	it("keeps the shares in the server's order, most data first", () => {
		expect(
			reasons(
				historyTop({
					shares: [
						data({ likely: restic }),
						scan({ openPrograms: ["jellyfin"] }),
					],
				}),
				NIGHT,
			).map((r) => r.share),
		).toEqual(["backups", "media"]);
	});
});

it("says a share's numbers, neod's checks among the requests", () => {
	expect(
		shareRow(
			historyShare("media", {
				readBytes: 2 * MB,
				requests: 30_430,
				neodChecks: 30,
			}),
		),
	).toBe(
		"media: 2.0 MB read, 0 B written, 30,430 requests (of these 30 neod checks)",
	);
	expect(shareRow(historyShare("media", { requests: 1, neodChecks: 1 }))).toBe(
		"media: 0 B read, 0 B written, 1 request (of these 1 neod check)",
	);
});

describe("the badge in the table of users never says more than the sentence", () => {
	const backups = (over: Partial<HistoryShare> = {}) => [
		data({ likely: restic, ...over }),
	];
	const user = historyUser("restic");
	const use = (certainty: HistoryUserNas["certainty"]): HistoryUserNas => ({
		share: "backups",
		certainty,
		minutes: 3,
		files: [],
		more: 0,
	});

	it.each([
		["likely, and the sentence names it", backups(), user, "likely", null],
		["likely, and the sentence names nobody", [data({})], user, "likely", 3],
		[
			"likely, and the sentence names another program",
			backups(),
			historyUser("rsync"),
			"likely",
			3,
		],
		[
			"likely, and the sentence names the program of another app",
			backups(),
			historyUser("restic", {
				app: { kind: "stack", name: "backup", service: "restic" },
			}),
			"likely",
			3,
		],
		[
			"likely, on a share the sentence has no such line for",
			[scan({ share: "backups", likely: restic })],
			user,
			"likely",
			3,
		],
		["possible: the sentence never names one", backups(), user, "possible", 3],
		["only open: says nothing about a cause", backups(), user, "open", null],
	] as const)("%s", (_name, shares, who, certainty, minutes) => {
		expect(badgeMinutes([...shares], who, use(certainty))).toBe(minutes);
	});
});

describe("the files seen", () => {
	const share = (path: string) => ({ path, place: "share" as const });

	it("lists at most five over all shares and counts the rest", () => {
		const user = historyUser("restic", {
			nas: [
				{
					share: "backups",
					certainty: "likely",
					minutes: 24,
					files: ["/a", "/b", "/c", "/d"].map(share),
					more: 10,
				},
				{
					share: "photos",
					certainty: "open",
					minutes: 3,
					files: ["/e", "/f"].map(share),
					more: 1,
				},
			],
		});
		const seen = filesSeen(user);
		expect(seen.files.map((f) => f.text)).toEqual([
			"backups › /a",
			"backups › /b",
			"backups › /c",
			"backups › /d",
			"photos › /e",
		]);
		expect(seen.more).toBe(12);
	});

	it("says that a path is the app's own", () => {
		const user = historyUser("filebrowser", {
			nas: [
				{
					share: "media",
					certainty: "open",
					minutes: 1,
					files: [{ path: "/srv/Videos/a.mov", place: "app" }],
					more: 0,
				},
			],
		});
		expect(filesSeen(user).files).toEqual([
			{
				key: "media app /srv/Videos/a.mov",
				text: "media: /srv/Videos/a.mov",
				title:
					"the path as the app sees it; its place inside the share is not known",
			},
		]);
	});
});
