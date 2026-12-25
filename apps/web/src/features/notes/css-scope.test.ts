// The stylesheets of Notes are loaded into the one window of the panel: every rule names something of Notes, so that no
// other app is restyled by an attribute it happens to use too.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const here = import.meta.dirname;
const OURS = /\.(notes-|nt\b|nt-|db\b|db-|nx-|term-|at-|th-)/;
/** Rules that name nothing of Notes on purpose: the values of the themes, and what predates this check. */
const ALLOWED =
	/^(:root|html\[data-theme="light"\]|\[data-radix-popper-content-wrapper\] \*|\.scrollbar-hide(::-webkit-scrollbar)?)$/;

it("has no rule for the whole app", () => {
	const loose: string[] = [];
	for (const file of readdirSync(here, { recursive: true }) as string[]) {
		if (!file.endsWith(".css")) continue;
		const css = readFileSync(join(here, file), "utf8").replace(
			/\/\*[\s\S]*?\*\//g,
			"",
		);
		for (const [, head] of css.matchAll(/([^{}]+)\{/g)) {
			const selector = (head as string).trim();
			if (/^(@|from$|to$|[\d.]+%)/.test(selector)) continue;
			for (const part of selector.split(/,(?![^()]*\))/)) {
				const one = part.trim();
				if (!OURS.test(one) && !ALLOWED.test(one))
					loose.push(`${file}: ${one}`);
			}
		}
	}
	expect(loose).toEqual([]);
});
