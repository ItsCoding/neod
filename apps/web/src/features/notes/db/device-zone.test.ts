// Days and times of a database are the server's. A new line that asks the device for its zone, or writes a date without
// saying in which zone, fails here.
import { describe, expect, it } from "vitest";

const sources = import.meta.glob<string>(
	["./**/*.{ts,tsx}", "!./**/*.test.{ts,tsx}", "!./fake-db-api.ts"],
	{ query: "?raw", import: "default", eager: true },
);

/** The date editor asks for the device's zone once, to say that it is another one than the server's. */
const COMPARES = "./CellEditor.tsx";

/** What answers in the device's zone whatever it is given. */
const DEVICE_ONLY =
	/\b(toDateString|toTimeString|toLocaleDateString|toLocaleTimeString|getTimezoneOffset)\b|\.(get|set)(FullYear|Month|Date|Day|Hours|Minutes)\(|new Date\([^()]*\)\.toLocaleString|DateTimeFormat\(\s*(undefined|"[^"]*")?\s*\)|new Date\(`[^`]*T\d\d:\d\d(:\d\d)?`\)|new Date\([^()`]+,[^()]+,[^()]*\)/;

/** Functions that fall back to the device's zone, with the number of arguments at which the zone is one of them. */
const NEEDS_ZONE: Record<string, number> = {
	formatDate: 2,
	formatTime: 2,
	formatDateTime: 2,
	formatShortDate: 2,
	formatShortDateTime: 2,
	formatWeekdayTime: 2,
	formatWeekdayDate: 2,
	calendarDay: 2,
	zoneParts: 2,
	versionWhen: 3,
	versionWhenInText: 3,
};

/** How many arguments the call that opens just before `from` has. */
function argumentsAt(code: string, from: number): number {
	let depth = 1;
	let count = 0;
	let filled = false;
	for (let i = from; i < code.length; i++) {
		const c = code[i] as string;
		if ("([{".includes(c)) depth++;
		else if (")]}".includes(c)) depth--;
		if (depth === 0) break;
		if (c === "," && depth === 1) {
			if (filled) count++;
			filled = false;
		} else if (!/\s/.test(c)) filled = true;
	}
	return filled ? count + 1 : count;
}

/** The lines of a file that would use the device's zone. */
function found(file: string, source: string): string[] {
	// Comments may name what is not to be used.
	const code = source.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, "$1");
	const hits: string[] = [];
	for (const line of code.split("\n"))
		if (DEVICE_ONLY.test(line)) hits.push(line.trim());
	for (const [name, needed] of Object.entries(NEEDS_ZONE)) {
		const call = new RegExp(`(?<![\\w.])${name}\\(`, "g");
		for (const match of code.matchAll(call))
			if (argumentsAt(code, match.index + match[0].length) < needed)
				hits.push(`${name} without a zone`);
	}
	const asks = code.match(/\bdeviceTimeZone\b/g)?.length ?? 0;
	// The import and the one comparison.
	if (asks > (file === COMPARES ? 2 : 0)) hits.push("deviceTimeZone");
	return hits;
}

describe("the zone of the device", () => {
	it("is found where it is used", () => {
		for (const line of [
			"const zone = deviceTimeZone();",
			"formatTime(at)",
			"formatShortDate(new Date(day))",
			"versionWhen(change.at, now)",
			"new Date(y, m - 1, 1)",
			"new Date(`${day}T12:00:00`)",
			"date.getHours()",
			"Intl.DateTimeFormat().resolvedOptions()",
		])
			expect(found("./x.ts", line), line).not.toEqual([]);
		for (const line of [
			"formatTime(at, timeZone)",
			"new Date(`${day}T12:00:00Z`)",
			"new Date(Date.UTC(y, m, 1))",
			"count.toLocaleString('en-GB')",
		])
			expect(found("./x.ts", line), line).toEqual([]);
	});

	it("is used by no file of a database", () => {
		expect(Object.keys(sources).length).toBeGreaterThan(30);
		const hits = Object.entries(sources).flatMap(([file, source]) =>
			found(file, source).map((what) => `${file}: ${what}`),
		);
		expect(hits).toEqual([]);
	});
});
