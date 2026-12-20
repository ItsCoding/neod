import { repoUrl } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { NEUTRAL_PAGE, passwordPage } from "./pages.js";

describe("public Drop pages", () => {
	it("carry a Source link to the repository on every page (AGPL section 13), with no version", () => {
		const link = `<a href="${repoUrl()}" rel="noopener noreferrer">Source</a>`;
		expect(NEUTRAL_PAGE).toContain(link);
		expect(passwordPage("/l/x", false)).toContain(link);
	});
});
