import type { FullAnswer, PatchHunk } from "@neo/server";
import { useState } from "react";

/** One hunk: every old line as removed, then every new line as added. */
export function diffFromStrings(oldText: string, newText: string): PatchHunk[] {
	const removed = oldText === "" ? [] : oldText.split("\n");
	const added = newText === "" ? [] : newText.split("\n");
	if (removed.length === 0 && added.length === 0) return [];
	return [
		{
			oldStart: 1,
			oldLines: removed.length,
			newStart: 1,
			newLines: added.length,
			lines: [
				...removed.map((line) => `-${line}`),
				...added.map((line) => `+${line}`),
			],
		},
	];
}

export function diffCounts(hunks: PatchHunk[]): {
	added: number;
	removed: number;
} {
	let added = 0;
	let removed = 0;
	for (const hunk of hunks) {
		for (const line of hunk.lines) {
			if (line.startsWith("+")) added++;
			else if (line.startsWith("-")) removed++;
		}
	}
	return { added, removed };
}

export const DIFF_FOLD_LINES = 80;

export interface DiffRow {
	kind: "ctx" | "add" | "del";
	oldNo: number | null;
	newNo: number | null;
	/** The line without its `+`, `-` or space prefix. */
	text: string;
	/** The changed span of a paired removed or added line, as offsets in `text`. */
	mark?: { from: number; to: number };
}

/** The part of `a` that differs from `b` once the common start and end are taken off; null when they are equal or share under 3 characters. */
export function changedSpan(
	a: string,
	b: string,
): { from: number; to: number } | null {
	if (a === b) return null;
	const limit = Math.min(a.length, b.length);
	let start = 0;
	while (start < limit && a[start] === b[start]) start++;
	let end = 0;
	while (end < limit - start && a[a.length - 1 - end] === b[b.length - 1 - end])
		end++;
	if (start + end < 3) return null;
	return { from: start, to: a.length - end };
}

/** The rows of one hunk with their line numbers; a run of k removed lines followed by k added lines is paired line by line. */
export function diffRows(hunk: PatchHunk): DiffRow[] {
	const rows: DiffRow[] = [];
	let oldNo = hunk.oldStart;
	let newNo = hunk.newStart;
	for (const line of hunk.lines) {
		const mark = line[0];
		const text = line.slice(1);
		if (mark === "+")
			rows.push({ kind: "add", oldNo: null, newNo: newNo++, text });
		else if (mark === "-")
			rows.push({ kind: "del", oldNo: oldNo++, newNo: null, text });
		else if (mark === "\\")
			rows.push({ kind: "ctx", oldNo: null, newNo: null, text: line });
		else
			rows.push({
				kind: "ctx",
				oldNo: oldNo++,
				newNo: newNo++,
				text: mark === " " ? text : line,
			});
	}
	let i = 0;
	while (i < rows.length) {
		if (rows[i]?.kind !== "del") {
			i++;
			continue;
		}
		let dels = 0;
		while (rows[i + dels]?.kind === "del") dels++;
		let adds = 0;
		while (rows[i + dels + adds]?.kind === "add") adds++;
		if (dels === adds) {
			for (let k = 0; k < dels; k++) {
				const del = rows[i + k] as DiffRow;
				const add = rows[i + dels + k] as DiffRow;
				const removed = changedSpan(del.text, add.text);
				const added = changedSpan(add.text, del.text);
				if (removed && added) {
					del.mark = removed;
					add.mark = added;
				}
			}
		}
		i += dels + adds;
	}
	return rows;
}

const PREFIX = { ctx: " ", add: "+", del: "-" } as const;

function RowText({ row }: { row: DiffRow }) {
	const { text, mark } = row;
	return (
		<span className="cv-dt">
			{PREFIX[row.kind]}
			{mark ? (
				<>
					{text.slice(0, mark.from)}
					<mark className="cv-dw">{text.slice(mark.from, mark.to)}</mark>
					{text.slice(mark.to)}
				</>
			) : (
				text
			)}
		</span>
	);
}

/**
 * A unified diff as text rows with line numbers; the +/- prefix stays in the row so the colour is not the only signal. A long diff
 * is folded; `more` (given when the server cut the patch) fetches the whole one.
 */
export function UnifiedDiff({
	hunks,
	truncated,
	more,
}: {
	hunks: PatchHunk[];
	truncated?: boolean;
	more?: () => Promise<FullAnswer>;
}) {
	const [all, setAll] = useState(false);
	const [whole, setWhole] = useState<{
		hunks: PatchHunk[];
		cut: boolean;
	} | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const shown = whole?.hunks ?? hunks;
	if (shown.length === 0) return <div className="cv-cap">No changes</div>;
	const cut = whole ? whole.cut : truncated === true;
	const hunkRows = shown.map((hunk) => ({ hunk, rows: diffRows(hunk) }));
	const total = hunkRows.reduce((sum, h) => sum + h.rows.length, 0);
	const folded = !all && total > DIFF_FOLD_LINES;
	let budget = folded ? DIFF_FOLD_LINES : Number.POSITIVE_INFINITY;
	const load = async () => {
		if (!more || busy) return;
		setBusy(true);
		setError(null);
		try {
			const answer = await more();
			if (answer.kind !== "patch") throw new Error("Unexpected answer");
			setWhole({ hunks: answer.hunks, cut: answer.cut });
			setAll(false);
		} catch (e) {
			setError(
				e instanceof Error && e.message
					? e.message
					: "The diff could not be loaded",
			);
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="cv-diff">
			{hunkRows.map(({ hunk, rows }, h) => {
				const room = Math.max(0, Math.min(budget, rows.length));
				budget -= room;
				if (room === 0 && h > 0) return null;
				return (
					// biome-ignore lint/suspicious/noArrayIndexKey: hunks are static once rendered
					<div key={h} className="cv-hunk">
						<div className="cv-dh">{`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`}</div>
						{rows.slice(0, room).map((row, i) => (
							<div
								// biome-ignore lint/suspicious/noArrayIndexKey: lines are static once rendered
								key={i}
								className={`cv-dl${row.kind === "add" ? " is-add" : row.kind === "del" ? " is-del" : ""}`}
							>
								<span className="cv-dn" aria-hidden="true">
									{row.oldNo ?? ""}
								</span>
								<span className="cv-dn" aria-hidden="true">
									{row.newNo ?? ""}
								</span>
								<RowText row={row} />
							</div>
						))}
					</div>
				);
			})}
			{folded ? (
				<button type="button" className="cv-more" onClick={() => setAll(true)}>
					{`Show all ${total} lines`}
				</button>
			) : null}
			{cut && more && !whole ? (
				<button
					type="button"
					className="cv-more"
					disabled={busy}
					onClick={load}
				>
					{busy ? "Loading" : "Show the full diff"}
				</button>
			) : null}
			{cut && !(more && !whole) ? (
				<div className="cv-cap">The diff is cut</div>
			) : null}
			{error ? <div className="cv-warn">{error}</div> : null}
		</div>
	);
}
