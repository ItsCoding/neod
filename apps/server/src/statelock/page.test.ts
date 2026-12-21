import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { LOCK_PAGE_HTML, lockPageHtml } from "./page.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("lockPageHtml", () => {
	test("the state variant is byte-identical to the page before the variants existed", () => {
		// sha256 of LOCK_PAGE_HTML taken before the change.
		expect(sha(LOCK_PAGE_HTML)).toBe(
			"f3c26ca344281b14bc2b4c2cfb0f762efe78aeea4cdd57a5c54345f334ce1461",
		);
		expect(lockPageHtml("state")).toBe(LOCK_PAGE_HTML);
	});
	test("the preboot variants carry their own copy", () => {
		const unlock = lockPageHtml("preboot-unlock");
		expect(unlock).toContain("<h1>neod is locked</h1>");
		expect(unlock).toContain(
			"Enter the password or the recovery key to start the system.",
		);
		expect(unlock).toContain(
			"Starting… this page opens the panel when it answers",
		);
		expect(unlock).toContain("/healthz");
		const set = lockPageHtml("preboot-set-password");
		expect(set).toContain("12 to 512 characters");
		expect(set).toContain("Encrypt this disk");
		expect(set).toContain("/set-password");
		expect(set).not.toContain("start the system.");
	});
	test("no variant loads anything from outside", () => {
		for (const v of [
			"state",
			"preboot-unlock",
			"preboot-set-password",
		] as const) {
			const html = lockPageHtml(v);
			expect(html).not.toMatch(/https?:\/\//);
			expect(html).not.toMatch(/<(link|img|iframe)\b/i);
			expect(html).not.toMatch(/\bsrc=/i);
			expect(html).not.toMatch(/@import/);
		}
	});
	test("the password is only in the field and the body of one POST", () => {
		for (const v of ["preboot-unlock", "preboot-set-password"] as const) {
			const html = lockPageHtml(v);
			expect(html).toContain('autocomplete="off"');
			expect(html).not.toMatch(/localStorage|sessionStorage|document\.cookie/);
			expect(html).not.toMatch(/location\.(search|hash)/);
		}
	});
});
