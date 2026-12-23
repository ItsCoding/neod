import type { NasAnswer } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { answer, BUSY, KB, MB } from "./fixtures";
import {
	type AnswerFacts,
	lineSubject,
	nasHeadline,
	nasLine,
	requestsText,
	shareRate,
} from "./nas-texts";

const data = (over: Partial<NasAnswer>) => answer({ ...BUSY, ...over });
const likely = (names: string[], more = 0) => ({
	certainty: "likely" as const,
	names,
	more,
});
const possible = (names: string[], more = 0) => ({
	certainty: "possible" as const,
	names,
	more,
});
const nobody = (why: NasAnswer["why"]) =>
	data({ who: null, why, file: null, share: "media", rateBps: 3.1 * MB });
const requests = (over: Partial<NasAnswer> = {}) =>
	answer({
		state: "requests",
		share: "media",
		requestsPerSec: 38,
		...over,
	});

describe("the NAS line", () => {
	it.each<[string, NasAnswer, string, string]>([
		[
			"data, likely",
			BUSY,
			"data",
			"NAS: photos reads 12 MB/s, likely immich-server",
		],
		[
			"data, likely, writes",
			data({ share: "backups", direction: "write", rateBps: 9.3 * MB }),
			"data",
			"NAS: backups writes 9.3 MB/s, likely immich-server",
		],
		[
			"data, possible, two names",
			data({ who: possible(["postgres", "python3"]), why: "possible" }),
			"data",
			"NAS: photos reads 12 MB/s, possibly postgres or python3",
		],
		[
			"data, possible, more names",
			data({ who: possible(["postgres", "python3"], 2), why: "possible" }),
			"data",
			"NAS: photos reads 12 MB/s, possibly postgres, python3 or 2 more",
		],
		[
			"data, nobody has a file open",
			nobody("nobody-open"),
			"data",
			"NAS: media reads 3.1 MB/s, no program has a file open there",
		],
		[
			"data, holders that do not fit",
			nobody("holders"),
			"data",
			"NAS: media reads 3.1 MB/s, no program with a file open there fits",
		],
		[
			"data, no process list",
			nobody("no-list"),
			"data",
			"NAS: media reads 3.1 MB/s, program not known",
		],
		[
			"data, not everything was seen",
			nobody("partial-list"),
			"data",
			"NAS: media reads 3.1 MB/s, neod could not see everything, so the program is not known",
		],
		[
			"data, too little for a number",
			data({ direction: "write", rateBps: 170 }),
			"data",
			"NAS: photos writes under 500 B/s, likely immich-server",
		],
		[
			"data, one more share",
			data({ moreShares: 1 }),
			"data",
			"NAS: photos reads 12 MB/s, likely immich-server · and 1 more share",
		],
		[
			"only requests",
			requests(),
			"requests",
			"NAS: folder lists and file checks on media, 38 requests/s, no data",
		],
		[
			"only requests, more shares",
			requests({ moreShares: 2, requestsPerSec: 0.4 }),
			"requests",
			"NAS: folder lists and file checks on media, under 1 request/s, no data · and 2 more shares",
		],
		["idle", answer(), "idle", "NAS: not used by this server right now"],
		[
			"before the second look",
			answer({ state: "first-look" }),
			"idle",
			"NAS: first look in a few seconds",
		],
	])("%s", (_, given, dot, text) => {
		expect(nasLine(given)).toEqual({ dot, text });
	});

	it("is not there without a share", () => {
		expect(nasLine(answer({ state: "no-shares" }))).toBeNull();
	});

	it("names nobody whom the answer does not name", () => {
		for (const why of [
			"nobody-open",
			"holders",
			"no-list",
			"partial-list",
		] as const)
			expect(nasLine(nobody(why))?.text).not.toMatch(/likely|possibly/);
	});

	it("changes its subject with the state, the share and the program, not with a rate", () => {
		const said = lineSubject(BUSY);
		expect(
			lineSubject(
				data({ rateBps: 40 * MB, requestsPerSec: 2, why: "fits", file: null }),
			),
		).toBe(said);
		for (const other of [
			data({ share: "media" }),
			data({ who: likely(["postgres"]) }),
			data({ who: possible(["immich-server"]) }),
			nobody("holders"),
			requests(),
			answer(),
		])
			expect(lineSubject(other)).not.toBe(said);
	});
});

describe("the answer of the NAS part", () => {
	const facts = (over: Partial<AnswerFacts> = {}): AnswerFacts => ({
		holds: true,
		othersLess: false,
		history: false,
		...over,
	});
	const IDLE =
		"This server is not using the NAS right now. If the NAS is busy, the work comes from the NAS itself or from another device.";
	const CANNOT = "So neod cannot say which program it is.";
	const REQUESTS_ALONE = "Requests alone do not show which program sent them.";

	it.each<[string, NasAnswer, Partial<AnswerFacts>, string, string | null]>([
		[
			"data, likely: a file moved",
			BUSY,
			{},
			"This server is using the NAS now: photos reads 12 MB/s, likely immich-server.",
			"immich-server is reading IMG_0412.HEIC right now: its position in the file moved since the last look.",
		],
		[
			"data, likely: the others did less",
			BUSY,
			{ othersLess: true },
			"This server is using the NAS now: photos reads 12 MB/s, likely immich-server.",
			"immich-server is reading IMG_0412.HEIC right now: its position in the file moved since the last look. The other programs below read less, or only hold files open.",
		],
		[
			"data, likely: writes, a file moved",
			data({ share: "backups", direction: "write", file: "/repo/pack-1" }),
			{ othersLess: true },
			"This server is using the NAS now: backups writes 12 MB/s, likely immich-server.",
			"immich-server is writing pack-1 right now: its position in the file moved since the last look. The other programs below wrote less, or only hold files open.",
		],
		[
			"data, likely: the traffic fits",
			data({ why: "fits", file: null }),
			{},
			"This server is using the NAS now: photos reads 12 MB/s, likely immich-server.",
			"immich-server has a file open there, and what it read fits the traffic.",
		],
		[
			"data, likely: it wrote and closed the file",
			data({ why: "fits", file: null, direction: "write" }),
			{ holds: false },
			"This server is using the NAS now: photos writes 12 MB/s, likely immich-server.",
			"immich-server had a file open there, and what it wrote fits the traffic.",
		],
		[
			"data, possible",
			data({
				who: possible(["postgres", "python3"]),
				why: "possible",
				file: null,
			}),
			{ othersLess: true },
			"This server is using the NAS now: photos reads 12 MB/s, possibly postgres or python3.",
			"No program fits clearly better than the others, or none fits well.",
		],
		[
			"data, nobody has a file open",
			nobody("nobody-open"),
			{},
			"This server is using the NAS now (media, 3.1 MB/s), but no process has a file open there.",
			CANNOT,
		],
		[
			"data, nobody has a file open, with a history",
			nobody("nobody-open"),
			{ history: true },
			"This server is using the NAS now (media, 3.1 MB/s), but no process has a file open there.",
			`${CANNOT} The History part shows whether it keeps coming back.`,
		],
		[
			"data, holders that do not fit",
			nobody("holders"),
			{ history: true },
			"This server is using the NAS now (media, 3.1 MB/s), but no program with a file open there fits.",
			`${CANNOT} The History part shows whether it keeps coming back.`,
		],
		[
			"data, no process list",
			nobody("no-list"),
			{},
			"This server is using the NAS now (media, 3.1 MB/s). The process list is not available, so no program can be named.",
			null,
		],
		[
			"data, not everything was seen",
			nobody("partial-list"),
			{},
			"This server is using the NAS now (media, 3.1 MB/s). neod could not see everything just now, so the program is not known.",
			null,
		],
		[
			"only requests, nobody has files open",
			requests(),
			{},
			"This server is listing folders or checking files on the NAS now (media, 38 requests/s). No data moves.",
			REQUESTS_ALONE,
		],
		[
			"only requests, one has files open",
			requests({ openNames: ["jellyfin"] }),
			{},
			"This server is listing folders or checking files on the NAS now (media, 38 requests/s). No data moves.",
			`jellyfin has files open there. ${REQUESTS_ALONE}`,
		],
		[
			"only requests, three have files open",
			requests({ openNames: ["jellyfin", "filebrowser", "sh"] }),
			{},
			"This server is listing folders or checking files on the NAS now (media, 38 requests/s). No data moves.",
			`jellyfin, filebrowser and sh have files open there. ${REQUESTS_ALONE}`,
		],
		["idle", answer(), {}, IDLE, null],
		[
			"idle, with a history",
			answer(),
			{ history: true },
			IDLE,
			"Was it busy earlier?",
		],
		[
			"first look",
			answer({ state: "first-look" }),
			{},
			"neod is taking its first look at the NAS.",
			null,
		],
		[
			"no share",
			answer({ state: "no-shares" }),
			{},
			"No NAS share is set up.",
			null,
		],
	])("%s", (_, given, over, title, second) => {
		const said = nasHeadline(given, facts(over));
		expect([said.title, said.second]).toEqual([title, second]);
	});

	it.each<[NasAnswer["state"], "busy" | "quiet" | "plain"]>([
		["data", "busy"],
		["requests", "busy"],
		["idle", "quiet"],
		["first-look", "plain"],
		["no-shares", "plain"],
	])("is drawn %s as %s", (state, tone) => {
		expect(nasHeadline(answer({ ...BUSY, state }), facts()).tone).toBe(tone);
	});
});

describe("numbers of a share", () => {
	it("says under 500 B/s and under 1 request/s instead of a zero it did not measure", () => {
		expect(shareRate(0)).toBe("under 500 B/s");
		expect(shareRate(2 * KB)).toBe("2 kB/s");
		expect(requestsText(0)).toBe("under 1 request/s");
		expect(requestsText(1.2)).toBe("1 request/s");
		expect(requestsText(1_234.4)).toBe("1,234 requests/s");
	});
});
