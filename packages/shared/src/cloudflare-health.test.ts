import { describe, expect, test } from "vitest";
import {
	HEALTH_CODES,
	HealthFinding,
	HealthFixInput,
	HealthReport,
	topFinding,
	worstSeverity,
} from "./cloudflare-health.js";

const finding = (over: Partial<HealthFinding> = {}): HealthFinding => ({
	id: "dns.missing|a.example.org|",
	code: "dns.missing",
	severity: "error",
	hostnameId: "h1",
	hostname: "a.example.org",
	title: "No DNS record",
	message: "There is no DNS record for a.example.org.",
	action: "Press Fix.",
	fix: "reconcile-name",
	...over,
});

describe("health report", () => {
	test("the codes are unique and a finding parses", () => {
		expect(new Set(HEALTH_CODES).size).toBe(HEALTH_CODES.length);
		expect(HealthFinding.safeParse(finding()).success).toBe(true);
		expect(HealthReport.safeParse({ checkedAt: 1, findings: [] }).success).toBe(
			true,
		);
	});

	test("an unknown code or severity is refused", () => {
		expect(
			HealthFinding.safeParse(finding({ code: "nope" as never })).success,
		).toBe(false);
		expect(
			HealthFinding.safeParse(finding({ severity: "fatal" as never })).success,
		).toBe(false);
	});

	test("the worst finding of a name comes first", () => {
		const list = [
			finding({ id: "a", severity: "info", hostnameId: "h1" }),
			finding({ id: "b", severity: "error", hostnameId: "h1" }),
			finding({ id: "c", severity: "warn", hostnameId: "h2" }),
		];
		expect(topFinding(list, "h1")?.id).toBe("b");
		expect(topFinding(list, "h2")?.id).toBe("c");
		expect(topFinding(list, "h3")).toBeNull();
		expect(topFinding(undefined, "h1")).toBeNull();
		expect(worstSeverity(list)).toBe("error");
		expect(worstSeverity([])).toBeNull();
	});

	test("a fix request names the repair", () => {
		expect(
			HealthFixInput.safeParse({ fix: "resync-ingress", hostnameId: null })
				.success,
		).toBe(true);
		expect(
			HealthFixInput.safeParse({ fix: "delete-everything", hostnameId: null })
				.success,
		).toBe(false);
	});
});
