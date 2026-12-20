import { readFileSync } from "node:fs";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	MAX_FINDINGS_PER_TARGET,
	osRecognised,
	readTrivyReport,
	readTrivyVersion,
} from "./trivy-json.js";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

const vuln = (over: Record<string, unknown> = {}) => ({
	VulnerabilityID: "CVE-2026-0001",
	PkgName: "openssl",
	InstalledVersion: "3.0.1-1",
	FixedVersion: "3.0.2-1",
	Status: "fixed",
	Severity: "HIGH",
	...over,
});
const report = (vulns: unknown[], extra: Record<string, unknown> = {}) =>
	JSON.stringify({
		Metadata: { OS: { Family: "debian", Name: "13" } },
		Results: [{ Class: "os-pkgs", Type: "debian", Vulnerabilities: vulns }],
		...extra,
	});
const refused = (text: string) => {
	try {
		readTrivyReport(text);
	} catch (e) {
		expect(e).toBeInstanceOf(NeoError);
		expect((e as NeoError).code).toBe("INVALID");
		return (e as NeoError).message;
	}
	throw new Error("was accepted");
};

describe("a real Debian 13 rootfs report (fixture)", () => {
	const r = readTrivyReport(fixture("trivy-rootfs-debian13.json"));

	test("findings carry package, versions, id, severity and status", () => {
		expect(r.findings.length).toBeGreaterThanOrEqual(5);
		const libc = r.findings.find((f) => f.fixed !== null);
		expect(libc).toMatchObject({
			status: "fixed",
			severity: expect.any(String),
		});
		expect(libc?.installed).toBeTruthy();
		for (const f of r.findings) {
			expect(["critical", "high", "medium", "low", "unknown"]).toContain(
				f.severity,
			);
			expect([
				"affected",
				"fixed",
				"will_not_fix",
				"fix_deferred",
				"end_of_life",
			]).toContain(f.status);
		}
		expect(new Set(r.findings.map((f) => f.status)).size).toBeGreaterThan(1);
		expect(new Set(r.findings.map((f) => f.severity)).size).toBeGreaterThan(2);
	});

	test("the OS is recognised and the packages are counted", () => {
		expect(r.os).toEqual({ family: "debian", name: "13" });
		expect(osRecognised(r)).toBe(true);
		expect(r.packages).toBe(12);
	});

	test("a detail per id: capped text, a score from CVSS, https links only, at most 12", () => {
		expect(r.details.size).toBe(new Set(r.findings.map((f) => f.cve)).size);
		const withScore = [...r.details.values()].find((d) => d.cvssScore !== null);
		expect(withScore?.cvssScore).toBeGreaterThan(0);
		expect(withScore?.cvssVector).toMatch(/^CVSS:/);
		for (const d of r.details.values()) {
			expect(d.description?.length ?? 0).toBeLessThanOrEqual(4096);
			expect(d.references.length).toBeLessThanOrEqual(12);
			for (const url of [
				...d.references,
				...(d.primaryUrl ? [d.primaryUrl] : []),
			])
				expect(url.startsWith("https://")).toBe(true);
		}
		const first = [...r.details.values()].find((d) => d.publishedAt !== null);
		expect(first?.publishedAt).toBeGreaterThan(1_500_000_000_000);
	});
});

describe("a real image report (fixture)", () => {
	const r = readTrivyReport(fixture("trivy-image-alpine.json"));

	test("several result sections are read, the OS is Alpine, no package list means no count", () => {
		expect(r.os?.family).toBe("alpine");
		expect(r.findings.length).toBeGreaterThanOrEqual(4);
		expect(r.packages).toBeNull();
		expect(r.findings.some((f) => f.pkg.length > 0)).toBe(true);
	});
});

describe("the fields that change what a finding means", () => {
	const one = (over: Record<string, unknown>) =>
		readTrivyReport(report([vuln(over)])).findings[0];

	test("not_affected is left out", () => {
		expect(
			readTrivyReport(report([vuln({ Status: "not_affected" })])).findings,
		).toEqual([]);
	});
	test.each([
		["unknown", "affected"],
		["under_investigation", "affected"],
		["will_not_fix", "will_not_fix"],
		["fix_deferred", "fix_deferred"],
		["end_of_life", "end_of_life"],
		["something-new", "affected"],
	])("status %s is read as %s", (status, expected) => {
		expect(one({ Status: status, FixedVersion: undefined })?.status).toBe(
			expected,
		);
	});
	test("no status: a fixed version means fixed, none means affected", () => {
		expect(one({ Status: undefined })?.status).toBe("fixed");
		expect(one({ Status: undefined, FixedVersion: "" })?.status).toBe(
			"affected",
		);
	});
	test("an empty fixed version is null", () => {
		expect(one({ FixedVersion: "" })?.fixed).toBeNull();
		expect(one({ FixedVersion: null })?.fixed).toBeNull();
	});
	test("a list of fixed versions is kept as text", () => {
		expect(one({ FixedVersion: "1.2.3, 2.0.1" })?.fixed).toBe("1.2.3, 2.0.1");
	});
	test.each([
		["CRITICAL", "critical"],
		["high", "high"],
		["MEDIUM", "medium"],
		["LOW", "low"],
		["UNKNOWN", "unknown"],
		["NONSENSE", "unknown"],
		[undefined, "unknown"],
	])("severity %s is %s", (sev, expected) => {
		expect(one({ Severity: sev })?.severity).toBe(expected);
	});
});

describe("detail extraction", () => {
	const detail = (over: Record<string, unknown>) =>
		readTrivyReport(report([vuln(over)])).details.get("CVE-2026-0001");

	test("score: NVD's v3 first, then the highest v3, then v2", () => {
		expect(
			detail({
				CVSS: {
					redhat: { V3Score: 9.8, V3Vector: "CVSS:3.1/a" },
					nvd: { V3Score: 7.5, V3Vector: "CVSS:3.1/b" },
				},
			}),
		).toMatchObject({ cvssScore: 7.5, cvssVector: "CVSS:3.1/b" });
		expect(
			detail({
				CVSS: {
					redhat: { V3Score: 5, V3Vector: "x" },
					ghsa: { V3Score: 6, V3Vector: "y" },
				},
			}),
		).toMatchObject({ cvssScore: 6 });
		expect(
			detail({ CVSS: { nvd: { V2Score: 4.3, V2Vector: "AV:N" } } }),
		).toMatchObject({
			cvssScore: 4.3,
			cvssVector: "AV:N",
		});
		expect(detail({})).toMatchObject({ cvssScore: null, cvssVector: null });
	});
	test("a score outside 0 to 10 is not used", () => {
		expect(detail({ CVSS: { nvd: { V3Score: 99 } } })?.cvssScore).toBeNull();
		expect(detail({ CVSS: { nvd: { V3Score: -1 } } })?.cvssScore).toBeNull();
	});
	test("links: https only, no duplicates, at most 12; primary URL https only", () => {
		const refs = [
			"javascript:alert(1)",
			"http://example.com/plain",
			"data:text/html,x",
			"https://user:pw@example.com/x",
			"https://example.com/a",
			"https://example.com/a",
			...Array.from({ length: 30 }, (_, i) => `https://example.com/r${i}`),
		];
		const d = detail({
			References: refs,
			PrimaryURL: "http://insecure.example/x",
		});
		expect(d?.references).toHaveLength(12);
		expect(d?.references[0]).toBe("https://example.com/a");
		expect(
			d?.references.every((u) => u.startsWith("https://example.com/")),
		).toBe(true);
		expect(d?.primaryUrl).toBeNull();
		expect(
			detail({ PrimaryURL: "https://avd.aquasec.com/x" })?.primaryUrl,
		).toBe("https://avd.aquasec.com/x");
	});
	test("the description is cut at 4 KB, the title at 300, control characters go", () => {
		const d = detail({
			Description: `${"a".repeat(2_000_000 / 4)}`,
			Title: `${"t".repeat(5000)}`,
		});
		expect(d?.description?.length).toBe(4096);
		expect(d?.title?.length).toBe(300);
		const c = detail({ Description: "line1\nline2\u0000\u001b[31m red\u007f" });
		expect(c?.description).toBe("line1\nline2[31m red");
	});
	test("a date that does not parse is null", () => {
		expect(detail({ PublishedDate: "not a date" })?.publishedAt).toBeNull();
		expect(detail({ PublishedDate: "2026-06-01T00:00:00Z" })?.publishedAt).toBe(
			Date.parse("2026-06-01T00:00:00Z"),
		);
	});
	test("the first report of an id wins", () => {
		const r = readTrivyReport(
			report([
				vuln({ Title: "first" }),
				vuln({ PkgName: "libssl3", Title: "second" }),
			]),
		);
		expect(r.findings).toHaveLength(2);
		expect(r.details.get("CVE-2026-0001")?.title).toBe("first");
	});
});

describe("hostile and damaged reports", () => {
	test.each([
		["not JSON", "not json {"],
		["empty", ""],
		["truncated", report([vuln()]).slice(0, 40)],
		["an array", "[]"],
		["null", "null"],
		["a string", '"x"'],
		["Results is not a list", '{"Results": {"a": 1}}'],
		["a result that is not an object", '{"Results": [1]}'],
		[
			"Vulnerabilities is not a list",
			'{"Results": [{"Vulnerabilities": "x"}]}',
		],
		["a finding without an id", report([vuln({ VulnerabilityID: undefined })])],
		[
			"an id with markup",
			report([vuln({ VulnerabilityID: "<script>alert(1)</script>" })]),
		],
		["an id with a space", report([vuln({ VulnerabilityID: "CVE 1" })])],
		[
			"a package with a control character",
			report([vuln({ PkgName: "bad\u0000name" })]),
		],
		[
			"a package name of 5000 characters",
			report([vuln({ PkgName: "p".repeat(5000) })]),
		],
		[
			"an installed version that is a number",
			report([vuln({ InstalledVersion: 5 })]),
		],
		["a severity that is an object", report([vuln({ Severity: {} })])],
		["a reference that is not text", report([vuln({ References: [1] })])],
		[
			"an OS family that is huge",
			report([], { Metadata: { OS: { Family: "x".repeat(500) } } }),
		],
	])("%s is refused with a reason", (_name, text) => {
		expect(refused(text).length).toBeGreaterThan(5);
	});

	test("a report with too many findings is refused, not cut", () => {
		const many = Array.from({ length: MAX_FINDINGS_PER_TARGET + 1 }, (_, i) =>
			vuln({ VulnerabilityID: `CVE-2026-${i}`, References: undefined }),
		);
		refused(report(many));
	});

	test("an error message never echoes a long attacker text", () => {
		const message = refused(
			report([vuln({ PkgName: `x\u0000${"A".repeat(300)}` })]),
		);
		expect(message.length).toBeLessThan(250);
	});

	test("__proto__ and constructor keys do nothing", () => {
		const r = readTrivyReport(
			'{"__proto__": {"polluted": true}, "constructor": {"x": 1}, "Results": [{"__proto__": {"y": 1}, "Vulnerabilities": []}]}',
		);
		expect(r.findings).toEqual([]);
		expect(({} as Record<string, unknown>).polluted).toBeUndefined();
	});

	test("unknown fields are ignored", () => {
		const r = readTrivyReport(
			report([vuln({ BrandNewField: { nested: [1, 2, 3] } })], { Extra: 1 }),
		);
		expect(r.findings).toHaveLength(1);
	});

	test("a report without Results is an empty one", () => {
		const r = readTrivyReport(
			'{"Metadata": {"OS": {"Family": "debian", "Name": "13"}}}',
		);
		expect(r).toMatchObject({ findings: [], packages: null });
		expect(osRecognised(r)).toBe(true);
	});
});

describe("whether Trivy recognised the operating system", () => {
	test.each([
		['{"Metadata":{"OS":{"Family":"none","Name":""}}}', false],
		['{"Metadata":{"OS":{"Family":"None","Name":""}}}', false],
		['{"Metadata":{"OS":{"Family":"","Name":""}}}', false],
		['{"Metadata":{}}', false],
		["{}", false],
		['{"Metadata":{"OS":{"Family":"debian","Name":"13"}}}', true],
		['{"Metadata":{"OS":{"Family":"alpine","Name":"3.24.3"}}}', true],
	])("%s: %s", (text, expected) => {
		expect(osRecognised(readTrivyReport(text))).toBe(expected);
	});
});

describe("trivy --version", () => {
	test("the build date of the database is UpdatedAt", () => {
		const v = readTrivyVersion(fixture("trivy-version.json"));
		expect(v.version).toBe("0.76.2");
		expect(v.dbDate).toBe(Date.parse("2026-11-22T01:10:45.128389923Z"));
		expect(v.dbDownloadedAt).toBeGreaterThan(v.dbDate ?? 0);
	});
	test("no database yet is a null date", () => {
		expect(readTrivyVersion('{"Version":"0.76.2"}')).toEqual({
			version: "0.76.2",
			dbDate: null,
			dbDownloadedAt: null,
		});
	});
	test("damaged answers are refused", () => {
		expect(() => readTrivyVersion("x")).toThrow(NeoError);
		expect(() => readTrivyVersion("{}")).toThrow(NeoError);
	});
});
