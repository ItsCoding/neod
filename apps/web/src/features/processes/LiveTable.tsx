import clsx from "clsx";
import { memo, useId } from "react";
import { Icon } from "@/components/icons";
import { useShownBox } from "@/features/activity/box-context";
import { ShareChips } from "./Chips";
import { clickable, hasButton, type Line } from "./cells";
import { Help } from "./Help";
import type { Order, OrderKey } from "./order";
import { columnHelp, HELP_LABEL, type HelpKey, KERNEL_TITLE } from "./texts";

function Th({
	sortKey,
	label,
	help,
	className,
	order,
	onSort,
}: {
	sortKey?: OrderKey;
	label: string;
	help?: HelpKey;
	className?: string;
	order: Order;
	onSort: (key: OrderKey) => void;
}) {
	const box = useShownBox()?.name;
	// "Disk use" is read and write together: both headers carry its arrow
	const on =
		sortKey !== undefined &&
		(order.key === sortKey ||
			(order.key === "disk" && (sortKey === "read" || sortKey === "write")));
	// Only one header says how the list is ordered. By disk use that is neither up nor down of the column: "other".
	let sort: "ascending" | "descending" | "other" | undefined;
	if (on && order.key !== "disk")
		sort = order.dir === "asc" ? "ascending" : "descending";
	else if (on && sortKey === "read") sort = "other";
	return (
		<th className={className} aria-sort={sort} data-sorted={on || undefined}>
			{sortKey ? (
				<button type="button" className="sort" onClick={() => onSort(sortKey)}>
					{label}
					{on ? (
						<Icon name={order.dir === "asc" ? "arrow-up" : "arrow-down"} />
					) : null}
				</button>
			) : (
				label
			)}
			{help ? (
				<Help label={HELP_LABEL[help]} text={columnHelp(box)[help]} />
			) : null}
		</th>
	);
}

interface RowProps {
	line: Line;
	/** With the NAS column: this server's list. */
	nas: boolean;
	selected: boolean;
	onActivate: (id: string) => void;
}

/** Drawn again only when what it says changed: a list of hundreds renews every few seconds. */
const Row = memo(
	function Row({ line, selected, onActivate, nas }: RowProps) {
		const { row, cells, ended, unlisted, child, open } = line;
		const click = clickable(line);
		// the row's button is named by the process, with the command line beside it rather than in the name
		const nameId = useId();
		const subId = useId();
		const name = (
			<span className="name-2">
				<b className="mono" id={nameId}>
					{row.type === "group" ? (
						<span className="prc-exp" aria-hidden="true">
							{open ? "▾" : "▸"}
						</span>
					) : null}
					{row.name}
				</b>
				<span className="mono" id={subId} title={row.sub}>
					{row.sub}
				</span>
			</span>
		);
		return (
			<tr
				data-row={row.id}
				data-ended={ended || undefined}
				data-unlisted={unlisted || undefined}
				className={clsx(
					click && "click",
					child && "prc-child",
					selected && "is-selected",
				)}
				title={row.type === "kernel" ? KERNEL_TITLE : undefined}
				onClick={click ? () => onActivate(row.id) : undefined}
			>
				<td>
					{hasButton(row) ? (
						<button
							type="button"
							className="prc-open"
							aria-expanded={row.type === "group" ? open : undefined}
							aria-disabled={!click || undefined}
							aria-labelledby={nameId}
							aria-describedby={subId}
						>
							{name}
						</button>
					) : (
						name
					)}
				</td>
				<td>
					<span className="prc-app" title={row.app ?? undefined}>
						{row.app ?? "–"}
					</span>
				</td>
				<td className="r num prc-cpu">{cells.cpu}</td>
				<td className="r num prc-mem">{cells.mem}</td>
				<td className="r num">{cells.read}</td>
				<td className="r num">{cells.write}</td>
				<td className="r num">
					{cells.net ? (
						<span className="prc-net">
							<span>↓ {cells.net.rx}</span>
							<span>↑ {cells.net.tx}</span>
							{cells.net.tcpOnly ? <em>TCP only</em> : null}
						</span>
					) : (
						<span className="dim" title={cells.netNote ?? undefined}>
							–
						</span>
					)}
				</td>
				{nas ? (
					<td>
						{cells.chips.length > 0 ? (
							<ShareChips chips={cells.chips} />
						) : (
							<span className="dim">–</span>
						)}
					</td>
				) : null}
			</tr>
		);
	},
	(a, b) =>
		a.line.sig === b.line.sig &&
		a.selected === b.selected &&
		a.nas === b.nas &&
		a.onActivate === b.onActivate,
);

export function LiveTable({
	lines,
	order,
	onSort,
	selected,
	onActivate,
	nas = true,
}: {
	lines: readonly Line[];
	order: Order;
	onSort: (key: OrderKey) => void;
	selected: string | null;
	onActivate: (id: string) => void;
	/** False for a second box, which has no NAS shares mounted. */
	nas?: boolean;
}) {
	const head = { order, onSort };
	return (
		<div className="card tbl-card">
			<div className="tbl-scroll">
				<table className="tbl prc-tbl" aria-label="Processes">
					<colgroup>
						<col />
						<col className="prc-c-app" />
						<col className="prc-c-cpu" />
						<col className="prc-c-mem" />
						<col className="prc-c-rw" />
						<col className="prc-c-rw" />
						<col className="prc-c-net" />
						{nas ? <col className="prc-c-nas" /> : null}
					</colgroup>
					<thead>
						<tr>
							<Th sortKey="name" label="Process" {...head} />
							<Th label="App" {...head} />
							<Th sortKey="cpu" label="CPU" className="r prc-cpu" {...head} />
							<Th
								sortKey="mem"
								label="Memory"
								className="r prc-mem"
								{...head}
							/>
							<Th
								sortKey="read"
								label="Read"
								help="read"
								className="r"
								{...head}
							/>
							<Th
								sortKey="write"
								label="Write"
								help="write"
								className="r"
								{...head}
							/>
							<Th
								sortKey="net"
								label="Network"
								help="net"
								className="r"
								{...head}
							/>
							{nas ? <Th label="NAS" help="nas" {...head} /> : null}
						</tr>
					</thead>
					<tbody>
						{lines.map((line) => (
							<Row
								key={line.row.id}
								line={line}
								selected={selected === line.row.id}
								onActivate={onActivate}
								nas={nas}
							/>
						))}
					</tbody>
				</table>
			</div>
		</div>
	);
}
