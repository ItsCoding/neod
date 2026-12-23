import { NasAnswer, type ShareJudgement } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { type AnswerShare, answerOf } from "./answer.js";

const MB = 1_000_000;
type Holder = ShareJudgement["holders"][number];

const holder = (
	key: string,
	certainty: Holder["certainty"] = "likely",
	direction: Holder["direction"] = certainty === "open" ? null : "read",
	moved = false,
): Holder => ({ key, certainty, direction, moved, alsoPossible: null });

const share = (name: string, o: Partial<AnswerShare> = {}): AnswerShare => ({
	share: name,
	mounted: true,
	readBps: 0,
	writeBps: 0,
	requestsPerSec: 0,
	programs: new Map(
		["a", "b", "c", "d"].map((key) => [
			key,
			{ name: `name-${key}`, file: `/${key}.bin` },
		]),
	),
	...o,
});

const judged = (
	name: string,
	traffic: ShareJudgement["traffic"],
	holders: Holder[] = [],
	reason: ShareJudgement["reason"] = null,
): ShareJudgement => ({
	share: name,
	traffic,
	named: holders.some((h) => h.certainty === "likely")
		? "likely"
		: holders.some((h) => h.certainty === "possible")
			? "possible"
			: "nobody",
	reason,
	holders,
	partial: reason === "partial-list",
});

const ok = { helper: "ok", looked: true, tablesRead: true } as const;
const empty = {
	share: null,
	direction: null,
	rateBps: 0,
	requestsPerSec: 0,
	who: null,
	why: null,
	file: null,
	openNames: [],
	moreShares: 0,
};
const reads = (rate = 12 * MB) => share("photos", { readBps: rate });

function answer(
	shares: AnswerShare[],
	judgements: ShareJudgement[],
	options: Parameters<typeof answerOf>[2] = ok,
) {
	const out = answerOf(shares, judgements, options);
	expect(NasAnswer.parse(out)).toEqual(out);
	return out;
}

const data = {
	...empty,
	state: "data",
	share: "photos",
	direction: "read",
	rateBps: 12 * MB,
};

describe("answerOf: the states of design 5.2", () => {
	it("data, likely: the position moved", () => {
		expect(
			answer(
				[reads()],
				[judged("photos", "data", [holder("a", "likely", "read", true)])],
			),
		).toEqual({
			...data,
			who: { certainty: "likely", names: ["name-a"], more: 0 },
			why: "moved",
			file: "/a.bin",
		});
	});

	it("data, likely: what it read fits", () => {
		expect(
			answer(
				[reads()],
				[judged("photos", "data", [holder("a"), holder("b", "possible")])],
			),
		).toEqual({
			...data,
			who: { certainty: "likely", names: ["name-a"], more: 0 },
			why: "fits",
		});
	});

	it("does not say that a file moved when it cannot name the file", () => {
		const nameless = share("photos", {
			readBps: 12 * MB,
			programs: new Map([["a", { name: "name-a", file: null }]]),
		});
		expect(
			answer(
				[nameless],
				[judged("photos", "data", [holder("a", "likely", "read", true)])],
			),
		).toMatchObject({ why: "fits", file: null });
	});

	it("data, possible: two names and how many more", () => {
		const holders = ["a", "b", "c", "d"].map((k) => holder(k, "possible"));
		expect(answer([reads()], [judged("photos", "data", holders)])).toEqual({
			...data,
			who: { certainty: "possible", names: ["name-a", "name-b"], more: 2 },
			why: "possible",
		});
	});

	it("names one program name once", () => {
		const twins = share("photos", {
			readBps: 12 * MB,
			programs: new Map([
				["a", { name: "postgres", file: null }],
				["b", { name: "postgres", file: null }],
			]),
		});
		const holders = [holder("a", "possible"), holder("b", "possible")];
		expect(answer([twins], [judged("photos", "data", holders)]).who).toEqual({
			certainty: "possible",
			names: ["postgres"],
			more: 0,
		});
	});

	it("data, nobody has a file open", () => {
		expect(
			answer([reads()], [judged("photos", "data", [], "nobody-open")]),
		).toEqual({ ...data, why: "nobody-open" });
	});

	it("data, nobody found after a partial look", () => {
		expect(
			answer([reads()], [judged("photos", "data", [], "partial-list")]),
		).toEqual({ ...data, why: "partial-list" });
	});

	it("data, nobody named for the bigger direction after a partial look", () => {
		const reader = {
			...judged("photos", "data", [holder("a", "likely", "read")]),
			partial: true,
		};
		expect(
			answer([share("photos", { writeBps: 12 * MB })], [reader]),
		).toMatchObject({ direction: "write", who: null, why: "partial-list" });
	});

	it("data, holders that did nothing or do not fit", () => {
		for (const reason of ["idle", "no-fit"] as const)
			expect(
				answer(
					[reads()],
					[judged("photos", "data", [holder("a", "open")], reason)],
				),
			).toEqual({ ...data, why: "holders" });
	});

	it("data, the process list is not available", () => {
		expect(
			answer([reads()], [judged("photos", "data", [holder("a")])], {
				helper: "down",
				looked: true,
				tablesRead: true,
			}),
		).toEqual({ ...data, why: "no-list" });
	});

	it("only requests, with who has files open (three names at most)", () => {
		const holders = ["a", "b", "c", "d"].map((k) => holder(k, "open"));
		expect(
			answer(
				[share("photos", { requestsPerSec: 40 })],
				[judged("photos", "requests", holders, "idle")],
			),
		).toEqual({
			...empty,
			state: "requests",
			share: "photos",
			requestsPerSec: 40,
			openNames: ["name-a", "name-b", "name-c"],
		});
	});

	it("only requests without the process list names nobody", () => {
		expect(
			answer(
				[share("photos", { requestsPerSec: 40 })],
				[judged("photos", "requests", [holder("a", "open")], "idle")],
				{ helper: "down", looked: true, tablesRead: true },
			),
		).toMatchObject({ state: "requests", openNames: [], why: "no-list" });
	});

	it.each([
		["idle", share("photos"), "none"],
		["only neod's check", share("photos"), "neod-check"],
		["set up but not mounted", share("photos", { mounted: false }), "data"],
	] as const)("%s: not used", (_name, one, traffic) => {
		expect(answer([one], [judged("photos", traffic)])).toEqual({
			...empty,
			state: "idle",
		});
	});

	it("before the second sample", () => {
		expect(
			answer([reads()], [], { helper: "ok", looked: false, tablesRead: true }),
		).toEqual({
			...empty,
			state: "first-look",
		});
	});

	it("no share set up, also before the first look", () => {
		for (const looked of [true, false])
			expect(
				answer([], [], { helper: "ok", looked, tablesRead: true }),
			).toEqual({
				...empty,
				state: "no-shares",
			});
	});

	it("the NFS tables were never read: not known, not no share", () => {
		expect(
			answer([], [], { helper: "ok", looked: false, tablesRead: false }),
		).toEqual({ ...empty, state: "first-look" });
	});

	it("of several busy shares: the one with the most bytes, then the others", () => {
		expect(
			answer(
				[
					share("media", { requestsPerSec: 900 }),
					share("backups", { writeBps: 3 * MB }),
					reads(),
					share("quiet"),
				],
				[
					judged("media", "requests"),
					judged("backups", "data"),
					judged("photos", "data", [holder("a")]),
					judged("quiet", "none"),
				],
			),
		).toMatchObject({ share: "photos", moreShares: 2 });
	});

	it("without data: the share with the most requests", () => {
		expect(
			answer(
				[
					share("media", { requestsPerSec: 2 }),
					share("photos", { requestsPerSec: 9 }),
				],
				[judged("media", "requests"), judged("photos", "requests")],
			),
		).toMatchObject({
			state: "requests",
			share: "photos",
			moreShares: 1,
		});
	});

	it("a likely reader and a likely writer: the direction with more bytes speaks", () => {
		const both = [
			holder("a", "likely", "read"),
			holder("b", "likely", "write"),
		];
		const at = (readBps: number, writeBps: number) =>
			answer(
				[share("photos", { readBps, writeBps })],
				[judged("photos", "data", both)],
			);
		expect(at(60 * MB, 40 * MB)).toMatchObject({
			direction: "read",
			rateBps: 60 * MB,
			who: { certainty: "likely", names: ["name-a"], more: 0 },
		});
		expect(at(40 * MB, 60 * MB)).toMatchObject({
			direction: "write",
			rateBps: 60 * MB,
			who: { certainty: "likely", names: ["name-b"], more: 0 },
		});
	});

	it("does not name a reader for what is written", () => {
		expect(
			answer(
				[share("photos", { writeBps: 12 * MB })],
				[judged("photos", "data", [holder("a", "likely", "read")])],
			),
		).toMatchObject({ direction: "write", who: null, why: "holders" });
	});
});

describe("answerOf: a program named in both directions", () => {
	it("is still possible for the bigger one when it is likely for the smaller", () => {
		const a = { ...holder("a"), alsoPossible: "write" as const };
		const at = (b: Holder[]) =>
			answer(
				[share("photos", { readBps: 40 * MB, writeBps: 60 * MB })],
				[judged("photos", "data", [a, ...b])],
			);
		expect(at([])).toMatchObject({
			direction: "write",
			who: { certainty: "possible", names: ["name-a"], more: 0 },
			why: "possible",
		});
		expect(at([holder("b", "likely", "write")])).toMatchObject({
			who: { certainty: "likely", names: ["name-b"], more: 0 },
		});
	});
});
