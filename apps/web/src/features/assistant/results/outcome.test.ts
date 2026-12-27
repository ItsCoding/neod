import type { ToolResultView } from "@neo/shared";
import { describe, expect, it } from "vitest";
import type { ToolView } from "../tools";
import { cutNote, describeResult, duration, resultViewOf } from "./outcome";

const tool = (over: Partial<ToolView> = {}): ToolView => ({
	toolCallId: "t1",
	name: "stacks_list",
	state: "ok",
	input: {},
	output: {},
	errorText: null,
	title: null,
	...over,
});

const said = (name: string, view: ToolResultView, input: unknown = {}) =>
	describeResult(tool({ name, input }), view);

describe("the view of a stored call", () => {
	const view = { kind: "log", lines: ["a"] };

	it("is read from a finished call, and from nothing else", () => {
		expect(resultViewOf(tool({ output: { text: "a", view } }))).toEqual(view);
		for (const state of ["failed", "denied", "stopped", "running"] as const)
			expect(resultViewOf(tool({ state, output: { view } }))).toBeNull();
	});

	it("checks an output once, however often the thread is drawn", () => {
		const output = { text: "a", view };
		const first = resultViewOf(tool({ output }));
		expect(resultViewOf(tool({ output }))).toBe(first);
	});

	it("is none for an old call, and for one that does not fit the shape", () => {
		expect(resultViewOf(tool({ output: { text: "a" } }))).toBeNull();
		expect(resultViewOf(tool({ output: "a" }))).toBeNull();
		expect(
			resultViewOf(tool({ output: { view: { kind: "log", lines: "a" } } })),
		).toBeNull();
		expect(
			resultViewOf(tool({ output: { view: { kind: "brand-new" } } })),
		).toBeNull();
	});
});

describe("how long a call ran", () => {
	it("is said in seconds, and in minutes above one", () => {
		expect(duration(12)).toBe("0.1 s");
		expect(duration(180)).toBe("0.2 s");
		expect(duration(4_130)).toBe("4.1 s");
		expect(duration(6_000)).toBe("6 s");
		expect(duration(41_300)).toBe("41 s");
		expect(duration(200_000)).toBe("3 min 20 s");
		expect(duration(120_000)).toBe("2 min");
	});
});

describe("what a closed line says", () => {
	it("says how a command ended", () => {
		const command = (over: object) =>
			said("host_shell", {
				kind: "command",
				end: "exit",
				out: [],
				err: [],
				...over,
			} as ToolResultView);
		expect(command({ exit: 0 })).toMatchObject({
			outcome: "done",
			failed: false,
			opens: false,
		});
		expect(command({ exit: 7 })).toMatchObject({
			outcome: "failed with code 7",
			failed: true,
			opens: true,
		});
		expect(command({ end: "timeout" }).outcome).toBe("ran out of time");
		expect(command({ end: "stopped" }).outcome).toBe("stopped");
		expect(command({ end: "running" }).outcome).toBe("was still running");
		expect(command({ end: "flooded" }).outcome).toBe("printed too much");
		// a command that was ended by a signal left no code: not a success, and no failure it can be said to be
		expect(command({ exit: null })).toMatchObject({
			outcome: "ended, no exit code",
			failed: false,
		});
	});

	it("says how many lines of a log are errors, of the lines it has", () => {
		const log = (lines: string[], cut?: number) =>
			said("stack_logs", {
				kind: "log",
				lines,
				...(cut !== undefined && { cut: { lines: cut } }),
			}).outcome;
		expect(log(["web | INFO up", "web | ERROR no", "web | WARN slow"])).toBe(
			"1 error in 3 lines",
		);
		// of the lines left out nothing is known: the count is of the newest ones
		expect(log(["ERROR a", "level=fatal b"], 198)).toBe(
			"2 errors in the last 2 lines",
		);
	});

	it("counts the lines of logs and of a file read, those left out too", () => {
		expect(
			said("stack_logs", {
				kind: "log",
				lines: ["a", "b"],
				cut: { lines: 198 },
			}).outcome,
		).toBe("200 lines");
		expect(
			said(
				"files_read",
				{ kind: "read", lines: [{ no: 1, text: "a" }] },
				{ path: "web/compose.yaml" },
			).outcome,
		).toBe("1 line of compose.yaml");
	});

	it("says what a change did to a file, and opens it", () => {
		const change = (added: number, removed: number) =>
			said("files_edit", {
				kind: "change",
				path: "tracker/compose.yaml",
				added,
				removed,
				lines: [],
			});
		expect(change(2, 2)).toMatchObject({
			outcome: "2 lines changed in compose.yaml",
			opens: true,
		});
		expect(change(3, 0).outcome).toBe("3 lines added to compose.yaml");
		expect(change(0, 1).outcome).toBe("1 line removed from compose.yaml");
		expect(change(0, 0).outcome).toBe("no lines changed in compose.yaml");
	});

	it("counts what a search found", () => {
		expect(
			said("web_search", {
				kind: "web",
				hits: [{ title: "a", site: "b" }],
			}).outcome,
		).toBe("1 result");
		expect(
			said("files_grep", {
				kind: "find",
				hits: [
					{ file: "a", line: 1, text: "x" },
					{ file: "a", line: 2, text: "x", around: true },
					{ file: "b", line: 4, text: "x" },
				],
			}).outcome,
		).toBe("2 places in 2 files");
		// the files of the places that are left out are not known
		expect(
			said("files_grep", {
				kind: "find",
				hits: [{ file: "a", line: 1, text: "x" }],
				cut: { lines: 40 },
			}).outcome,
		).toBe("41 places");
		expect(
			said("notes_search", {
				kind: "find",
				hits: [{ file: "a", text: "" }],
				cut: { lines: 2 },
			}).outcome,
		).toBe("3 notes");
		expect(
			said("memory_search", { kind: "find", hits: [{ text: "a" }] }).outcome,
		).toBe("1 entry");
	});

	it("says of a list how many there are, and what is wrong with them, by its own columns", () => {
		const list = (columns: string[], rows: string[][], cut?: number) =>
			({
				kind: "list",
				columns,
				rows,
				...(cut !== undefined && { cut: { lines: cut } }),
			}) as ToolResultView;
		const stacks = list(
			["Name", "State", "Containers", "Note"],
			[
				["tracker", "crashloop", "1/1", ""],
				["whoami", "stopped", "0/1", ""],
				["paperless", "running", "3/3", ""],
			],
		);
		expect(said("stacks_list", stacks).outcome).toBe(
			"3 stacks, 1 keeps restarting",
		);
		expect(
			said(
				"stacks_list",
				list(
					["Name", "State"],
					[
						["a", "running (unhealthy)"],
						["b", "running"],
					],
				),
			).outcome,
		).toBe("1 of 2 stacks unhealthy");
		expect(
			said(
				"machines_list",
				list(
					["Name", "State"],
					[
						["a", "running"],
						["b", "shut off"],
					],
				),
			).outcome,
		).toBe("1 of 2 machines run");
		expect(
			said(
				"containers_list",
				list(
					["Name", "State", "Note"],
					[
						["a", "restarting", ""],
						["b", "restarting", ""],
						["c", "running", "unhealthy"],
					],
				),
			).outcome,
		).toBe("1 of 3 containers run, 2 keep restarting, 1 unhealthy");
		// what is left out is not known to be anything: only the number is said
		expect(
			said("containers_list", list(["Name", "State"], [["a", "stopped"]], 9))
				.outcome,
		).toBe("10 containers");
		// a name that says "restarting" is no state
		expect(
			said("files_list", list(["Name"], [["restarting"], ["b"]])).outcome,
		).toBe("2 entries");
	});

	it("says where a job stands", () => {
		const job = (over: object) =>
			said("stack_deploy", {
				kind: "job",
				state: "running",
				steps: [],
				...over,
			} as ToolResultView);
		const steps = [
			{ label: "a", state: "done" },
			{ label: "b", state: "running" },
			{ label: "c", state: "pending" },
			{ label: "d", state: "pending" },
		];
		expect(job({ steps }).outcome).toBe("running, step 2 of 4");
		expect(job({}).outcome).toBe("running");
		expect(job({ state: "done", ms: 41_000 }).outcome).toBe("done in 41 s");
		expect(job({ state: "done" }).outcome).toBe("done");
		expect(
			job({ state: "done", ms: 41_000, warnings: ["Stack web is partial."] }),
		).toMatchObject({ outcome: "done in 41 s, with a warning", opens: true });
		expect(job({ state: "failed" })).toMatchObject({
			outcome: "failed",
			failed: true,
			opens: true,
		});
		// with an id the card follows the job; without one it can only say what it saw
		expect(job({ state: "waiting", id: "abc" }).outcome).toBe(
			"waiting to start",
		);
		expect(job({ state: "waiting", id: undefined }).outcome).toBe(
			"was waiting to start",
		);
		expect(job({ state: "approval" }).outcome).toBe("was waiting for approval");
		expect(job({ state: "stopped" }).outcome).toBe("stopped");
	});

	it("says the first value of a result of names and values, cut", () => {
		expect(
			said("host_status", {
				kind: "pairs",
				pairs: [
					{ name: "Services", pairs: [] },
					{ name: "State", value: "x".repeat(120) },
				],
			}).outcome,
		).toBe(`${"x".repeat(89)}…`);
	});

	it("says the counts of the backups, and of the disks how many there are", () => {
		expect(
			said("backups_status", {
				kind: "pairs",
				pairs: [
					{ name: "Protected", value: "11" },
					{ name: "Never backed up", value: "1" },
					{ name: "Waiting for an Apple sign-in", value: "2" },
					{ name: "Newest backups", value: "No backups." },
				],
			}).outcome,
		).toBe("11 protected, 1 never backed up, 2 waiting for an Apple sign-in");
		expect(
			said("disk_usage", {
				kind: "pairs",
				pairs: [
					{ name: "/", pairs: [{ name: "Used", value: "1" }] },
					{ name: "/mnt", pairs: [{ name: "Used", value: "2" }] },
				],
			}).outcome,
		).toBe("2 file systems");
	});
});

describe("what a view leaves out", () => {
	it("says how many lines, older ones for commands and logs", () => {
		expect(cutNote({ kind: "log", lines: [], cut: { lines: 196 } })).toBe(
			"196 older lines are not shown here.",
		);
		expect(
			cutNote({
				kind: "read",
				lines: [],
				cut: { lines: 1, chars: 318_000 },
			}),
		).toBe("1 more line (318,000 characters) is not shown here.");
		expect(
			cutNote({ kind: "list", columns: [], rows: [], cut: { lines: 3 } }),
		).toBe("3 more rows are not shown here.");
		expect(cutNote({ kind: "log", lines: [], cut: { chars: 12 } })).toBe(
			"12 characters are not shown here.",
		);
		expect(cutNote({ kind: "log", lines: [] })).toBeNull();
	});
});
