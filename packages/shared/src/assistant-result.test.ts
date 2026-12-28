import { describe, expect, it } from "vitest";
import {
	capResultView,
	jobViewState,
	RESULT_CAPS,
	ToolResultView,
} from "./assistant-result.js";

const total = (value: unknown): number => {
	if (typeof value === "string") return value.length;
	if (Array.isArray(value))
		return value.reduce<number>((sum, item) => sum + total(item), 0);
	if (typeof value === "object" && value !== null)
		return Object.values(value).reduce<number>(
			(sum, item) => sum + total(item),
			0,
		);
	return 0;
};

describe("capResultView", () => {
	it("leaves a small view as it is", () => {
		const view: ToolResultView = { kind: "log", lines: ["a", "b"] };
		expect(capResultView(view)).toEqual(view);
	});

	it("cuts a long line and says how many characters are left out", () => {
		const view = capResultView({
			kind: "log",
			lines: ["x".repeat(RESULT_CAPS.string + 500)],
		});
		expect(view.kind === "log" && view.lines[0]).toHaveLength(
			RESULT_CAPS.string,
		);
		expect(view.cut).toEqual({ chars: 500 });
		expect(ToolResultView.safeParse(view).success).toBe(true);
	});

	it("keeps the newest lines of a log and of a command", () => {
		const lines = Array.from({ length: 900 }, (_, i) => `line ${i}`);
		const log = capResultView({ kind: "log", lines });
		expect(log.kind === "log" && log.lines.at(-1)).toBe("line 899");
		expect(log.kind === "log" && log.lines).toHaveLength(RESULT_CAPS.lines);
		expect(log.cut?.lines).toBe(900 - RESULT_CAPS.lines);
		const command = capResultView({
			kind: "command",
			end: "exit",
			out: lines,
			err: ["e"],
		});
		expect(command.kind === "command" && command.out.at(-1)).toBe("line 899");
		expect(command.kind === "command" && command.err).toEqual(["e"]);
		expect(ToolResultView.safeParse(command).success).toBe(true);
	});

	it("keeps the first rows of a list", () => {
		const rows = Array.from({ length: 500 }, (_, i) => [`m${i}`, "running"]);
		const view = capResultView({
			kind: "list",
			columns: ["Name", "State"],
			rows,
		});
		expect(view.kind === "list" && view.rows[0]).toEqual(["m0", "running"]);
		expect(view.kind === "list" && view.rows).toHaveLength(RESULT_CAPS.rows);
		expect(view.cut?.lines).toBe(500 - RESULT_CAPS.rows);
	});

	it("holds the whole view within one budget", () => {
		const lines = Array.from({ length: 400 }, () => "y".repeat(1000));
		for (const view of [
			capResultView({ kind: "log", lines }),
			capResultView({ kind: "command", end: "exit", out: lines, err: lines }),
			capResultView({
				kind: "change",
				added: 400,
				removed: 0,
				lines: lines.map((text, no) => ({ type: "add" as const, no, text })),
			}),
			capResultView({
				kind: "pairs",
				pairs: [{ name: "all", pairs: lines.map((value) => ({ value })) }],
			}),
		]) {
			expect(total(view)).toBeLessThanOrEqual(RESULT_CAPS.total + 1_000);
			expect(view.cut?.lines).toBeGreaterThan(0);
			expect(ToolResultView.safeParse(view).success).toBe(true);
		}
	});

	it("counts the notes it leaves out", () => {
		const view = capResultView({
			kind: "log",
			lines: [],
			notes: Array.from({ length: 25 }, (_, i) => `note ${i}`),
		});
		expect(view.notes).toHaveLength(20);
		expect(view.cut).toEqual({ lines: 5 });
	});

	it("counts what holds the values, so that many empty ones do not add up to much", () => {
		const empty = Array.from({ length: 200 }, () => ({
			pairs: Array.from({ length: 200 }, () => ({ value: "" })),
		}));
		const view = capResultView({ kind: "pairs", pairs: empty });
		expect(JSON.stringify(view).length).toBeLessThan(100_000);
		expect(view.cut?.lines).toBeGreaterThan(0);
	});

	it("cleans each string it keeps before it cuts it, and no others", () => {
		const seen: string[] = [];
		const view = capResultView(
			{
				kind: "log",
				lines: ["x".repeat(3000), ...Array.from({ length: 500 }, () => "y")],
			},
			(value) => {
				seen.push(value);
				return value.replaceAll("x", "z");
			},
		);
		// the newest 400: the long line is not among them, so it was never looked at
		expect(seen).toHaveLength(400);
		expect(view.kind === "log" && view.lines).toHaveLength(400);
	});

	it("flattens pairs nested deeper than the page shows", () => {
		const view = capResultView({
			kind: "pairs",
			pairs: [
				{
					name: "a",
					pairs: [
						{ name: "b", pairs: [{ name: "c", pairs: [{ value: "d" }] }] },
					],
				},
			],
		});
		expect(ToolResultView.safeParse(view).success).toBe(true);
		expect(view.cut?.lines).toBeGreaterThan(0);
	});
});

describe("jobViewState", () => {
	it("names what a job does now, a deploy that waits for the owner apart from one that waits to start", () => {
		const state = (name: string, result: object | null = null) =>
			jobViewState({ state: name, result } as Parameters<
				typeof jobViewState
			>[0]);
		expect(
			[
				"queued",
				"running",
				"succeeded",
				"failed",
				"interrupted",
				"cancelled",
			].map((name) => state(name)),
		).toEqual(["waiting", "running", "done", "failed", "failed", "stopped"]);
		expect(state("succeeded", { result: "needs-approval" })).toBe("approval");
	});
});
