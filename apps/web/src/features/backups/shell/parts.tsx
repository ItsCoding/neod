import type { BackupItemKind, BackupItemState, StripCell } from "@neo/shared";
import clsx from "clsx";
import type { ReactNode } from "react";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { RetryButton } from "@/components/ui/retry-button";
import { errorText } from "@/features/settings/format";
import { neoCode } from "@/lib/errors";
import {
	KIND_ICON,
	STATE_LABEL,
	STRIP_CELL_LABEL,
	stateBadgeKind,
	stripSummary,
	stripWeeks,
} from "./model";

/** The state of an item as a badge: a dot and the word. */
export function StateBadge({ state }: { state: BackupItemState }) {
	return (
		<Badge kind={stateBadgeKind(state)} dot className="bk-sb">
			{STATE_LABEL[state]}
		</Badge>
	);
}

/** The icon tile of an item kind. */
export function KindTile({ kind, lg }: { kind: BackupItemKind; lg?: boolean }) {
	return (
		<span className={clsx("tile", lg && "tile-lg")}>
			<Icon name={KIND_ICON[kind]} />
		</span>
	);
}

const CELL_CLASS: Record<StripCell, string> = {
	done: "c-o",
	failed: "c-f",
	skipped: "c-s",
	none: "c-n",
	running: "c-r",
};

/**
 * The last four weeks of an item, one cell per day, oldest first, a small gap between the weeks. A cell says its state in
 * `data-cell` and `title`; the whole strip is one image for assistive technology, with a sentence.
 */
export function Strip({ cells }: { cells: readonly StripCell[] }) {
	return (
		<span
			className="bk-strip"
			role="img"
			aria-label={stripSummary(cells)}
			data-testid="bk-strip"
		>
			{stripWeeks(cells).map((week, w) =>
				week.map((cell, d) => (
					<i
						// biome-ignore lint/suspicious/noArrayIndexKey: the position is the day
						key={`${w}-${d}`}
						className={clsx(CELL_CLASS[cell], d === 6 && w < 3 && "wk")}
						data-cell={cell}
						title={STRIP_CELL_LABEL[cell]}
					/>
				)),
			)}
		</span>
	);
}

/** The legend of the strip: what each cell colour means. */
export function StripLegend() {
	return (
		<span className="bk-legend" aria-hidden="true">
			<span>
				<i className="c-o" />
				Done
			</span>
			<span>
				<i className="c-f" />
				Failed
			</span>
			<span>
				<i className="c-s" />
				Skipped
			</span>
			<span>
				<i className="c-n" />
				Not planned
			</span>
		</span>
	);
}

/** A failed load: what happened and a Try again. A host without backups says so instead (trying again changes nothing). */
export function LoadError({
	title,
	error,
	onRetry,
	loading,
}: {
	title: string;
	error: unknown;
	onRetry: () => void;
	loading?: boolean;
}) {
	if (neoCode(error) === "UNAVAILABLE")
		return (
			<Banner kind="info" title="Backups are not switched on here">
				{errorText(error)}
			</Banner>
		);
	return (
		<Banner
			kind="error"
			title={title}
			action={<RetryButton onClick={onRetry} loading={loading} />}
		>
			{errorText(error)}
		</Banner>
	);
}

/** A section heading in the lists of the Overview and Timeline: the title, a count and optional actions at the end. */
export function ListHead({
	title,
	count,
	actions,
}: {
	title: string;
	count?: number;
	actions?: ReactNode;
}) {
	return (
		<div className="bk-sec-h">
			<h3>
				{title}
				{count !== undefined ? <em>{count}</em> : null}
			</h3>
			{actions}
		</div>
	);
}
