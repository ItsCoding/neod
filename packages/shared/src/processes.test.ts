import { describe, expect, test } from "vitest";
import { HELPER_OPS, helperOpTimeoutMs } from "./helper.js";
import {
	PROC_COMMAND_CHARS,
	ProcessesInput,
	ProcessRow,
	ProcTopArgs,
	ProcTopResult,
} from "./processes.js";

const row = {
	pid: 1,
	user: "root",
	name: "systemd",
	command: "/sbin/init",
	cpuPct: 0.5,
	rssBytes: 1024,
	scope: { kind: "host", name: "host" },
};

describe("proc.top arguments", () => {
	test("accept both sort orders and a limit from 1 to 100", () => {
		for (const sort of ["cpu", "mem"] as const)
			for (const limit of [1, 50, 100])
				expect(ProcTopArgs.safeParse({ sort, limit }).success).toBe(true);
	});

	test.each([
		{ sort: "cpu", limit: 0 },
		{ sort: "cpu", limit: 101 },
		{ sort: "cpu", limit: 1.5 },
		{ sort: "cpu", limit: "10" },
		{ sort: "cpu", limit: -1 },
		{ sort: "pid", limit: 10 },
		{ sort: "cpu; rm -rf /", limit: 10 },
		{ sort: "cpu" },
		{ limit: 10 },
		{ sort: "cpu", limit: 10, extra: true },
		{ sort: "cpu", limit: 10, pid: 1 },
	])("refuse %j", (args) => {
		expect(ProcTopArgs.safeParse(args).success).toBe(false);
	});

	test("the operation is in the allow-list with its own timer", () => {
		expect(HELPER_OPS["proc.top"].args).toBe(ProcTopArgs);
		expect(helperOpTimeoutMs("proc.top")).toBe(10_000);
	});
});

describe("proc.top answer", () => {
	const answer = {
		sort: "cpu",
		sampledAt: 1,
		windowMs: 400,
		cpuCount: 4,
		memTotalBytes: 2 ** 33,
		totalProcesses: 1,
		truncated: false,
		processes: [row],
	};

	test("a well-formed answer parses", () => {
		expect(ProcTopResult.safeParse(answer).success).toBe(true);
	});

	test("a command of more than 200 characters is refused, 200 is fine", () => {
		expect(
			ProcessRow.safeParse({ ...row, command: "x".repeat(PROC_COMMAND_CHARS) })
				.success,
		).toBe(true);
		expect(
			ProcessRow.safeParse({
				...row,
				command: "x".repeat(PROC_COMMAND_CHARS + 1),
			}).success,
		).toBe(false);
	});

	test("more than 100 rows, a negative share or an unknown scope kind is refused", () => {
		expect(
			ProcTopResult.safeParse({
				...answer,
				processes: Array.from({ length: 101 }, () => row),
			}).success,
		).toBe(false);
		expect(ProcessRow.safeParse({ ...row, cpuPct: -1 }).success).toBe(false);
		expect(
			ProcessRow.safeParse({ ...row, scope: { kind: "pod", name: "x" } })
				.success,
		).toBe(false);
	});
});

describe("processes.live input", () => {
	test("the limit defaults to 100 and is bounded like the helper's", () => {
		expect(ProcessesInput.parse({ sort: "mem" })).toEqual({
			sort: "mem",
			limit: 100,
		});
		expect(ProcessesInput.safeParse({ sort: "mem", limit: 101 }).success).toBe(
			false,
		);
	});
});
