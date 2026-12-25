import { describe, expect, test } from "vitest";
import {
	maxLengthOf,
	submitPage,
} from "../../../../tests/support/preboot-page-harness.js";
import { NEW_PASSWORD_MAX } from "../preboot/new-password.js";
import { CODE_INPUT_MAX, LOCK_PAGE_HTML, lockPageHtml } from "./page.js";
import { formatRecoveryKey } from "./recovery.js";

describe("lockPageHtml", () => {
	test("the state variant is byte-identical to the page before the variants existed", async () => {
		// The file is the page as it was before the change (its sha256 was f3c26ca3…1461).
		await expect(LOCK_PAGE_HTML).toMatchFileSnapshot(
			"./__snapshots__/lock-page-state.txt",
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
		expect(set).toContain("Password again");
		expect(set).toContain("payload.again = again");
		// the one-time code of the request: a field, sent in the body, and the server's own message for a wrong one is shown
		expect(set).toContain("One-time code");
		expect(set).toContain('id="code"');
		expect(set).toContain("payload.code = code");
		expect(set).toContain("r.body.message");
		expect(unlock).not.toContain("One-time code");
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

describe("the limits of the fields", () => {
	// A browser enforces `maxlength` on typing and on pasting: a limit below what a person is given cuts it silently.
	test("the password field of the unlock page takes the recovery key as the kit prints it and as long a password as the server accepts", () => {
		const kit = formatRecoveryKey(Buffer.alloc(32, 7));
		expect(kit.length).toBe(63);
		const html = lockPageHtml("preboot-unlock");
		expect(maxLengthOf(html, "pw")).toBeGreaterThanOrEqual(kit.length);
		expect(maxLengthOf(html, "pw")).toBe(NEW_PASSWORD_MAX);
		const page = submitPage(html, { pw: kit });
		expect(page.sent?.password).toBe(kit);
	});
	test("the set-password page takes a password up to the rule, and the one-time code as it is shown with dashes", () => {
		const html = lockPageHtml("preboot-set-password");
		expect(maxLengthOf(html, "pw")).toBe(NEW_PASSWORD_MAX);
		expect(maxLengthOf(html, "pw2")).toBe(NEW_PASSWORD_MAX);
		// XXXX-XXXX-XXXX-XXXX is 19 characters; the server takes the same number the field does
		expect(maxLengthOf(html, "code")).toBe(CODE_INPUT_MAX);
		expect(CODE_INPUT_MAX).toBeGreaterThanOrEqual("XXXX-XXXX-XXXX-XXXX".length);
		const pw = "p".repeat(NEW_PASSWORD_MAX);
		const page = submitPage(html, {
			code: "K7QM-2XRD-9PBT-4VHN",
			pw,
			pw2: pw,
		});
		expect(page.sent).toEqual({
			password: pw,
			again: pw,
			code: "K7QM-2XRD-9PBT-4VHN",
		});
	});
});
