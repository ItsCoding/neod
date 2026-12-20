import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { compareDebianVersions } from "./debver.js";

// fixtures/debver-table.txt: `a|b|result` per line, recorded from the real `dpkg --compare-versions` on Debian 13 with
// fixtures/gen-debver-table.sh. The real-host test runs the same table against the live dpkg.
const TABLE = readFileSync(
	new URL("./fixtures/debver-table.txt", import.meta.url),
	"utf8",
)
	.split("\n")
	.filter((l) => l !== "")
	.map((l) => {
		const [a = "", b = "", r = ""] = l.split("|");
		return [a, b, Number(r)] as const;
	});

describe("compareDebianVersions", () => {
	test("the table has enough pairs to mean something", () => {
		expect(TABLE.length).toBeGreaterThanOrEqual(40);
		// all three answers appear, and the tricky families are in it
		expect(new Set(TABLE.map((t) => t[2]))).toEqual(new Set([-1, 0, 1]));
		const text = TABLE.map((t) => `${t[0]} ${t[1]}`).join("\n");
		expect(text).toContain("~");
		expect(text).toContain("+dfsg");
		expect(text).toMatch(/\d:\d/);
	});

	test.each(TABLE)("%s against %s is %i, as dpkg says", (a, b, expected) => {
		expect(compareDebianVersions(a, b)).toBe(expected);
	});

	test.each(TABLE)(
		"%s against %s: swapping the sides flips the answer",
		(a, b, expected) => {
			expect(compareDebianVersions(b, a)).toBe(-expected || 0);
		},
	);

	// Moved from the changelog lane's own comparator test (Debian Policy 5.6.12 and dpkg's own test table): pairs the
	// recorded table does not hold. `[older, newer]`.
	test.each<[string, string]>([
		["1.0~rc1", "1.0~rc2"],
		["2.0~beta2", "2.0~beta10"],
		["1.0-1~bpo1", "1.0-1"],
		["1.0-9", "1.0-10"],
		["1.0", "1.0a"],
		["3.5.1-1", "3.5.1-1+deb13u1"],
		["2.0", "1:0.1"],
		["1:10.0p1-5", "1:10.0p1-7"],
		["0:1.0", "1:0.1"],
		["1.0-1", "1:1.0-1"],
		["13.8", "13.8+deb13u1"],
		["1.2.3-4.5", "1.2.3-4.10"],
		["1.0A", "1.0a"],
	])("%s is older than %s, both ways round", (a, b) => {
		expect(compareDebianVersions(a, b)).toBe(-1);
		expect(compareDebianVersions(b, a)).toBe(1);
	});

	test("equal versions, also with leading zeros and an explicit zero epoch", () => {
		expect(compareDebianVersions("1.0", "1.0")).toBe(0);
		expect(compareDebianVersions("1.00", "1.0")).toBe(0);
		expect(compareDebianVersions("0:1.0-1", "1.0-1")).toBe(0);
		expect(compareDebianVersions("1.0-0", "1.0")).toBe(0);
	});

	test("the revision is what follows the last hyphen", () => {
		expect(compareDebianVersions("1.0-1-2", "1.0-1-10")).toBe(-1);
		// the upstream part is then "1.0-1", which is newer than "1.0"
		expect(compareDebianVersions("1.0-1-2", "1.0-2")).toBe(1);
		// an epoch beats everything after it
		expect(compareDebianVersions("1:0.9", "2.0")).toBe(1);
	});

	test("an epoch of any size and with leading zeros", () => {
		expect(compareDebianVersions("00:1.0", "1.0")).toBe(0);
		expect(compareDebianVersions("99999999999999999999999:1", "9:1")).toBe(1);
	});

	test("never throws on odd input", () => {
		for (const s of [
			"",
			" ",
			"-",
			":",
			"::",
			"1:",
			":1",
			"~",
			"a-b-c",
			"\u0000",
			"1".repeat(5000),
		])
			expect([-1, 0, 1]).toContain(compareDebianVersions(s, "1.0"));
	});

	test("a long run of digits does not overflow", () => {
		expect(
			compareDebianVersions(`1.${"9".repeat(300)}`, `1.${"9".repeat(299)}8`),
		).toBe(1);
	});
});
