import type { PatchHunk } from "@neo/server";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { changedSpan, DIFF_FOLD_LINES, diffRows, UnifiedDiff } from "./Diff";

const hunk = (lines: string[], start = 1): PatchHunk => ({
	oldStart: start,
	oldLines: lines.filter((l) => !l.startsWith("+")).length,
	newStart: start,
	newLines: lines.filter((l) => !l.startsWith("-")).length,
	lines,
});

describe("diffRows", () => {
	it("numbers lines from the hunk starts", () => {
		expect(
			diffRows({
				oldStart: 10,
				oldLines: 2,
				newStart: 10,
				newLines: 2,
				lines: [" a", "-b", "+c"],
			}).map((r) => [r.kind, r.oldNo, r.newNo]),
		).toEqual([
			["ctx", 10, 10],
			["del", 11, null],
			["add", null, 11],
		]);
	});

	it("keeps the numbers apart after a hunk that adds lines", () => {
		const rows = diffRows(hunk(["+x", "+y", " z"], 5));
		expect(rows.map((r) => [r.oldNo, r.newNo])).toEqual([
			[null, 5],
			[null, 6],
			[5, 7],
		]);
	});

	it("marks the changed span of paired lines and only of equal runs", () => {
		const paired = diffRows(hunk(["-const total = 1;", "+const total = 2;"]));
		expect(paired[0]?.mark).toEqual({ from: 14, to: 15 });
		expect(paired[1]?.mark).toEqual({ from: 14, to: 15 });
		const unequal = diffRows(
			hunk(["-const total = 1;", "-other", "+const total = 2;"]),
		);
		expect(unequal.every((r) => r.mark === undefined)).toBe(true);
	});

	it("gives a marker of another length its own span", () => {
		const rows = diffRows(
			hunk(["-let x = old_name;", "+let x = new_longer_name;"]),
		);
		expect(rows[0]?.mark).toEqual({ from: 8, to: 11 });
		expect(rows[1]?.mark).toEqual({ from: 8, to: 18 });
	});
});

describe("changedSpan", () => {
	it("returns the differing middle, or null", () => {
		expect(changedSpan("const total = 1;", "const total = 2;")).toEqual({
			from: 14,
			to: 15,
		});
		expect(changedSpan("abc", "xyz")).toBeNull();
		expect(changedSpan("same line", "same line")).toBeNull();
		expect(changedSpan("ab", "abc")).toBeNull();
	});
});

describe("UnifiedDiff", () => {
	const rows = (n: number) =>
		Array.from({ length: n }, (_, i) => (i % 2 ? `+add ${i}` : ` ctx ${i}`));

	it("draws number gutters aside from the text and the changed part in a mark", () => {
		const { container } = render(
			<UnifiedDiff
				hunks={[hunk(["-const total = 1;", "+const total = 2;"])]}
			/>,
		);
		expect(
			container.querySelectorAll(".cv-dn[aria-hidden='true']"),
		).toHaveLength(4);
		expect(container.querySelector(".cv-dl.is-del .cv-dt")?.textContent).toBe(
			"-const total = 1;",
		);
		expect(container.querySelector(".cv-dl.is-add mark")?.textContent).toBe(
			"2",
		);
	});

	it("folds a long diff to 80 rows and shows all on a tap", () => {
		const { container } = render(<UnifiedDiff hunks={[hunk(rows(300))]} />);
		expect(container.querySelectorAll(".cv-dl")).toHaveLength(DIFF_FOLD_LINES);
		fireEvent.click(screen.getByRole("button", { name: "Show all 300 lines" }));
		expect(container.querySelectorAll(".cv-dl")).toHaveLength(300);
	});

	it("keeps a hunk header only for a hunk that shows a row when folded", () => {
		const { container } = render(
			<UnifiedDiff hunks={[hunk(rows(80)), hunk(rows(10), 500)]} />,
		);
		expect(container.querySelectorAll(".cv-dh")).toHaveLength(1);
	});

	it("fetches the full diff when it was cut", async () => {
		const more = vi.fn().mockResolvedValue({
			kind: "patch",
			hunks: [hunk(["-old line", "+new line", "+another one"])],
			cut: false,
		});
		const { container } = render(
			<UnifiedDiff hunks={[hunk([" ctx"])]} truncated more={more} />,
		);
		expect(screen.queryByText("The diff is cut")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Show the full diff" }));
		await waitFor(() =>
			expect(container.querySelectorAll(".cv-dl")).toHaveLength(3),
		);
		expect(more).toHaveBeenCalledOnce();
		expect(
			screen.queryByRole("button", { name: "Show the full diff" }),
		).toBeNull();
		expect(screen.queryByText("The diff is cut")).toBeNull();
	});

	it("says the diff is cut when there is no way to fetch it", () => {
		render(<UnifiedDiff hunks={[hunk([" ctx"])]} truncated />);
		expect(screen.getByText("The diff is cut")).toBeTruthy();
	});
});
