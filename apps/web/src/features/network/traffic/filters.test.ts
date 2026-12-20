import { describe, expect, it } from "vitest";
import { formatTime } from "@/lib/format";
import {
	activeCount,
	cleared,
	DEFAULT_FILTERS,
	parseFilters,
	toQueryInput,
	toSearch,
} from "./filters";
import { fmtAgo, fmtBytes, fmtCount, fmtWindow } from "./format";

describe("filters", () => {
	it("the default view has an empty URL and no active filter", () => {
		expect(toSearch(DEFAULT_FILTERS)).toEqual({});
		expect(parseFilters({})).toEqual(DEFAULT_FILTERS);
		expect(activeCount(DEFAULT_FILTERS)).toBe(0);
	});

	it("round-trips what the owner chose through the URL", () => {
		const f = {
			...DEFAULT_FILTERS,
			range: "7d" as const,
			owners: ["stack:immich", "vm:dev-host"],
			dir: "in" as const,
			scopes: ["lan" as const, "tunnel" as const],
			q: "github",
			sort: { by: "connections" as const, dir: "asc" as const },
		};
		const search = toSearch(f);
		expect(search).toEqual({
			range: "7d",
			owners: ["stack:immich", "vm:dev-host"],
			dir: "in",
			scopes: ["lan", "tunnel"],
			q: "github",
			sort: "connections.asc",
		});
		expect(parseFilters(search)).toEqual(f);
		expect(activeCount(f)).toBe(4);
	});

	it("falls back to the default for anything it does not know", () => {
		const f = parseFilters({
			range: "3y",
			dir: "sideways",
			scopes: ["nope"],
			sort: "secret.desc",
			owners: 5,
		});
		expect(f).toEqual(DEFAULT_FILTERS);
	});

	it("takes owners and scopes from a comma list and a number as the search text", () => {
		const f = parseFilters({
			owners: "stack:a,stack:b",
			scopes: "lan",
			q: 123,
		});
		expect(f.owners).toEqual(["stack:a", "stack:b"]);
		expect(f.scopes).toEqual(["lan"]);
		expect(f.q).toBe("123");
	});

	it("the organisation and the country go through the URL and into the query, count as filters, and clear (N2)", () => {
		const f = { ...DEFAULT_FILTERS, org: "GitHub, Inc.", country: "DE" };
		expect(toSearch(f)).toEqual({ org: "GitHub, Inc.", country: "DE" });
		expect(parseFilters(toSearch(f))).toEqual(f);
		expect(activeCount(f)).toBe(1);
		expect(activeCount({ ...f, country: "" })).toBe(1);
		expect(toQueryInput(f)).toMatchObject({
			asOrg: "GitHub, Inc.",
			country: "DE",
		});
		expect(cleared(f)).toEqual(DEFAULT_FILTERS);
		// a country that is not two letters is ignored
		expect(parseFilters({ country: "Germany" }).country).toBe("");
		expect(parseFilters({ country: "de" }).country).toBe("DE");
	});

	it("ignores owners that are not owner keys, so a hand-edited URL does not make every query fail (N1)", () => {
		const f = parseFilters({
			owners: "foo,stack:a,,unit:caddy,<script>",
		});
		expect(f.owners).toEqual(["stack:a", "unit:caddy"]);
		expect(parseFilters({ owners: "foo" }).owners).toEqual([]);
	});

	it("asks the API with no scope filter when all four chips are on, and the chosen ones otherwise", () => {
		expect(toQueryInput(DEFAULT_FILTERS).scopes).toEqual([]);
		expect(
			toQueryInput({ ...DEFAULT_FILTERS, scopes: ["lan"] }).scopes,
		).toEqual(["lan"]);
		const input = toQueryInput({
			...DEFAULT_FILTERS,
			dir: "out",
			q: "  git ",
			owners: ["stack:immich"],
		});
		expect(input).toMatchObject({
			range: "24h",
			direction: "out",
			search: "git",
			owners: ["stack:immich"],
			pageSize: 200,
			sort: { by: "bytesIn", dir: "desc" },
		});
	});

	it("clearing the filters keeps the range and the sort", () => {
		const f = cleared({
			...DEFAULT_FILTERS,
			range: "1h",
			owners: ["x:y"],
			q: "a",
			sort: { by: "port", dir: "asc" },
		});
		expect(f.range).toBe("1h");
		expect(f.sort).toEqual({ by: "port", dir: "asc" });
		expect(activeCount(f)).toBe(0);
	});
});

describe("format", () => {
	it("writes bytes through the one formatter", () => {
		expect(fmtBytes(0)).toBe("0 B");
		expect(fmtBytes(512)).toBe("512 B");
		expect(fmtBytes(1500)).toBe("1.5 kB");
		expect(fmtBytes(54_000_000)).toBe("54 MB");
		expect(fmtBytes(120_000_000)).toBe("120 MB");
		expect(fmtBytes(null)).toBe("—");
	});

	it("writes counts and ages", () => {
		expect(fmtCount(950)).toBe("950");
		expect(fmtCount(1234)).toBe("1.2k");
		expect(fmtCount(12_345)).toBe("12k");
		expect(fmtAgo(1000, 1000 + 20_000)).toBe("now");
		expect(fmtAgo(0, 5 * 60_000)).toBe("5 min ago");
		expect(fmtAgo(0, 3 * 3_600_000)).toBe("3 h ago");
		expect(fmtAgo(0, 2 * 86_400_000)).toBe("2 d ago");
	});

	it("writes a lossy window", () => {
		const from = new Date(2026, 10, 23, 14, 2).getTime();
		expect(fmtWindow(from, from + 60_000)).toBe(
			`${formatTime(from)}–${formatTime(from + 60_000)}`,
		);
		expect(fmtWindow(from, from + 60_000)).toMatch(/\d{1,2}:02.*–.*\d{1,2}:03/);
	});
});
