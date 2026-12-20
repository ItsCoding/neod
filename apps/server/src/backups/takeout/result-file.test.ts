import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TakeoutSurvey } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readCapped, readSurvey, saveSurvey } from "./result-file.js";

// What the worker can leave in the folders it writes in is data from outside: never a link that redirects neo's writes, never a
// pipe that makes neo wait.

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-takeout-result-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const survey: TakeoutSurvey = {
	at: 1,
	parts: [],
	missing: [],
	unpacked: false,
	estimateBytes: null,
	skippedLinks: 0,
	capped: false,
	otherFiles: 0,
};

describe("readCapped", () => {
	it("reads a regular file, and nothing that is too big", async () => {
		writeFileSync(join(dir, "a"), "hello");
		expect(await readCapped(join(dir, "a"))).toBe("hello");
		expect(await readCapped(join(dir, "a"), 3)).toBeNull();
	});

	it("does not follow a link", async () => {
		writeFileSync(join(dir, "real"), "x");
		symlinkSync(join(dir, "real"), join(dir, "link"));
		expect(await readCapped(join(dir, "link"))).toBeNull();
	});

	it("refuses a pipe without waiting for a writer", async () => {
		execFileSync("mkfifo", [join(dir, "pipe")]);
		const started = Date.now();
		expect(await readCapped(join(dir, "pipe"))).toBeNull();
		expect(Date.now() - started).toBeLessThan(1000);
	});
});

describe("saveSurvey", () => {
	it("replaces the file and leaves no temporary file behind", async () => {
		await saveSurvey(dir, survey);
		await saveSurvey(dir, survey);
		expect(readdirSync(dir)).toEqual(["survey.json"]);
		expect((await readSurvey(dir))?.at).toBe(1);
	});

	it("does not write through a link that was put where the temporary file used to be", async () => {
		const target = join(dir, "victim");
		writeFileSync(target, "keep");
		const folder = join(dir, "state");
		mkdirSync(folder);
		for (const name of ["survey.json.tmp", "survey.json"])
			symlinkSync(target, join(folder, name));
		await saveSurvey(folder, survey);
		expect(readFileSync(target, "utf8")).toBe("keep");
		// the link at the final name was replaced by the new file, not written through
		expect(existsSync(join(folder, "survey.json"))).toBe(true);
		expect((await readSurvey(folder))?.at).toBe(1);
	});
});
