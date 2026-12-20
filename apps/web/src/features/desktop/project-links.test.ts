import { describe, expect, it } from "vitest";
import { PROJECT_LINKS, parseVersion, projectLinks } from "./project-links";

describe("projectLinks (P-91)", () => {
	it("is empty while neod is not published: every row and Help item is hidden", () => {
		expect(PROJECT_LINKS).toEqual({
			repository: "",
			documentation: "",
			issues: "",
			releaseNotes: "",
		});
		expect(projectLinks()).toEqual([]);
	});

	it("lists the links that have an address, in the dialog's order", () => {
		expect(
			projectLinks({
				repository: "https://example.org/neo",
				documentation: "",
				issues: "https://example.org/neo/issues",
				releaseNotes: "",
			}).map((link) => [link.id, link.label]),
		).toEqual([
			["repository", "Repository"],
			["issues", "Report an issue"],
		]);
	});

	it("takes only https addresses", () => {
		expect(
			projectLinks({
				repository: "javascript:alert(1)",
				documentation: "http://example.org",
				issues: "  https://example.org/i  ",
				releaseNotes: "",
			}).map((link) => link.href),
		).toEqual(["https://example.org/i"]);
	});
});

describe("parseVersion", () => {
	it("reads a commit after a plus sign or as git describe writes it", () => {
		expect(parseVersion("1.2.0+3f9c2ab")).toEqual({
			version: "1.2.0",
			commit: "3f9c2ab",
		});
		expect(parseVersion("1.2.0-4-g3f9c2ab1")).toEqual({
			version: "1.2.0-4",
			commit: "3f9c2ab1",
		});
	});

	it("shows a plain version without a commit", () => {
		expect(parseVersion("0.0.1")).toEqual({ version: "0.0.1", commit: null });
	});
});
