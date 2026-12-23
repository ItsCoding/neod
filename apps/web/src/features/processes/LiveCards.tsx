import clsx from "clsx";
import { memo } from "react";
import { ShareChips } from "./Chips";
import { clickable, hasButton, type Line } from "./cells";
import type { OrderKey } from "./order";
import { KERNEL_TITLE } from "./texts";

/** The value the list is ordered by, when it is one a card does not show anyway. */
function orderedBy(line: Line, key: OrderKey): string | null {
	const { cells } = line;
	if (key === "cpu") return `CPU ${cells.cpu}`;
	if (key === "mem") return cells.mem;
	if (key === "net")
		return cells.net ? `↓ ${cells.net.rx} ↑ ${cells.net.tx}` : "–";
	return null;
}

interface CardProps {
	line: Line;
	orderKey: OrderKey;
	onActivate: (id: string) => void;
}

const ProcessCard = memo(
	function ProcessCard({ line, orderKey, onActivate }: CardProps) {
		const { row, cells, ended, unlisted, child, open } = line;
		const extra = orderedBy(line, orderKey);
		const body = (
			<>
				<span className="prc-card-top">
					<span className="name-2">
						<b className="mono">
							{row.type === "group" ? (
								<span className="prc-exp" aria-hidden="true">
									{open ? "▾" : "▸"}
								</span>
							) : null}
							{row.name}
						</b>
						<span>{row.type === "group" ? row.sub : (row.app ?? "–")}</span>
					</span>
					<span className="prc-rw">
						Read {cells.read}
						<br />
						Write {cells.write}
						{extra ? (
							<>
								<br />
								<span className="dim">{extra}</span>
							</>
						) : null}
					</span>
				</span>
				{cells.chips.length > 0 ? <ShareChips chips={cells.chips} /> : null}
			</>
		);
		const shared = {
			"data-row": row.id,
			"data-ended": ended || undefined,
			"data-unlisted": unlisted || undefined,
			className: clsx("prc-card", child && "prc-child"),
		};
		return hasButton(row) ? (
			<button
				type="button"
				{...shared}
				aria-expanded={row.type === "group" ? open : undefined}
				aria-disabled={!clickable(line) || undefined}
				onClick={clickable(line) ? () => onActivate(row.id) : undefined}
			>
				{body}
			</button>
		) : (
			<div {...shared} title={row.type === "kernel" ? KERNEL_TITLE : undefined}>
				{body}
			</div>
		);
	},
	(a, b) =>
		a.line.sig === b.line.sig &&
		a.orderKey === b.orderKey &&
		a.onActivate === b.onActivate,
);

/** The list on a phone and in a narrow window: cards, the order chosen beside the search field. */
export function LiveCards({
	lines,
	orderKey,
	onActivate,
}: {
	lines: readonly Line[];
	orderKey: OrderKey;
	onActivate: (id: string) => void;
}) {
	return (
		<div className="card prc-cards">
			{lines.map((line) => (
				<ProcessCard
					key={line.row.id}
					line={line}
					orderKey={orderKey}
					onActivate={onActivate}
				/>
			))}
		</div>
	);
}
