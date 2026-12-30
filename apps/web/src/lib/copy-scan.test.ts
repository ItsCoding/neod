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

/** The server writes few dates the owner reads; where it does, it is in the owner's form too (`utc-words`). */
const serverSources = import.meta.glob(
	[
		"../../../server/src/**/*.ts",
		"!../../../server/src/**/*.test.ts",
		// a generated copy of files that are scanned
		"!../../../server/src/**/bundle.gen.ts",
	],
	{ query: "?raw", import: "default", eager: true },
) as Record<string, string>;

const files = Object.entries(webSources);
const sharedFiles = Object.entries(sharedSources);

/**
 * Display dates and times come from `lib/format`, which writes them as the owner chose. These forms format a date on their
 * own. A number's `toLocaleString("en-US")` is not a date and is not matched; a `toLocaleString` with a date or time option
 * is, on a `new Date(..)` or on a variable, and so is a clock built by hand from `getHours()`, and a list of month names.
 */
const LOCAL_DATE_FORMATTING =
	/\.toLocale(Date|Time)String\(|\bIntl\.DateTimeFormat\(|new Date\([^()]*(\([^()]*\))?[^()]*\)\.toLocaleString\(|\.toLocaleString\([^)]*\b(dateStyle|timeStyle|hour|minute|weekday|month)\b|\.getHours\(\)|\bJan(uary)?\b["'\s,]+Feb|\.toISOString\(\)(\s*\.replace\([^)]*\))*\s*\.slice\(/;

/** The files that may, and why. A new one is no reason to add a line: use `lib/format`, or `utc-words` on the server. */
const DATE_EXEMPT: Record<string, string> = {
	// web
	"./format.ts": "the one place",
	"../features/machines/detail/SnapshotDialogs.tsx": "a name: a snapshot",
	"../features/machines/detail/MakeImageDialog.tsx": "a name: an image",
	"../features/settings/logs/times.ts": "a date field, and names of files",
	"../features/assistant/transcript.ts": "a file: a chat's export",
	"../features/drop/paste-stamp.ts": "a name: a dropped screenshot",
	"../features/notes/editor/date-chip.ts":
		"the words of Automatic and of stored titles; other forms go to format",
	"../features/notes/db/MiniMonth.tsx":
		"the month heading, and the words of Automatic",
	"../features/memory/map/model.ts": "a month and its year, no date",
	"../features/memory/map/engine.ts": "a month as a key",
	"../features/memory/map/fixtures.ts": "a month as a key",
	"../features/diskuse/format.ts": "reckons with a day",
	"../features/notes/db/views/calendar-model.ts": "reckons with a day",
	// shared
	"../../../../packages/shared/src/utc-words.ts": "the server's one place",
	"../../../../packages/shared/src/notes-db-reminder.ts":
		"the reminder message, which is sent; the panel passes its own words",
	"../../../../packages/shared/src/host-settings.ts":
		"asks whether a zone can be reckoned with",
	"../../../../packages/shared/src/notes-db-zone.ts": "reckons with a zone",
	"../../../../packages/shared/src/notes-versions.ts": "reckons with a zone",
	"../../../../packages/shared/src/memory-timeline.ts": "reckons with a zone",
	"../../../../packages/shared/src/notes-db-todo.ts": "reckons with a day",
	"../../../../packages/shared/src/memory-told.ts": "read by the model",
	// server: zones and reckoning
	"../../../server/src/memory/pages/curator.ts": "a zone's name",
	"../../../server/src/memory/activity/attention.ts": "a weekday alone",
	"../../../server/src/notes/version-copies.ts": "names of copied files",
	"../../../server/src/hostops/audit-reader.ts": "the name of a file",
	"../../../server/src/backups/time.ts": "reckons with a zone",
	"../../../server/src/backups/icloud/wiring.ts": "reckons with a day",
	"../../../server/src/activity/procs/mock-seed.ts": "made-up data",
	"../../../server/src/diskuse/days.ts": "reckons with a day",
	"../../../server/src/memory/running/status.ts": "reckons with a day",
	"../../../server/src/memory/pages/map.ts": "a month as a key",
	// server: logs, stored data and what a model reads
	"../../../server/src/jobs/kinds/vuln-db-update.ts": "a job's log",
	"../../../server/src/jobs/kinds/vuln-scan.ts": "a job's log",
	"../../../server/src/jobs/kinds/iso-download.ts": "stored with the image",
	"../../../server/src/routers/iso.ts":
		"a day the panel writes in its own words, and a name: an image",
	"../../../server/src/netflows/seen.ts": "stored with the destination",
	"../../../server/src/assistant/prompt.ts": "read by the model",
	"../../../server/src/assistant/tools/disk.ts": "read by the model",
	"../../../server/src/assistant/tools/docker.ts": "read by the model",
	"../../../server/src/assistant/tools/files.ts": "read by the model",
	"../../../server/src/memory/tools.ts": "read by the model",
	"../../../server/src/memory/sort/run.ts": "read by the model",
	"../../../server/src/helper/system-move.ts":
		"the root helper's own sentences: it does not know the owner's form",
	// server: what goes to other systems
	"../../../server/src/notify/service.ts": "mail and push",
	"../../../server/src/statelock/recovery.ts": "the recovery document",
	"../../../server/src/updates/feed.ts": "a protocol's timestamp",
	"../../../server/src/claude-view/mod/hooks/memory/tools.ts":
		"runs on another computer",
	"../../../server/src/claude-view/mod/hooks/memory/state.ts":
		"runs on another computer",
	"../../../server/src/claude-view/mod/hooks/memory/memory-told.ts":
		"runs on another computer: read by the model",
	"../../../server/src/claude-view/mod/hooks/memory/notes.ts": "a zone's name",
};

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
			"new Date(ms).toISOString().slice(0, 10)",
			"at.toISOString().slice(11, 16)",
			'new Date(at)\n\t.toISOString()\n\t.replace("T", " ")\n\t.slice(0, 16)',
		])
			expect(LOCAL_DATE_FORMATTING.test(bad), bad).toBe(true);
		for (const bad of [
			'const MONTHS = ["January",\n\t"February"]',
			'"Jan Feb Mar".split(" ")',
		])
			expect(LOCAL_DATE_FORMATTING.test(bad), bad).toBe(true);
		for (const fine of [
			"new Date(ms).toISOString()",
			"count.toLocaleString()",
			'n.toLocaleString("en-US")',
			"n.toLocaleString(undefined, { maximumFractionDigits: 1 })",
		])
			expect(LOCAL_DATE_FORMATTING.test(fine), fine).toBe(false);
	});

	it("formats dates and times only through lib/format", () => {
		const all = { ...webSources, ...sharedSources, ...serverSources };
		expect(Object.keys(serverSources).length).toBeGreaterThan(300);
		const found = Object.entries(all)
			.filter(([file]) => !(file in DATE_EXEMPT))
			.filter(([, source]) =>
				LOCAL_DATE_FORMATTING.test(withoutComments(source)),
			)
			.map(([file]) => file);
		expect(found).toEqual([]);
		// Each exemption names a file that still exists and still needs it, so a moved helper does not leave a stale pass.
		for (const file of Object.keys(DATE_EXEMPT))
			expect(
				LOCAL_DATE_FORMATTING.test(withoutComments(all[file] ?? "")),
				file,
			).toBe(true);
	});
});
