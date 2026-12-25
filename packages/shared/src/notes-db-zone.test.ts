import { describe, expect, test } from "vitest";
import { applyAll, dbState } from "./notes-db-apply.js";
import { convertValue, planTypeChange } from "./notes-db-convert.js";
import { queryEntries } from "./notes-db-query.js";
import type { DbSchema } from "./notes-db-types.js";
import {
	dayOfInstant,
	instantOf,
	isoInZone,
	timeOfInstant,
} from "./notes-db-zone.js";

const at = (iso: string) => Date.parse(iso);

describe("days and times of a zone", () => {
	test("around midnight, also in zones with half hours", () => {
		const t = at("2027-01-15T18:45:00Z");
		expect(dayOfInstant(t, "Asia/Kolkata")).toBe("2027-01-16");
		expect(timeOfInstant(t, "Asia/Kolkata")).toBe("00:15");
		expect(dayOfInstant(t, "America/New_York")).toBe("2027-01-15");
		expect(timeOfInstant(t, "America/New_York")).toBe("13:45");
		expect(instantOf("2027-01-16", "00:15", "Asia/Kolkata")).toBe(t);
		expect(instantOf("2027-01-15", "23:59", "Europe/Berlin")).toBe(
			at("2027-01-15T22:59:00Z"),
		);
		expect(instantOf("2027-01-16", "00:00", "Europe/Berlin")).toBe(
			at("2027-01-15T23:00:00Z"),
		);
	});

	test("an hour that is there twice is the first one", () => {
		expect(instantOf("2026-10-25", "02:30", "Europe/Berlin")).toBe(
			at("2026-10-25T00:30:00Z"),
		);
		// Half an hour back.
		expect(instantOf("2026-04-05", "01:45", "Australia/Lord_Howe")).toBe(
			at("2026-04-04T14:45:00Z"),
		);
	});

	test("an hour that is never there is as much later as the clock jumps", () => {
		const t = instantOf("2027-03-28", "02:30", "Europe/Berlin");
		expect(t).toBe(at("2027-03-28T01:30:00Z"));
		expect(timeOfInstant(t, "Europe/Berlin")).toBe("03:30");
	});

	test("as text with its offset, which reads back as the same moment", () => {
		const t = at("2026-10-25T01:30:00Z");
		expect(isoInZone(t, "Europe/Berlin")).toBe("2026-10-25T02:30:00.000+01:00");
		expect(Date.parse(isoInZone(t, "Europe/Berlin"))).toBe(t);
		expect(isoInZone(t, "Asia/Kolkata")).toBe("2026-10-25T07:00:00.000+05:30");
		expect(isoInZone(t, "UTC")).toBe("2026-10-25T01:30:00.000Z");
	});
});

describe("dates as text, in the server's zone", () => {
	const due = { id: "dueaaaaaaaaa", name: "Due", type: "date" as const };
	const words = { id: "textaaaaaaaa", name: "Due", type: "text" as const };
	// 00:30 on the 11th in Berlin.
	const value = { time: true as const, start: at("2027-03-10T23:30:00Z") };
	const shown = "2027-03-11T00:30:00.000+01:00";
	const schema: DbSchema = {
		titleName: "Name",
		columns: [due],
		views: [],
		roles: {},
	};
	const entry = {
		id: "entryaaaaaaa",
		title: "Call",
		values: { [due.id]: value },
		sort: "a",
		createdAt: 0,
		deletedAt: null,
		pageId: null,
	};
	const state = {
		...dbState(schema, [entry]),
		timeZone: "Europe/Berlin",
	};

	test("is found by the day it is shown on", () => {
		const found = (search: string) =>
			queryEntries(
				schema,
				[entry],
				{ search },
				{ timeZone: "Europe/Berlin", now: 0 },
			).length;
		expect(found("2027-03-11")).toBe(1);
		expect(found("2027-03-10")).toBe(0);
	});

	test("says so in the preview of a change of type, and becomes that", () => {
		const plan = planTypeChange(
			state,
			due.id,
			{ type: "number" },
			() => "newaaaaaaaaa",
		);
		expect(plan.ok && plan.lost[0]?.before).toBe(shown);
		const done = applyAll(state, [
			{
				op: "column.changeType",
				column: due.id,
				to: { ...words, id: "newaaaaaaaaa" },
			},
		]);
		if (!done.ok) throw new Error(done.message);
		const after = done.state.entries.get(entry.id);
		expect(after?.values.newaaaaaaaaa).toBe(shown);
		expect(done.state.timeZone).toBe("Europe/Berlin");
		expect(convertValue(words, due, shown).value).toEqual(value);
	});
});
