import { describe, expect, test } from "vitest";
import { findStackTemplate, STACK_TEMPLATES } from "./stack-templates.js";

describe("stack templates", () => {
	test("a short curated list: 6 to 8, unique ids, each with a title, a description and a file", () => {
		expect(STACK_TEMPLATES.length).toBeGreaterThanOrEqual(6);
		expect(STACK_TEMPLATES.length).toBeLessThanOrEqual(8);
		expect(new Set(STACK_TEMPLATES.map((t) => t.id)).size).toBe(
			STACK_TEMPLATES.length,
		);
		for (const t of STACK_TEMPLATES) {
			expect(t.id).toMatch(/^[a-z][a-z0-9-]*$/);
			expect(t.title.length).toBeGreaterThan(0);
			expect(t.description.length).toBeGreaterThan(20);
			expect(t.compose.startsWith("services:")).toBe(true);
			expect(t.compose.length).toBeLessThan(2000);
		}
	});

	test("lookup by id", () => {
		expect(findStackTemplate("redis")?.title).toBe("Redis");
		expect(findStackTemplate("nope")).toBeUndefined();
	});
});

describe("stack templates: nothing opens a service to strangers by default", () => {
	test("no template allows sign-ups, and Vaultwarden says how to make the first account", () => {
		for (const t of STACK_TEMPLATES)
			expect(t.compose, t.id).not.toMatch(/SIGNUPS_ALLOWED:\s*"?true/i);
		const vw = findStackTemplate("vaultwarden");
		expect(vw?.compose).toContain('SIGNUPS_ALLOWED: "false"');
		expect(vw?.description).toMatch(/sign-ups are off/i);
		expect(vw?.description).toContain('"true"');
	});
});
