import { describe, expect, it } from "vitest";

/**
 * A scan of the sources for words the owner must not read (design rule 8), for a confirm label that names no object (rule 2) and for
 * dates formatted outside `lib/format` (rule 8: one date formatter). Test files are not scanned.
 */
const webSources = import.meta.glob(
	["../**/*.{ts,tsx}", "!../**/*.test.{ts,tsx}", "!../test/**"],
	{ query: "?raw", import: "default", eager: true },
) as Record<string, string>;

/** The strings shared by the web app and the server (`packages/shared`) are owner-facing too (the approval screen, the passkey help). */
const sharedSources = import.meta.glob(
	[
		"../../../../packages/shared/src/**/*.ts",
		"!../../../../packages/shared/src/**/*.test.ts",
	],
	{ query: "?raw", import: "default", eager: true },
) as Record<string, string>;

/** The source without its comments (a comment is not owner-facing). Good enough for these words: it does not parse strings. */
const withoutComments = (source: string) =>
	source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");

const files = Object.entries(webSources);
const sharedFiles = Object.entries(sharedSources);

/**
 * Display dates and times come from `lib/format`. These call forms format a date on their own. A number's `toLocaleString("en-US")`
 * is not a date and is not matched; a `toLocaleString` with a date or time option is, on a `new Date(..)` or on a variable, and
 * so is a clock built by hand from `getHours()` (it ignores the browser's 12/24 hour setting).
 * `snapshotStamp` builds a name (a snapshot is named after its time), the export stamp of a chat and the name of a dropped
 * screenshot are file names, not text the owner reads.
 */
const LOCAL_DATE_FORMATTING =
	/\.toLocale(Date|Time)String\(|\bIntl\.DateTimeFormat\(|new Date\([^()]*(\([^()]*\))?[^()]*\)\.toLocaleString\(|\.toLocaleString\([^)]*\b(dateStyle|timeStyle|hour|minute|weekday|month)\b|\.getHours\(\)/;
const DATE_NOT_DISPLAY = [
	"./format.ts",
	"../features/machines/detail/SnapshotDialogs.tsx",
	"../features/assistant/transcript.ts",
	"../features/drop/paste-stamp.ts",
];

describe("the copy of the sources", () => {
	it("scans the sources", () => {
		expect(files.length).toBeGreaterThan(500);
		expect(sharedFiles.length).toBeGreaterThan(20);
	});

	it('never says "NUC" in a string the owner reads', () => {
		const found = [...files, ...sharedFiles]
			.filter(([, source]) => /\bNUC\b/.test(withoutComments(source)))
			.map(([file]) => file);
		expect(found).toEqual([]);
	});

	it('has no bare "Delete" or "Remove" as a confirm label (a verb and its object: "Delete machine")', () => {
		const bare =
			/confirmLabel\s*[=:]\s*\{?\s*["'`](Delete|Remove|Delete it|Remove it|Delete forever)["'`]/;
		const found = files
			.filter(([, source]) => bare.test(source))
			.map(([file]) => file);
		expect(found).toEqual([]);
	});

	it("has no RemoveDialog left: ConfirmDialog does its work", () => {
		const found = files
			.filter(([, source]) => /\bRemoveDialog\b/.test(source))
			.map(([file]) => file);
		expect(found).toEqual([]);
	});

	it('never writes "VM" or "VMs" in a string the owner reads', () => {
		const vm = /["'`>][^"'`<>\n]*\bVMs?\b[^"'`<>\n]*["'`<]/;
		const found = files
			.filter(
				([file]) => !file.includes("fake-api") && !file.includes("fixtures"),
			)
			.filter(([, source]) => vm.test(withoutComments(source)))
			.map(([file]) => file);
		expect(found).toEqual([]);
	});

	it('never writes "KiB", "MiB" or "GiB" in a string the owner reads (sizes are decimal: formatBytes)', () => {
		const binary = /["'`>][^"'`<>\n]*\b(KiB|MiB|GiB)\b[^"'`<>\n]*["'`<]/;
		const found = files
			.filter(([, source]) => binary.test(withoutComments(source)))
			.map(([file]) => file);
		expect(found).toEqual([]);
	});

	it("the date scan catches the forms of a hand-made date and leaves numbers alone", () => {
		for (const bad of [
			"d.toLocaleString(undefined, { hour: '2-digit' })",
			"at.toLocaleString([], { dateStyle: 'medium' })",
			"new Date(ts).toLocaleString()",
			"`${two(d.getHours())}:00`",
			"x.toLocaleTimeString()",
		])
			expect(LOCAL_DATE_FORMATTING.test(bad), bad).toBe(true);
		for (const fine of [
			"count.toLocaleString()",
			'n.toLocaleString("en-US")',
			"n.toLocaleString(undefined, { maximumFractionDigits: 1 })",
		])
			expect(LOCAL_DATE_FORMATTING.test(fine), fine).toBe(false);
	});

	it("formats dates and times only through lib/format", () => {
		const found = files
			.filter(([file]) => !DATE_NOT_DISPLAY.includes(file))
			.filter(([, source]) =>
				LOCAL_DATE_FORMATTING.test(withoutComments(source)),
			)
			.map(([file]) => file);
		expect(found).toEqual([]);
		// Each exemption names a file that still exists and still needs it, so a moved helper does not leave a stale pass.
		for (const file of DATE_NOT_DISPLAY)
			expect(
				LOCAL_DATE_FORMATTING.test(withoutComments(webSources[file] ?? "")),
				file,
			).toBe(true);
	});
});
