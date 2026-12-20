import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// jsdom does not apply stylesheets, so the width of the Settings tab is pinned in the source.
const css = readFileSync(
	resolve(import.meta.dirname, "../docker.css"),
	"utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

/** Every rule as [selector list, body]; rules nested in an @-block are found too. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
	(m) => [(m[1] as string).trim(), m[2] as string] as const,
);

describe("stack Settings tab width", () => {
	it("the .dkr-settings rule has no max-width", () => {
		const own = rules.find(([selector]) => selector === ".dkr-settings");
		expect(own, "a .dkr-settings rule").toBeDefined();
		expect(own?.[1]).toMatch(/flex-direction:\s*column/);
		expect(own?.[1]).not.toMatch(/max-width/);
	});

	it("no rule for .dkr-settings or its parts that span the tab limits the width", () => {
		const limited = rules
			.filter(([selector]) => /\.dkr-settings(?![\w-])/.test(selector))
			.filter(([, body]) => /max-width/.test(body))
			.map(([selector]) => selector);
		expect(limited).toEqual([]);
	});
});
