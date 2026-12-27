import { repoUrl } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { linkPage, NEUTRAL_PAGE, passwordPage } from "./pages.js";

describe("public Drop pages", () => {
	it("say that a file is still being uploaded, and offer to look again", () => {
		const page = linkPage("/l/x", {
			kind: "pending",
			title: "<film>.mp4",
			expiresAt: Date.UTC(2027, 0, 2, 12),
		});
		expect(page).toContain("&lt;film&gt;.mp4");
		expect(page).toContain("This file is still being uploaded.");
		expect(page).toContain('href="/l/x/again"');
		expect(page).toContain("2027-01-02");
		expect(page).not.toContain("/item/");
		expect(page).not.toContain("<script");
	});

	it("carry a Source link to the repository on every page (AGPL section 13), with no version", () => {
		const link = `<a href="${repoUrl()}" rel="noopener noreferrer">Source</a>`;
		expect(NEUTRAL_PAGE).toContain(link);
		expect(passwordPage("/l/x", false)).toContain(link);
	});
});
