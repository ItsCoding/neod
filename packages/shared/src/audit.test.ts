import { describe, expect, test } from "vitest";
import {
	AUDIT_CATEGORIES,
	AUDIT_CATEGORY_IDS,
	auditCategoryOf,
} from "./audit.js";

describe("the categories of the audit log", () => {
	test.each([
		["login.success", "signin"],
		["logout", "signin"],
		["session.ended by the owner", "signin"],
		["app-login.public.changed on", "network"],
		["app.create", "apps"],
		["settings.docker.set", "apps"],
		["settings.set", "system"],
		["power.press", "signin"],
		["gateway.route.sign-in login widened", "network"],
		["box.reboot", "boxes"],
		["ops.power.reboot.requested", "system"],
		["memory.invite", "memory"],
		["something.else", "other"],
		["applause", "other"],
		["", "other"],
	])("%s is in %s", (action, category) => {
		expect(auditCategoryOf(action)).toBe(category);
	});

	test("a prefix belongs to one category", () => {
		const all = AUDIT_CATEGORIES.flatMap((c) => c.prefixes);
		expect(new Set(all).size).toBe(all.length);
		expect([...AUDIT_CATEGORIES.map((c) => c.id), "other"]).toEqual([
			...AUDIT_CATEGORY_IDS,
		]);
	});
});
