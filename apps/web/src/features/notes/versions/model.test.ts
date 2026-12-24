import type { NoteVersionInfo } from "@neo/shared";
import { describe, expect, it } from "vitest";
import {
	groupVersions,
	lowersRetention,
	plainText,
	versionWhen,
	versionWhenInText,
	withFreshIds,
	withoutIds,
} from "./model";

const at = (day: number, hour: number, minute = 0, month = 11) =>
	new Date(2026, month, day, hour, minute).getTime();
const NOW = at(24, 14, 20);

const version = (
	id: string,
	time: number,
	over: Partial<NoteVersionInfo> = {},
): NoteVersionInfo => ({
	id,
	noteId: "note00000000",
	at: time,
	device: "Laptop",
	reason: "edit",
	name: null,
	size: 10,
	...over,
});

const shape = (rows: NoteVersionInfo[]) =>
	groupVersions(rows, NOW).map((g) => [
		g.label,
		g.rows.map((r) => `${r.title} | ${r.sub}`),
	]);

describe("the list of versions", () => {
	it("groups by day, named ones on their own, with reasons", () => {
		const rows = [
			version("a", at(24, 14, 10)),
			version("b", at(24, 13, 40), { device: "Phone", reason: "deletion" }),
			version("c", at(23, 21, 30), { reason: "ai" }),
			version("d", at(23, 18, 0), { device: null, reason: "restore" }),
			version("e", at(12, 9, 0), { name: "Plan before the frost" }),
			version("f", at(18, 9, 0)),
		];
		const time = (h: number, m: number) =>
			new Intl.DateTimeFormat(undefined, {
				hour: "2-digit",
				minute: "2-digit",
			}).format(new Date(2026, 0, 1, h, m));
		const date = (day: number) =>
			new Intl.DateTimeFormat(undefined, {
				day: "numeric",
				month: "short",
			}).format(new Date(2026, 11, day));
		expect(shape(rows)).toEqual([
			[
				"Today",
				[
					`${time(14, 10)} | Laptop`,
					`${time(13, 40)} | Phone · Before a large deletion`,
				],
			],
			[
				"Yesterday",
				[
					`${time(21, 30)} | Laptop · Before an AI change of the page`,
					`${time(18, 0)} | Before a restore`,
				],
			],
			["Kept by you", [`Plan before the frost | ${date(12)} · Laptop`]],
			["Older: one per day, then one per week", [`${date(18)} | Laptop`]],
		]);
	});

	it("tells two older versions of one day apart by their time", () => {
		const [group] = groupVersions(
			[version("a", at(18, 15, 0)), version("b", at(18, 9, 0))],
			NOW,
		);
		expect(group?.rows[0]?.title).not.toBe(group?.rows[1]?.title);
	});

	it("says the year of a version of another year", () => {
		expect(versionWhen(at(3, 9), NOW)).not.toContain("2026");
		expect(versionWhen(new Date(2025, 11, 3, 9).getTime(), NOW)).toContain(
			"2025",
		);
		expect(versionWhen(at(24, 13, 40), NOW)).toMatch(/^Today /);
		expect(versionWhen(at(23, 13, 40), NOW)).toMatch(/^Yesterday /);
	});
});

describe("content for the viewer", () => {
	it("gets fresh ids, so that none is shared, and keeps the rest", () => {
		const input = [
			{ type: "p", id: "x", neoDiff: "removed", children: [{ text: "a" }] },
			{ type: "toggle", id: "x", children: [{ text: "b" }] },
		];
		const { value, toggles } = withFreshIds(input);
		const ids = value.map((n) => n.id);
		expect(new Set(ids).size).toBe(2);
		expect(toggles).toEqual([ids[1]]);
		expect(value[0]).toMatchObject({ type: "p", neoDiff: "removed" });
		expect(input[0]?.id).toBe("x");
	});

	it("reads as plain text, one block on a line", () => {
		expect(
			plainText([
				{ type: "h1", children: [{ text: "Title" }] },
				{
					type: "p",
					children: [
						{ text: "see " },
						{ type: "a", url: "u", children: [{ text: "this" }] },
						{ text: "" },
					],
				},
				{
					type: "table",
					children: [
						{
							type: "tr",
							children: [
								{
									type: "td",
									children: [{ type: "p", children: [{ text: "1" }] }],
								},
								{
									type: "td",
									children: [{ type: "p", children: [{ text: "2" }] }],
								},
							],
						},
					],
				},
			]),
		).toBe("Title\nsee this\n1\n2");
	});
});

describe("the settings", () => {
	const base = {
		everyMinutes: 10,
		keepAllHours: 24,
		dailyDays: 30,
		weeklyWeeks: 52,
	};
	it("knows when a change removes older versions", () => {
		expect(lowersRetention(base, { ...base, dailyDays: 7 })).toBe(true);
		expect(lowersRetention(base, { ...base, keepAllHours: 1 })).toBe(true);
		expect(lowersRetention(base, { ...base, weeklyWeeks: 0 })).toBe(true);
		expect(lowersRetention(base, { ...base, everyMinutes: 1 })).toBe(false);
		expect(lowersRetention(base, { ...base, dailyDays: 90 })).toBe(false);
	});
});

describe("a version's time inside a sentence", () => {
	it("takes today and yesterday in lower case, with a comma", () => {
		expect(versionWhenInText(at(24, 13, 40), NOW)).toMatch(/^today, \d/);
		expect(versionWhenInText(at(23, 13, 40), NOW)).toMatch(/^yesterday, \d/);
		expect(versionWhenInText(at(3, 9), NOW)).toMatch(/3.*, \d/);
	});
});

describe("withoutIds", () => {
	it("leaves out every id, also the one a paste left behind", () => {
		const block = (ids: object) => ({
			type: "p",
			...ids,
			children: [{ type: "a", ...ids, children: [{ text: "x" }] }],
		});
		expect(withoutIds([block({ id: "a", _id: "b" })])).toEqual([block({})]);
	});
});
