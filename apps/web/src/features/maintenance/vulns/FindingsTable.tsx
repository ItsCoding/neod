import type { VulnListRow } from "@neo/shared";
import clsx from "clsx";
import type { MouseEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SEV_KIND, SEV_LABEL } from "./labels";
import type { VulnSelection } from "./queries";

export const selectionOf = (row: VulnListRow): VulnSelection => ({
	cve: row.cve,
	kind: row.targetKind,
	ref: row.targetRef,
});

const same = (a: VulnSelection | null, b: VulnSelection) =>
	a !== null && a.cve === b.cve && a.kind === b.kind && a.ref === b.ref;

/**
 * The findings of one exposure group. With the detail pane open the "Installed to fixed" column goes (the pane says it),
 * which leaves room for the pane next to the list. A click on a row opens the detail; the CVE is a button for the keyboard.
 */
export function FindingsTable({
	rows,
	selected,
	narrow,
	onSelect,
	onIgnore,
	onRestore,
}: {
	rows: VulnListRow[];
	selected: VulnSelection | null;
	/** The detail pane is open next to the list. */
	narrow: boolean;
	onSelect: (row: VulnListRow) => void;
	onIgnore: (row: VulnListRow) => void;
	onRestore: (row: VulnListRow) => void;
}) {
	const columns = narrow ? 5 : 6;
	const rowClick = (row: VulnListRow) => (e: MouseEvent) => {
		if ((e.target as HTMLElement).closest("a,button,input")) return;
		onSelect(row);
	};
	return (
		<div className="card tbl-card">
			<div className="tbl-scroll">
				<table className="tbl compact mx-vtbl">
					<thead>
						<tr>
							<th>Severity</th>
							<th>CVE</th>
							<th>Package</th>
							<th>Target</th>
							{narrow ? null : <th>Installed to fixed</th>}
							<th className="r">
								<span className="sr-only">Actions</span>
							</th>
						</tr>
					</thead>
					<tbody>
						{rows.length === 0 ? (
							<tr className="mx-none">
								<td colSpan={columns}>No findings with these filters.</td>
							</tr>
						) : (
							rows.map((row) => (
								<tr
									key={`${row.targetKind}:${row.targetRef}:${row.pkg}:${row.cve}`}
									className={clsx(
										row.ignored && "is-ign",
										same(selected, selectionOf(row)) && "is-sel",
									)}
									data-testid={`mx-finding-${row.cve}`}
									onClick={rowClick(row)}
								>
									<td>
										<Badge kind={SEV_KIND[row.severity]}>
											{SEV_LABEL[row.severity]}
										</Badge>
									</td>
									<td className="mono">
										<button
											type="button"
											className="mx-cvebtn"
											aria-label={`Open ${row.cve} on ${row.targetName}`}
											aria-pressed={same(selected, selectionOf(row))}
											onClick={() => onSelect(row)}
										>
											{row.cve}
										</button>
									</td>
									<td className="mono">{row.pkg}</td>
									<td className="mono">{row.targetName}</td>
									{narrow ? null : (
										<td className="mono">
											{row.installed} to{" "}
											{row.fixed ?? <span className="dim">no fix yet</span>}
										</td>
									)}
									<td className="r">
										{row.ignored ? (
											<Button
												variant="ghost"
												size="sm"
												onClick={() => onRestore(row)}
											>
												Restore
											</Button>
										) : (
											<Button
												variant="ghost"
												size="sm"
												aria-haspopup="dialog"
												onClick={() => onIgnore(row)}
											>
												Ignore
											</Button>
										)}
									</td>
								</tr>
							))
						)}
					</tbody>
				</table>
			</div>
		</div>
	);
}
