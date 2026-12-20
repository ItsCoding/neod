import type { ProcessRow } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { filterRows, formatCpu, scopeText, sortRows } from "./rows";

const row = (over: Partial<ProcessRow> & { pid: number }): ProcessRow => ({
	user: "root",
	name: "p",
	command: "/bin/p",
	cpuPct: 0,
	rssBytes: 0,
	scope: { kind: "host", name: "host" },
	...over,
});

describe("sortRows", () => {
	const rows = [
		row({ pid: 3, name: "b", cpuPct: 5 }),
		row({ pid: 1, name: "a", cpuPct: 5 }),
		row({ pid: 2, name: "c", cpuPct: 9 }),
	];

	it("sorts without touching the input, and ties go to the lower pid", () => {
		const before = rows.map((r) => r.pid);
		expect(
			sortRows(rows, { key: "cpu", dir: "desc" }).map((r) => r.pid),
		).toEqual([2, 1, 3]);
		expect(
			sortRows(rows, { key: "cpu", dir: "asc" }).map((r) => r.pid),
		).toEqual([1, 3, 2]);
		expect(rows.map((r) => r.pid)).toEqual(before);
	});

	it("sorts by name, user, where, memory and number", () => {
		expect(
			sortRows(rows, { key: "name", dir: "desc" }).map((r) => r.name),
		).toEqual(["c", "b", "a"]);
		const mixed = [
			row({
				pid: 1,
				user: "zed",
				rssBytes: 1,
				scope: { kind: "vm", name: "x" },
			}),
			row({
				pid: 2,
				user: "amy",
				rssBytes: 9,
				scope: { kind: "container", name: "y" },
			}),
		];
		expect(sortRows(mixed, { key: "user", dir: "asc" })[0]?.pid).toBe(2);
		expect(sortRows(mixed, { key: "mem", dir: "desc" })[0]?.pid).toBe(2);
		expect(sortRows(mixed, { key: "scope", dir: "asc" })[0]?.pid).toBe(2);
		expect(sortRows(mixed, { key: "pid", dir: "desc" })[0]?.pid).toBe(2);
	});
});

describe("filterRows", () => {
	const rows = [
		row({
			pid: 11,
			name: "nginx",
			command: "nginx: master",
			scope: { kind: "container", name: "web/proxy" },
		}),
		row({ pid: 12, name: "sshd", user: "user", command: "sshd: user [priv]" }),
	];

	it("needs every word, in any field, in any case", () => {
		expect(filterRows(rows, "NGINX").map((r) => r.pid)).toEqual([11]);
		expect(filterRows(rows, "proxy container").map((r) => r.pid)).toEqual([11]);
		expect(filterRows(rows, "user sshd").map((r) => r.pid)).toEqual([12]);
		expect(filterRows(rows, "12").map((r) => r.pid)).toEqual([12]);
		expect(filterRows(rows, "nginx sshd")).toEqual([]);
	});

	it("an empty or blank query keeps everything", () => {
		expect(filterRows(rows, "")).toBe(rows);
		expect(filterRows(rows, "   ")).toBe(rows);
	});

	it("a search with regex characters is plain text", () => {
		expect(filterRows(rows, "(.*")).toEqual([]);
		expect(filterRows(rows, "[priv]").map((r) => r.pid)).toEqual([12]);
	});
});

describe("text", () => {
	it("names where a process lives", () => {
		expect(scopeText(row({ pid: 1 }))).toBe("Host");
		expect(
			scopeText(row({ pid: 1, scope: { kind: "vm", name: "win11" } })),
		).toBe("Machine win11");
	});

	it("shows one decimal under 100% and whole numbers above", () => {
		expect(formatCpu(0)).toBe("0.0%");
		expect(formatCpu(12.25)).toBe("12.3%");
		expect(formatCpu(250.4)).toBe("250%");
	});
});
