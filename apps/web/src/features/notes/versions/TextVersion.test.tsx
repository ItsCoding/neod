// A changed date is marked in a comparison of versions.
import { DIFF_KEY, diffPages } from "@neo/shared";
import { describe, expect, it } from "vitest";

const page = (day: string, textColor?: string) => [
	{
		type: "p",
		children: [
			{ text: "sow " },
			{
				type: "date",
				neoInline: true,
				neoVoid: true,
				children: [{ text: day }],
			},
			{ text: " beans", textColor },
		],
	},
];

describe("a comparison of versions", () => {
	it.each([
		["another day", page("2027-03-01")],
		["another colour", page("2027-02-15", "red")],
	])("shows %s", (_, after) => {
		const { content, summary } = diffPages(page("2027-02-15"), after);
		expect(summary).toEqual({ added: 0, removed: 0, changed: 1 });
		expect(JSON.stringify(content)).toContain(DIFF_KEY);
	});
});
