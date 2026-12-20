import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { expect } from "vitest";

/**
 * Compares `actual` with `__golden__/<name>`; `NEO_UPDATE_GOLDEN=1` rewrites the file (review the diff before
 * committing). A missing golden file fails: it is never created by a plain run.
 */
export function expectGolden(name: string, actual: string): void {
	const url = new URL(`./__golden__/${name}`, import.meta.url);
	if (process.env.NEO_UPDATE_GOLDEN === "1") {
		mkdirSync(dirname(url.pathname), { recursive: true });
		writeFileSync(url, actual);
		return;
	}
	let expected: string;
	try {
		expected = readFileSync(url, "utf8");
	} catch {
		throw new Error(
			`golden file ${name} is missing; run with NEO_UPDATE_GOLDEN=1 and review it`,
		);
	}
	expect(actual).toBe(expected);
}
