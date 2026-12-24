import { describe, expect, it } from "vitest";
import { formatDate, formatShortDate } from "@/lib/format";
import { keptWords } from "./keep";

describe("keptWords", () => {
	const now = Date.UTC(2026, 11, 23, 12);
	const zone = "Pacific/Auckland";

	it("names the year only when it is another one, on the host's clock", () => {
		const soon = Date.UTC(2026, 11, 30, 12);
		expect(keptWords({ keptUntil: soon }, now, zone)).toBe(
			`Goes on ${formatShortDate(soon, zone)}`,
		);
		// still 2026 in UTC, already 2027 on the host
		const newYear = Date.UTC(2026, 11, 31, 12);
		expect(keptWords({ keptUntil: newYear }, now, zone)).toBe(
			`Goes on ${formatDate(newYear, zone)}`,
		);
	});
});
