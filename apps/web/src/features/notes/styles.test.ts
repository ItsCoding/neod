// The styles of Notes against the app's own. Which stylesheet the build puts first is not ours to say: a rule of Notes
// must win by its own strength, and must not reach what is not Notes.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test } from "vitest";

type Rule = {
	file: string;
	layered: boolean;
	selectors: string[];
	body: string;
};

/** The selectors of a list; a comma inside brackets (`:not(a, b)`) does not part them. */
const parts = (list: string) =>
	list
		.split(/,(?![^(]*\))/)
		.map((selector) => selector.replace(/\s+/g, " ").trim());

function rulesOf(file: string): Rule[] {
	const css = readFileSync(resolve(__dirname, file), "utf8").replace(
		/\/\*[\s\S]*?\*\//g,
		"",
	);
	const open: string[] = [];
	const rules: Rule[] = [];
	for (const [, text, brace] of css.matchAll(/([^{}]*)([{}])/g)) {
		if (brace === "{") {
			// A declaration in front of a nested rule is not part of its selector.
			open.push((text as string).split(";").pop()?.trim() ?? "");
			continue;
		}
		const selector = open.pop() ?? "";
		if (selector.startsWith("@") || !text?.trim()) continue;
		if (open.some((at) => at.startsWith("@keyframes"))) continue;
		rules.push({
			file,
			layered: open.some((at) => at.startsWith("@layer")),
			selectors: parts(selector),
			body: text,
		});
	}
	return rules;
}

const rules = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
	.filter((file) => file.endsWith(".css") && !file.endsWith("theme.css"))
	.flatMap(rulesOf);

// The desktop says `.wm-body * { user-select: text }` for everything in a window: one class is only as strong as that,
// and what a box says for itself does not reach what is in it.
test("what is not to be marked stays so in a window", () => {
	const weak: string[] = [];
	for (const rule of rules) {
		if (!/(?<![-\w])user-select:\s*none/.test(rule.body)) continue;
		for (const selector of rule.selectors) {
			const names = selector.match(/\.[\w-]+|\[[^\]]*\]/g) ?? [];
			const inside = selector.includes(" *");
			const covered =
				inside ||
				rule.selectors.some((other) => other.startsWith(`${selector} *`));
			if (names.length < 2 || !covered) weak.push(`${rule.file}: ${selector}`);
		}
	}
	expect(weak).toEqual([]);
});

// A stylesheet stays once it is loaded: a rule without a name of ours then styles the machines and the desktop too.
test("no rule of Notes reaches the rest of the app", () => {
	const ours =
		/\.(nt|db|notes|th)(?![a-z])|\.nx-frame\[data-app-frame="notes"\]/;
	// The colours of text are named by us alone; their swatches sit in menus outside the page.
	const alone = /^(:root|html\[data-theme="light"\]|\[data-text-(color|bg)\b)/;
	const wide: string[] = [];
	for (const rule of rules)
		for (const selector of rule.selectors) {
			if (ours.test(selector) || alone.test(selector)) continue;
			// In the base layer everything the app says wins over it.
			if (rule.layered || selector.startsWith(".scrollbar-hide")) continue;
			wide.push(`${rule.file}: ${selector}`);
		}
	expect(wide).toEqual([]);
});
