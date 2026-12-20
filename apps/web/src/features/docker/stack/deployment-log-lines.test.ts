import { describe, expect, it } from "vitest";
import {
	findMatches,
	LINE_HEIGHT,
	levelOfLine,
	passesLevel,
	windowOf,
} from "./deployment-log-lines";

describe("levelOfLine", () => {
	it("reads error words anywhere in the line, whatever the case", () => {
		for (const line of [
			"Error response from daemon: port is already allocated",
			"error: could not read the compose file",
			'level=error msg="boom"',
			"FATAL: password authentication failed for user",
			"container web is unhealthy",
			"Container web  Error",
			"dependency failed to start: container db exited (1)",
			"pull access denied for private/image",
			"panic: runtime error",
			"connection refused",
		])
			expect(levelOfLine(line), line).toBe("error");
	});

	it("reads warnings, and an error word wins over a warning word", () => {
		for (const line of [
			'level=warning msg="the attribute `version` is obsolete"',
			"WARN: image uses a deprecated manifest",
			"warning: skipped 2 files",
		])
			expect(levelOfLine(line), line).toBe("warn");
		expect(levelOfLine("warning: build failed")).toBe("error");
	});

	it("calls everything else info, commands included", () => {
		for (const line of [
			"$ docker compose up -d --remove-orphans",
			"$ docker compose --error-format x",
			" Container web  Started",
			"web Pulled",
			"",
			"0 errored targets are fine",
		])
			expect(levelOfLine(line), line).toBe("info");
	});

	it("does not take part of a word for an error word", () => {
		expect(levelOfLine("terrorist-free zone: no errorless runs")).toBe("info");
		expect(levelOfLine("prefailed-mode off")).toBe("info");
	});
});

describe("passesLevel", () => {
	it("all shows everything, warnings and errors hides info, errors shows errors only", () => {
		expect(passesLevel("info", "all")).toBe(true);
		expect(passesLevel("info", "warn")).toBe(false);
		expect(passesLevel("warn", "warn")).toBe(true);
		expect(passesLevel("error", "warn")).toBe(true);
		expect(passesLevel("warn", "error")).toBe(false);
		expect(passesLevel("error", "error")).toBe(true);
	});
});

describe("findMatches", () => {
	const lines = ["Pulling web", "web Pulled", "db Started", "WEB started"];

	it("returns the indexes of the lines that contain the text, case-insensitively", () => {
		expect(findMatches(lines, "web")).toEqual([0, 1, 3]);
		expect(findMatches(lines, "STARTED")).toEqual([2, 3]);
	});

	it("an empty or blank-only search matches nothing; a text with regex characters is plain text", () => {
		expect(findMatches(lines, "")).toEqual([]);
		expect(findMatches(["a.b", "axb", "(x)"], "a.b")).toEqual([0]);
		expect(findMatches(["a.b", "axb", "(x)"], "(x)")).toEqual([2]);
		expect(findMatches(["[a-z]+"], "[a-z]+")).toEqual([0]);
	});

	it("is linear on a hostile line", () => {
		const long = `${"a".repeat(200_000)}b`;
		const start = performance.now();
		expect(findMatches([long], "aaaaab")).toEqual([0]);
		expect(performance.now() - start).toBeLessThan(500);
	});
});

describe("windowOf", () => {
	const view = 400;
	it("a short log is drawn whole", () => {
		expect(windowOf({ total: 10, scrollTop: 0, viewport: view })).toEqual({
			start: 0,
			end: 10,
		});
	});

	it("a long log draws the lines around the scroll position and a margin, not all of them", () => {
		const total = 100_000;
		const at = windowOf({
			total,
			scrollTop: 50_000 * LINE_HEIGHT,
			viewport: view,
		});
		expect(at.start).toBeLessThanOrEqual(50_000);
		expect(at.end).toBeGreaterThan(50_000 + Math.floor(view / LINE_HEIGHT));
		expect(at.end - at.start).toBeLessThan(200);
	});

	it("never goes past the ends, even when the scroll position is stale", () => {
		const total = 1000;
		const end = windowOf({ total, scrollTop: 10_000_000, viewport: view });
		expect(end.end).toBe(total);
		expect(end.start).toBeGreaterThan(0);
		expect(end.start).toBeLessThan(total);
		const top = windowOf({ total, scrollTop: -50, viewport: view });
		expect(top.start).toBe(0);
	});

	it("following draws the newest lines whatever the scroll position says", () => {
		const w = windowOf({
			total: 5000,
			scrollTop: 0,
			viewport: view,
			tail: true,
		});
		expect(w.end).toBe(5000);
		expect(w.start).toBeGreaterThan(4000);
	});

	it("an empty log has an empty window", () => {
		expect(windowOf({ total: 0, scrollTop: 0, viewport: view })).toEqual({
			start: 0,
			end: 0,
		});
	});
});
