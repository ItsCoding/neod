import { useState } from "react";
import type { ListView } from "./outcome";
import { visible } from "./text";

/** The rows shown before the owner asks for all. */
const FIRST = 10;

function dot(state: string): "is-ok" | "is-off" | "is-bad" {
	if (
		/unhealthy|^(?:restarting|crashloop|partial|failed|dead|paused)\b/.test(
			state,
		)
	)
		return "is-bad";
	return /^(?:running|done|online)\b/.test(state) ? "is-ok" : "is-off";
}

/** A table of a list tool. A column with nothing in any row is left out; the state has a dot before its word. */
export function ResultTable({ view }: { view: ListView }) {
	const [all, setAll] = useState(false);
	const shown = view.columns
		.map((name, i) => ({ name, i }))
		.filter(
			({ i }) =>
				view.rows.length === 0 ||
				view.rows.some((row) => (row[i] ?? "") !== ""),
		);
	const rows = all ? view.rows : view.rows.slice(0, FIRST);
	return (
		<>
			<div className={all ? "asst-res-table is-all" : "asst-res-table"}>
				<table>
					<thead>
						<tr>
							{shown.map(({ name, i }) => (
								<th key={i}>{name}</th>
							))}
						</tr>
					</thead>
					<tbody>
						{rows.map((row, r) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: the rows of one stored result; they do not move
							<tr key={r}>
								{shown.map(({ name, i }) => {
									const cell = visible(row[i] ?? "");
									return (
										<td key={i} className={name === "Note" ? "is-note" : ""}>
											{name === "State" && cell !== "" ? (
												<span
													className={`asst-res-dot ${dot(cell)}`}
													aria-hidden="true"
												/>
											) : null}
											{name === "Note" ? <span>{cell}</span> : cell}
										</td>
									);
								})}
							</tr>
						))}
					</tbody>
				</table>
			</div>
			{view.rows.length > FIRST ? (
				<button
					type="button"
					className="asst-res-btn is-more"
					aria-expanded={all}
					onClick={() => setAll((value) => !value)}
				>
					{all ? `Show ${FIRST}` : `Show all ${view.rows.length}`}
				</button>
			) : null}
		</>
	);
}
