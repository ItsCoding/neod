import type { OverviewRow } from "@neo/shared";
import clsx from "clsx";
import { Icon } from "@/components/icons";
import { NavLink } from "@/components/shell/nav";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";
import { StatusDot } from "@/components/ui/status-dot";
import { useAppHost, useWideLayout } from "@/features/native/app-host";
import { riskWords } from "./changelogs/labels";
import { useGroupOf } from "./changelogs/queries";
import {
	dotOf,
	EXPOSURE_LABEL,
	KIND_LABEL,
	targetName,
	targetSub,
} from "./labels";
import { TargetDetail } from "./TargetDetail";
import { rowId, targetHref } from "./target-id";
import "./maintenance.css";

export { rowId };

/**
 * One target of the Overview: status dot, kind, name, summary and the exposure chip. In a native app it is a link to the
 * target's own screen. In the classic layout opening it shows the detail under the row on a desktop and in a bottom sheet
 * on a phone.
 */
export function TargetRow({
	row,
	open,
	onToggle,
	checking = false,
}: {
	row: OverviewRow;
	open: boolean;
	onToggle: () => void;
	/** A Check all is looking at this target right now: "Checking…" stands in for the summary. */
	checking?: boolean;
}) {
	const desktop = useWideLayout();
	const native = useAppHost() !== null;
	const exposure = row.exposure ? EXPOSURE_LABEL[row.exposure] : null;
	// The latest changelog verdict, when it is a warning: "Changelog: high risk".
	const verdict = useGroupOf(row.kind, row.ref).group?.current;
	const risky =
		verdict && (verdict.risk === "high" || verdict.risk === "medium")
			? verdict.risk
			: null;
	const content = (
		<>
			<StatusDot kind={dotOf(row)} />
			<span className="mx-hd">
				<Badge kind="outline">{KIND_LABEL[row.kind]}</Badge>
				<span className="mx-name">{targetName(row)}</span>
				{targetSub(row) ? (
					<span className="mx-sub dim">{targetSub(row)}</span>
				) : null}
			</span>
			<span className="mx-sum">
				{checking ? (
					<span className="mx-checking" role="status">
						<Icon name="loader" size="xs" spin /> Checking…
					</span>
				) : (
					<span className={row.state === "not-covered" ? "dim" : undefined}>
						{row.summary}
					</span>
				)}
				{exposure ? <Badge kind="outline">{exposure}</Badge> : null}
				{risky ? (
					<Badge kind={risky === "high" ? "error" : "warn"}>
						Changelog: {riskWords(risky)}
					</Badge>
				) : null}
			</span>
			<Icon
				name={native ? "chevron-right" : "chevron-down"}
				className="mx-chev"
			/>
		</>
	);
	// A machine that neo cannot look into yet: the way to fix it is on the row, not only in the detail.
	const enroll =
		row.action === "enrol" ? (
			<NavLink
				className="btn btn-sm mx-enroll"
				href={`/machines/${encodeURIComponent(row.name)}`}
				aria-label={`Enroll ${row.name}`}
			>
				Enroll
			</NavLink>
		) : null;
	if (native)
		return (
			<div className={clsx("mx-row", enroll && "has-enroll")}>
				<NavLink
					className="mx-rowbtn"
					href={targetHref(rowId(row))}
					data-testid={`mx-row-${rowId(row)}`}
				>
					{content}
				</NavLink>
				{enroll}
			</div>
		);
	return (
		<div
			className={clsx(
				"mx-row",
				open && desktop && "is-open",
				enroll && "has-enroll",
			)}
		>
			<button
				type="button"
				className="mx-rowbtn"
				aria-expanded={open}
				data-testid={`mx-row-${rowId(row)}`}
				onClick={onToggle}
			>
				{content}
			</button>
			{enroll}
			{open && desktop ? <TargetDetail row={row} /> : null}
			{open && !desktop ? (
				<Dialog
					open
					onOpenChange={(o) => !o && onToggle()}
					title={targetName(row)}
					subtitle={row.summary}
					size="lg"
					flush
					footer={null}
				>
					<TargetDetail row={row} />
				</Dialog>
			) : null}
		</div>
	);
}
