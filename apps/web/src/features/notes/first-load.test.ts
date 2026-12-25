// What the app loads before anyone opens Notes. The pages of machines, stacks and the home page use small parts of Notes;
// an import that brings more of it along makes every start heavier and moves Notes' styles in front of the app's own.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { expect, test } from "vitest";

const SRC = resolve(__dirname, "../..");

const isFile = (path: string) => existsSync(path) && statSync(path).isFile();

function resolved(from: string, spec: string): string | null {
	const base = spec.startsWith("@/")
		? resolve(SRC, spec.slice(2))
		: spec.startsWith(".")
			? resolve(dirname(from), spec)
			: null;
	if (!base) return null;
	const ends = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];
	return ends.map((end) => base + end).find(isFile) ?? null;
}

// `import x from "y"`, `import "y"`, `export … from "y"`; not `import type`, and not `import()`, which loads later.
const STATIC =
	/^(?:import|export)\s+(?!type\b)(?:[\w*{][^;'"]*?\bfrom\s+)?["']([^"']+)["']/gm;

/** Every file the entry reaches without a lazy `import()`, with the file that first asked for it. */
function firstLoad(entry: string): Map<string, string> {
	const seen = new Map([[entry, ""]]);
	for (const file of seen.keys()) {
		if (!/\.tsx?$/.test(file)) continue;
		for (const [, spec] of readFileSync(file, "utf8").matchAll(STATIC)) {
			const next = resolved(file, spec as string);
			if (next && !seen.has(next)) seen.set(next, file);
		}
	}
	return seen;
}

const reached = firstLoad(resolve(SRC, "main.tsx"));
const notes = [...reached.keys()]
	.map((file) => relative(resolve(SRC, "features/notes"), file))
	.filter((file) => !file.startsWith(".."));

test("the walk sees what the app starts with", () => {
	expect(notes).toContain("at-thing/NotesAtThing.tsx");
	expect(reached.has(resolve(SRC, "features/machines/pages.tsx"))).toBe(true);
});

test("the app starts without the Notes app and its database pages", () => {
	for (const heavy of ["NotesPage.tsx", "NotesApp.tsx", "db/DatabasePage.tsx"])
		expect(notes).not.toContain(heavy);
});

test("only the styles of the small parts are there from the start", () => {
	expect(notes.filter((file) => file.endsWith(".css")).sort()).toEqual([
		"at-thing/at-thing.css",
		"db/reminder-signs.css",
	]);
});
