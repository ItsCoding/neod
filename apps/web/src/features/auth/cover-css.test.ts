import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the rule is pinned in the source.
const css = readFileSync(
	resolve(import.meta.dirname, "auth-screen.css"),
	"utf8",
);

describe("auth-screen.css", () => {
	it("hides the password fields that are not the cover's own while the cover is up", () => {
		expect(css).toMatch(
			/body:has\(\.auth-overlay\) input\[type="password"\]:not\(\.auth-overlay input\) \{\s*visibility: hidden;/,
		);
	});
});
