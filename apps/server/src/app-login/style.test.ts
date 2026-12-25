import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { PAGE_STYLE, STYLE_SOURCE, TONES } from "./style.js";

// The one stylesheet of the sign-in pages: allowed by its hash, so it is one fixed text that loads nothing.

describe("the sign-in pages' stylesheet", () => {
	test("the policy's source is the hash of the stylesheet", () => {
		const hash = createHash("sha256")
			.update(PAGE_STYLE, "utf8")
			.digest("base64");
		expect(STYLE_SOURCE).toBe(`'sha256-${hash}'`);
	});

	test("loads nothing and cannot leave its element", () => {
		expect(PAGE_STYLE).not.toMatch(/url\(|@import|@font-face|image-set/i);
		expect(PAGE_STYLE).not.toContain("<");
	});

	test("is dark, and light where the browser prefers it", () => {
		const [dark, light] = PAGE_STYLE.split(
			"@media (prefers-color-scheme:light)",
		);
		expect(dark).toContain(`--bg:${TONES.bg.dark}`);
		expect(light).toContain(`--bg:${TONES.bg.light}`);
		// every tone has both
		for (const name of Object.keys(TONES)) {
			expect(dark).toContain(`--${name}:`);
			expect(light).toContain(`--${name}:`);
		}
	});
});
