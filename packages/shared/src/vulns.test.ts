import { describe, expect, test } from "vitest";
import { HttpsUrl, ScannerText, VulnDetail, VulnId } from "./vulns.js";

describe("VulnId", () => {
	test.each([
		"CVE-2026-1234",
		"GHSA-xxxx-xxxx-xxxx",
		"DSA-5000-1",
		"RUSTSEC-2026-0001",
		"TEMP-0841856-B18BAF",
	])("%s is an id", (id) => expect(VulnId.safeParse(id).success).toBe(true));
	test.each([
		"",
		"x",
		"CVE 1",
		"<script>",
		"../etc",
		"CVE-1\n",
		"a".repeat(65),
		"-CVE",
	])("%j is not", (id) => expect(VulnId.safeParse(id).success).toBe(false));
});

describe("HttpsUrl", () => {
	test("https only, no credentials", () => {
		expect(HttpsUrl.safeParse("https://example.com/a?b=1").success).toBe(true);
		for (const bad of [
			"http://example.com",
			"javascript:alert(1)",
			"data:text/html,x",
			"//example.com",
			"https://u:p@example.com",
			"not a url",
			`https://example.com/${"a".repeat(600)}`,
		])
			expect(HttpsUrl.safeParse(bad).success, bad).toBe(false);
	});
});

describe("ScannerText", () => {
	test("bounded and without control characters", () => {
		const t = ScannerText(10);
		expect(t.safeParse("openssl").success).toBe(true);
		expect(t.safeParse("").success).toBe(false);
		expect(t.safeParse("a".repeat(11)).success).toBe(false);
		expect(t.safeParse("a\u0000b").success).toBe(false);
		expect(t.safeParse("a\nb").success).toBe(false);
		expect(t.safeParse("a\u007fb").success).toBe(false);
	});
});

describe("VulnDetail", () => {
	test("at most 12 references", () => {
		const base = {
			cve: "CVE-2026-1",
			title: null,
			description: null,
			cvssScore: null,
			cvssVector: null,
			publishedAt: null,
			primaryUrl: null,
			updatedAt: 1,
		};
		const refs = (n: number) =>
			Array.from({ length: n }, (_, i) => `https://example.com/${i}`);
		expect(
			VulnDetail.safeParse({ ...base, references: refs(12) }).success,
		).toBe(true);
		expect(
			VulnDetail.safeParse({ ...base, references: refs(13) }).success,
		).toBe(false);
		expect(
			VulnDetail.safeParse({
				...base,
				references: [],
				description: "a".repeat(4097),
			}).success,
		).toBe(false);
	});
});
