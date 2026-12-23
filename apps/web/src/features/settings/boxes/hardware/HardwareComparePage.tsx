import type { BoxColor, HwCompareRow, HwPart, HwRun } from "@neo/shared";
import { Fragment } from "react";
import { BoxChip } from "@/components/BoxChip";
import { useGo } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Skeleton } from "@/components/ui/empty";
import { Select } from "@/components/ui/fields";
import { errorText } from "../../format";
import "../../settings.css";
import "../boxes.css";
import { useBoxes } from "../queries";
import { HwHead } from "./HwHead";
import { compareHref, resultHref } from "./hrefs";
import { PART_LABEL, PART_ORDER, VERDICT_BADGE } from "./model";
import { useHwCompare, useHwHistory } from "./queries";
import { whenOf } from "./RunRow";
import "./hardware.css";

const value = (n: number | null, unit: string): string =>
	n === null
		? "—"
		: `${n.toLocaleString("en", { maximumFractionDigits: 2 })}${unit ? ` ${unit}` : ""}`;

const change = (better: HwCompareRow["better"]): string =>
	better === null
		? "—"
		: better === "same"
			? "same"
			: better === "a"
				? "Left is better"
				: "Right is better";

function Head({ run, color }: { run: HwRun; color: BoxColor }) {
	return (
		<>
			<BoxChip name={run.boxName} color={color} />{" "}
			<small>{whenOf(run.startedAt)}</small>
		</>
	);
}

function PartBadge({ run, part }: { run: HwRun; part: HwPart }) {
	const verdict = run.result?.[part]?.verdict;
	if (!verdict) return <span className="dim">—</span>;
	const badge = VERDICT_BADGE[verdict];
	return (
		<Badge kind={badge.kind} icon={badge.icon}>
			{badge.label}
		</Badge>
	);
}

/**
 * Two saved results side by side: a box against the other box, or against its own earlier check. The server says which side is
 * better for each figure (within 5 % is the same).
 */
export function HardwareComparePage({ a, b }: { a: string; b: string }) {
	const go = useGo();
	const boxes = useBoxes({ watch: true });
	const compare = useHwCompare(a, b);
	const history = useHwHistory(undefined, 30);
	const colorOf = (id: string): BoxColor =>
		boxes.data?.find((box) => box.id === id)?.color ?? "gray";
	const back = { label: "Result", href: resultHref(a) };
	const head = (
		<HwHead
			title="Compare"
			subtitle="Two saved results side by side."
			back={back}
		/>
	);
	if (compare.isPending)
		return (
			<div className="set">
				{head}
				<Skeleton kind="rows" lines={4} />
			</div>
		);
	if (compare.isError || !compare.data)
		return (
			<div className="set">
				{head}
				<Banner kind="error" title="Could not compare these results">
					{errorText(compare.error)}
				</Banner>
			</div>
		);
	const { a: left, b: right, rows } = compare.data;
	const parts = PART_ORDER.filter((part) => rows.some((r) => r.part === part));
	// a check that still runs has no result to put beside another
	const options = (history.data ?? []).filter(
		(run) => run.id !== a && run.state !== "running",
	);
	return (
		<div className="set">
			{head}
			<div className="set-sections">
				<section aria-label="Comparison">
					<div className="bx-cmp-with">
						<label htmlFor="bx-cmp-with">Compare with</label>
						<Select
							id="bx-cmp-with"
							value={b}
							onChange={(event) => go(compareHref(a, event.target.value))}
							options={[
								...(options.some((run) => run.id === b)
									? []
									: [
											{
												value: b,
												label: `${right.boxName} · ${whenOf(right.startedAt)}`,
											},
										]),
								...options.map((run) => ({
									value: run.id,
									label: `${run.boxName} · ${whenOf(run.startedAt)}`,
								})),
							]}
						/>
					</div>
					{parts.length === 0 ? (
						<Banner kind="info" title="Nothing to compare">
							These two checks have no part in common.
						</Banner>
					) : (
						<div className="card tbl-card">
							<section
								className="tbl-scroll"
								// biome-ignore lint/a11y/noNoninteractiveTabindex: a table that scrolls sideways needs the keyboard
								tabIndex={0}
								aria-label="Comparison table, scrolls sideways"
							>
								<table className="tbl compact bx-cmp">
									<thead>
										<tr>
											<th scope="col">
												<span className="sr-only">Figure</span>
											</th>
											<th scope="col">
												<Head run={left} color={colorOf(left.box)} />
											</th>
											<th scope="col">
												<Head run={right} color={colorOf(right.box)} />
											</th>
											<th scope="col">Change</th>
										</tr>
									</thead>
									<tbody>
										{parts.map((part) => (
											<Fragment key={part}>
												<tr className="grp">
													<td>{PART_LABEL[part]}</td>
													<td>
														<PartBadge run={left} part={part} />
													</td>
													<td>
														<PartBadge run={right} part={part} />
													</td>
													<td />
												</tr>
												{rows
													.filter((row) => row.part === part)
													.map((row) => (
														<tr key={`${row.part}.${row.key}`}>
															<td>{row.label}</td>
															<td>{value(row.a, row.unit)}</td>
															<td>{value(row.b, row.unit)}</td>
															<td>{change(row.better)}</td>
														</tr>
													))}
											</Fragment>
										))}
									</tbody>
								</table>
							</section>
						</div>
					)}
					<p className="help" style={{ marginTop: 12 }}>
						A figure within 5 % of the other counts as the same.
					</p>
				</section>
			</div>
		</div>
	);
}
