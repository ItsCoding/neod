import type { FlowRow } from "@neo/shared";
import { Fragment, useState } from "react";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { FlowRowDetail } from "./FlowRowDetail";
import type { Filters } from "./filters";
import { fmtAgo, fmtBytes, fmtClock, fmtCount } from "./format";
import { SourceChip } from "./GlobeCard";
import { markerIdOf } from "./globe-model";
import { OWNER_ICON } from "./owners";

/** What identifies a row: the same key as the server's grouping. */
export const rowKey = (r: FlowRow) =>
	[r.owner, r.direction, r.peerIp, r.peerName, r.port, r.proto, r.scope].join(
		"|",
	);

const COLUMNS: {
	id: string;
	label: string;
	key: keyof FlowRow;
	right?: boolean;
	asc?: boolean;
}[] = [
	{ id: "owner", label: "Owner", key: "owner", asc: true },
	{ id: "dest", label: "Destination", key: "peerName", asc: true },
	{ id: "port", label: "Port", key: "port", asc: true },
	{ id: "down", label: "↓ Received", key: "bytesIn", right: true },
	{ id: "up", label: "↑ Sent", key: "bytesOut", right: true },
	{ id: "conns", label: "Conns", key: "connections", right: true },
	{ id: "first", label: "First seen", key: "firstSeen", asc: true },
	{ id: "last", label: "Last seen", key: "lastSeen", asc: true },
	{ id: "new", label: "New", key: "isNew" },
];

const SHOWN = 12;

function OwnerCell({ r }: { r: FlowRow }) {
	return (
		<span className="nf-owner">
			<span className="nf-tile">
				<Icon name={OWNER_ICON[r.ownerKind]} />
			</span>
			<b title={r.owner}>{r.ownerLabel}</b>
		</span>
	);
}

function DestChip({ r, totals }: { r: FlowRow; totals: boolean }) {
	if (totals)
		return (
			<span
				className={`nf-src scope${r.scope === "tailscale" ? " ts" : r.scope === "tunnel" ? " tun" : ""}`}
			>
				totals
			</span>
		);
	return <SourceChip marker={r} />;
}

const arrow = (r: FlowRow) => (
	<span
		className={`nf-arr ${r.direction}`}
		title={
			r.direction === "in" ? "In: they contact us" : "Out: we contact them"
		}
	>
		{r.direction === "in" ? "↓" : "↑"}
	</span>
);

function Bytes({ v, max, off }: { v: number; max: number; off: boolean }) {
	if (off) return <span className="nf-by z">—</span>;
	if (v < 1) return <span className="nf-by z">0 B</span>;
	const w = Math.max(6, (Math.sqrt(v) / max) * 100);
	return (
		<span className="nf-by" style={{ ["--w" as string]: `${w.toFixed(0)}%` }}>
			{fmtBytes(v)}
		</span>
	);
}

const lastSeen = (r: FlowRow, now: number) =>
	now - r.lastSeen < 60_000 ? (
		<span className="ok-t">now</span>
	) : (
		fmtAgo(r.lastSeen, now)
	);

/**
 * The destinations: a sortable table, 12 rows at first, with the rest on a click. A row opens to its history, name, IP, place and
 * the owner's page. On a phone each row is a card. Hovering a row lights its dot on the globe.
 */
export function FlowTable({
	rows,
	total,
	filters,
	onSort,
	onClear,
	now,
	bytesOff,
	phone,
	highlightId,
	onHighlight,
}: {
	rows: FlowRow[];
	total: number;
	filters: Filters;
	onSort: (key: keyof FlowRow, defaultAsc: boolean) => void;
	onClear: () => void;
	now: number;
	bytesOff: boolean;
	phone: boolean;
	highlightId: string | null;
	onHighlight: (id: string | null) => void;
}) {
	const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
	const [more, setMore] = useState(false);
	const toggle = (k: string) =>
		setOpen((prev) => {
			const next = new Set(prev);
			if (!next.delete(k)) next.add(k);
			return next;
		});
	const shown = more ? rows : rows.slice(0, SHOWN);
	const maxIn = Math.max(1e-9, ...rows.map((r) => Math.sqrt(r.bytesIn)));
	const maxOut = Math.max(1e-9, ...rows.map((r) => Math.sqrt(r.bytesOut)));
	const totals = (r: FlowRow) =>
		filters.range === "90d" && r.direction === "in";

	return (
		<section className="nf-panel" aria-label="Destinations">
			<div className="nf-panel-h">
				<span className="nf-eyebrow">Destinations</span>
				<span className="sub">{total} flows · click a row for details</span>
			</div>
			{rows.length === 0 ? (
				<div className="nf-empty">
					<Icon name="search" />
					<b>No flows match these filters</b>
					<span>Try a longer history, or clear the filters.</span>
					<Button size="sm" onClick={onClear}>
						Clear filters
					</Button>
				</div>
			) : phone ? (
				<div className="nf-cards">
					{shown.map((r) => {
						const k = rowKey(r);
						const isOpen = open.has(k);
						return (
							<div
								key={k}
								className={`nf-c ${r.direction}${markerIdOf(r) === highlightId ? " is-hl" : ""}`}
							>
								<button
									type="button"
									className="nf-c-main"
									aria-expanded={isOpen}
									onClick={() => toggle(k)}
									style={{ width: "100%", textAlign: "left" }}
								>
									<div className="l1">
										{arrow(r)}
										<span className="hn">{r.peerName || r.peerIp}</span>
										{r.isNew ? <span className="nf-new-b">New</span> : null}
									</div>
									<div className="l2">
										<OwnerCell r={r} />
										{totals(r) ? null : <SourceChip marker={r} />}
										<span className="nf-mono">{r.port}</span>
									</div>
									<div className="l3">
										{bytesOff ? (
											<span>{fmtCount(r.connections)} conn</span>
										) : (
											<>
												<span>↓ {fmtBytes(r.bytesIn)}</span>
												<span>↑ {fmtBytes(r.bytesOut)}</span>
												<span>{fmtCount(r.connections)} conn</span>
											</>
										)}
										<span className="nf-dim">
											{fmtAgo(r.lastSeen, now) === "now"
												? "now"
												: fmtAgo(r.lastSeen, now)}
										</span>
									</div>
								</button>
								{isOpen ? (
									<FlowRowDetail
										row={r}
										filters={filters}
										now={now}
										bytesOff={bytesOff}
										totals={totals(r)}
									/>
								) : null}
							</div>
						);
					})}
				</div>
			) : (
				<div className="nf-tbl-scroll">
					<table className="nf-t">
						<thead>
							<tr>
								{COLUMNS.map((c) => {
									const sorted = filters.sort.by === c.key;
									return (
										<th
											key={c.id}
											className={c.right ? "r" : undefined}
											aria-sort={
												sorted
													? filters.sort.dir === "asc"
														? "ascending"
														: "descending"
													: undefined
											}
										>
											<button
												type="button"
												onClick={() => onSort(c.key, c.asc ?? false)}
											>
												{c.label}
												<Icon
													name={
														sorted
															? filters.sort.dir === "asc"
																? "arrow-up"
																: "arrow-down"
															: "chevrons-up-down"
													}
												/>
											</button>
										</th>
									);
								})}
							</tr>
						</thead>
						<tbody>
							{shown.map((r) => {
								const k = rowKey(r);
								const isOpen = open.has(k);
								return (
									<Fragment key={k}>
										{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the destination cell holds the keyboard-reachable button; a click anywhere on the row does the same for the pointer */}
										<tr
											className={`nf-r ${r.direction}${isOpen ? " open" : ""}${markerIdOf(r) === highlightId ? " is-hl" : ""}`}
											onClick={(e) => {
												if ((e.target as HTMLElement).closest("a,button"))
													return;
												toggle(k);
											}}
											onMouseEnter={() => onHighlight(markerIdOf(r))}
											onMouseLeave={() => onHighlight(null)}
										>
											<td>
												<OwnerCell r={r} />
											</td>
											<td>
												<div className="nf-dest">
													<button
														type="button"
														className="exp"
														aria-expanded={isOpen}
														aria-label={`${isOpen ? "Hide" : "Show"} details of ${r.peerName || r.peerIp}`}
														onClick={() => toggle(k)}
													>
														<Icon
															name="chevron-down"
															size="xs"
															className="chev"
														/>
														{arrow(r)}
														<span className="hn" title={r.peerName || r.peerIp}>
															{r.peerName || r.peerIp}
														</span>
													</button>
													<DestChip r={r} totals={totals(r)} />
												</div>
											</td>
											<td className="nf-mono nf-dim">
												{totals(r) ? "various" : `${r.port}/${r.proto}`}
											</td>
											<td className="r">
												<Bytes v={r.bytesIn} max={maxIn} off={bytesOff} />
											</td>
											<td className="r">
												<Bytes v={r.bytesOut} max={maxOut} off={bytesOff} />
											</td>
											<td className="r nf-mono">{fmtCount(r.connections)}</td>
											<td className="dim" title={fmtClock(r.firstSeen)}>
												{fmtAgo(r.firstSeen, now)}
											</td>
											<td
												className={
													now - r.lastSeen < 60_000 ? undefined : "dim"
												}
											>
												{lastSeen(r, now)}
											</td>
											<td>
												{r.isNew ? <span className="nf-new-b">New</span> : null}
											</td>
										</tr>
										{isOpen ? (
											<tr className={`nf-x ${r.direction}`}>
												<td colSpan={9}>
													<FlowRowDetail
														row={r}
														filters={filters}
														now={now}
														bytesOff={bytesOff}
														totals={totals(r)}
													/>
												</td>
											</tr>
										) : null}
									</Fragment>
								);
							})}
						</tbody>
					</table>
				</div>
			)}
			{rows.length > SHOWN ? (
				<div className="nf-t-more">
					<span>
						Showing {shown.length} of {rows.length}
					</span>
					<button
						type="button"
						className="nf-link"
						onClick={() => setMore((v) => !v)}
					>
						{more ? "Show fewer" : `Show all ${rows.length}`}
					</button>
				</div>
			) : null}
		</section>
	);
}
