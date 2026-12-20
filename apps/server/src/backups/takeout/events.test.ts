import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	ApplyFilesResult,
	CloseResult,
	DuplicatesCheckResult,
	DuplicatesStackResult,
	DuplicatesUnstackResult,
	ImmichApplyResult,
	ImmichUndoResult,
	ImportResult,
	PlanRunResult,
	parseEvent,
	UndoFilesResult,
	type WorkerEvent,
} from "./events.js";

const fixture = (name: string) =>
	readFileSync(
		fileURLToPath(
			new URL(`../../../../../tests/takeout-worker/${name}`, import.meta.url),
		),
		"utf8",
	);

describe("the worker's events", () => {
	it("parses every line the worker's own tests wrote, one of each event", () => {
		const events = fixture("events.jsonl")
			.trim()
			.split("\n")
			.map((line) => parseEvent(line));
		expect(events.every((e) => e !== null)).toBe(true);
		expect((events as WorkerEvent[]).map((e) => e.event)).toEqual([
			"stage",
			"progress",
			"count",
			"refused",
			"warning",
			"log",
			"archive",
			"error",
			"done",
		]);
	});

	it("ignores a line over 64 KiB, a traceback, an unknown event and a bad shape", () => {
		const long = JSON.stringify({ event: "log", message: "x".repeat(70_000) });
		expect(parseEvent(long)).toBeNull();
		expect(parseEvent("Traceback (most recent call last):")).toBeNull();
		expect(parseEvent('{"event":"launch-missiles"}')).toBeNull();
		expect(parseEvent('{"event":"progress","done":-1}')).toBeNull();
		expect(parseEvent("{not json")).toBeNull();
	});

	it("reads a code or a reason it does not know as something unexpected", () => {
		expect(
			parseEvent('{"event":"error","code":"from_the_future","detail":""}'),
		).toMatchObject({ code: "internal" });
	});

	it("reads the result file of an import the worker's own test wrote", () => {
		const parsed = ImportResult.safeParse(
			JSON.parse(fixture("result-import.json")),
		);
		expect(parsed.success).toBe(true);
		expect(parsed.data?.counts.files).toBe(3);
	});

	it("reads every result file of the repair that the worker's own tests wrote, and refuses one with a key missing or an extra count that is not a count", () => {
		const read = (name: string) => JSON.parse(fixture(`result-${name}.json`));
		const results = [
			["plan", PlanRunResult],
			["apply-files", ApplyFilesResult],
			["undo-files", UndoFilesResult],
			["immich", ImmichApplyResult],
			["immich-undo", ImmichUndoResult],
			["close", CloseResult],
			["duplicates-check", DuplicatesCheckResult],
			["duplicates-stack", DuplicatesStackResult],
			["duplicates-unstack", DuplicatesUnstackResult],
		] as const;
		for (const [name, schema] of results) {
			expect(schema.safeParse(read(name)).success, name).toBe(true);
			const { seconds: _seconds, ...without } = read(name);
			expect(schema.safeParse(without).success, `${name} without seconds`).toBe(
				false,
			);
		}
		expect(
			ApplyFilesResult.safeParse({ ...read("apply-files"), skipped: { a: -1 } })
				.success,
		).toBe(false);
		expect(PlanRunResult.parse(read("plan")).rows).toBe(2);
		expect(ApplyFilesResult.parse(read("apply-files")).written).toBe(2);
		expect(DuplicatesStackResult.parse(read("duplicates-stack"))).toMatchObject(
			{
				groups: 1,
				stacked: 1,
				assets: 2,
			},
		);
		expect(CloseResult.parse(read("close")).closed).toBe(true);
		expect(
			DuplicatesStackResult.parse(read("duplicates-stack")).undecided,
		).toBe(0);
		expect(
			DuplicatesUnstackResult.parse(read("duplicates-unstack")).unknown,
		).toBe(0);
		// a count that is not a count and a flag that is not one are refused
		expect(
			DuplicatesStackResult.safeParse({
				...read("duplicates-stack"),
				stacked: -1,
			}).success,
		).toBe(false);
		expect(
			DuplicatesUnstackResult.safeParse({
				...read("duplicates-unstack"),
				journalDamaged: "no",
			}).success,
		).toBe(false);
	});
});
