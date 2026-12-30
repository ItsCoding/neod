import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { auditCategoryOf } from "@neo/shared";
import { expect, test } from "vitest";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

/** The text of a call from its opening bracket to the closing one. */
function callAt(text: string, open: number): string {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "(") depth++;
		else if (text[i] === ")" && --depth === 0) return text.slice(open, i + 1);
	}
	return text.slice(open);
}

/** The strings of a piece of code that read as the name of an action; one that is put together gives its beginning. */
const namesIn = (code: string): string[] =>
	[...code.matchAll(/["`]([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*)(\.?\$\{)?/g)]
		// a word without a dot is an action only where it stands alone; `x-${…}` says nothing about the name
		.filter((m) =>
			m[2]
				? m[2].startsWith(".")
				: m[1]?.includes(".") || code.trim() === `"${m[1]}"`,
		)
		.map((m) => m[1] as string);

/**
 * Every action the server's code writes: the `action:` of each `writeAudit(...)` and the first string of each `audit(ctx, ...)`.
 * A router that has an `audit` of its own puts a beginning in front of what it is given.
 */
function actions(): Map<string, string> {
	const found = new Map<string, string>();
	const files = readdirSync(root, { recursive: true, withFileTypes: true })
		.filter(
			(e) =>
				e.isFile() &&
				/\.ts$/.test(e.name) &&
				!/\.test\.ts$|\.gen\.ts$|test-support|test-harness/.test(e.name),
		)
		.map((e) => join(e.parentPath, e.name));
	for (const file of files) {
		const text = readFileSync(file, "utf8");
		const add = (name: string) => found.set(name, relative(root, file));
		const own = /action: `([a-z][a-z0-9.-]*)\.\$\{action\}/.exec(text)?.[1];
		for (const m of text.matchAll(/\bwriteAudit\(/g)) {
			const call = callAt(text, m.index + m[0].length - 1);
			const at = /\baction:/.exec(call)?.index;
			if (at === undefined) continue;
			// up to the next field of the entry
			const value = call.slice(at + 7).split(/,\s*(?:\w+[:,]|\.\.\.|\})/)[0];
			for (const name of namesIn(value as string)) add(name);
		}
		for (const m of text.matchAll(/(?<![\w.])audit\(\s*ctx,/g)) {
			const call = callAt(text, m.index + 5);
			const second = call.slice(call.indexOf(",") + 1, -1).split(/,\s/)[0];
			for (const name of namesIn(second as string))
				add(own ? `${own}.${name}` : name);
		}
	}
	return found;
}

test("every action the server writes has a category", () => {
	const all = actions();
	// the search still finds them
	expect(all.size).toBeGreaterThan(200);
	for (const known of [
		"login.failure",
		"box.reboot",
		"lan.graph.set",
		"backup.icloud.connect",
	])
		expect([...all.keys()]).toContain(known);
	expect(
		[...all]
			.filter(([name]) => auditCategoryOf(name) === "other")
			.map(([name, file]) => `${name} (${file})`),
	).toEqual([]);
});
