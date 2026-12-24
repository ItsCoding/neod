import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { matchPage } from "@/pages";
import { LEGACY_ADDRESSES } from "./sections";

// Every address of Settings that the web app or the server writes down, read from the sources: a link that names a page that
// moved still works (the old address redirects), so no other test notices it.
const REPO = resolve(import.meta.dirname, "../../../../..");
const ROOTS = ["apps/web/src", "apps/server/src", "packages/shared/src"];
/** The page tables and the list of old addresses name the old addresses on purpose. */
const TABLES = new Set([
	"apps/web/src/features/settings/pages.tsx",
	"apps/web/src/features/settings/sections.ts",
	"apps/web/src/features/disk/pages.tsx",
	"apps/web/src/features/backups/pages.tsx",
]);
const OLD = new Set([
	...LEGACY_ADDRESSES.map((a) => a.from),
	"/settings/connectivity",
	"/settings/storage",
	"/settings/backups",
]);
const QUOTED = /(["'`])(\/settings\/[^"'`\s]*)\1/g;
const COMMENT = /^\s*(\/\/|\/\*|\*)/;

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return entry.name === "test" ? [] : sources(path);
		return /\.tsx?$/.test(entry.name) &&
			!/(\.test\.|fixtures|test-utils)/.test(entry.name)
			? [path]
			: [];
	});
}

const links = ROOTS.flatMap((root) => sources(join(REPO, root))).flatMap(
	(path) => {
		const file = relative(REPO, path);
		if (TABLES.has(file)) return [];
		return readFileSync(path, "utf8")
			.split("\n")
			.filter((line) => !COMMENT.test(line))
			.flatMap((line) =>
				[...line.matchAll(QUOTED)].map((m) => ({
					file,
					href: (m[2] as string).replace(/\$\{[^}]*\}/g, "x"),
				})),
			);
	},
);

describe("the links to Settings in the code", () => {
	it("are found (the test reads the sources)", () => {
		expect(links.length).toBeGreaterThan(30);
		expect(links.some((l) => l.file.startsWith("apps/server/"))).toBe(true);
	});

	it("name a page of today, never an old address", () => {
		const wrong = links.filter(({ href }) => {
			const path = href.split(/[?#]/)[0] as string;
			return OLD.has(path) || matchPage(path) === null;
		});
		expect(wrong).toEqual([]);
	});
});
