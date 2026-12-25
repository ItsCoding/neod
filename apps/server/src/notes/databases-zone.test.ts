// Days and times of a database are the server's, whatever zone the screen that asks is in.

import { hostname } from "node:os";
import { expect, test } from "vitest";
import { setup } from "../../test/notes-databases.js";

/** 00:30 on 16 January 2027 in Berlin. */
const AT = Date.parse("2027-01-15T23:30:00Z");

async function berlin() {
	const t = await setup({ timeZone: "Europe/Berlin" });
	const id = await t.make();
	const due = await t.column(id, "date", "Due");
	await t.add(id, "call", { values: { [due]: { time: true, start: AT } } });
	return { t, id, due };
}

test("the screens are told the server's zone and name", async () => {
	const { t, id } = await berlin();
	expect(await t.dbs.get({ id })).toMatchObject({
		timeZone: "Europe/Berlin",
		serverName: hostname(),
	});
});

test("a filter and a search count days in the server's zone", async () => {
	const { t, id, due } = await berlin();
	const total = async (more: Record<string, unknown>) =>
		(await t.list(id, { timeZone: "America/New_York", ...more })).total;
	const on = (day: string) => ({
		filter: {
			match: "all",
			conditions: [{ column: due, op: "on", value: day }],
		},
	});
	expect(await total(on("2027-01-16"))).toBe(1);
	expect(await total(on("2027-01-15"))).toBe(0);
	expect(await total({ search: "2027-01-16" })).toBe(1);
});

test("the preview of a change of type shows the server's clock", async () => {
	const { t, id, due } = await berlin();
	const plan = await t.dbs.planType({
		id,
		columnId: due,
		to: { type: "number" },
	});
	expect(plan.lost[0]?.before).toBe("2027-01-16T00:30:00.000+01:00");
});
