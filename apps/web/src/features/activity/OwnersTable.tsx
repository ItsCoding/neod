import type { ActivityRow, ActivitySeries } from "@neo/shared";
import { type ReactNode, useMemo, useState } from "react";
import { ColourDot } from "@/components/ColourDot";
import { Spark } from "@/components/charts/Spark";
import { NavLink } from "@/components/shell/nav";
import { Input } from "@/components/ui/fields";
import { Status } from "@/components/ui/status-dot";
import {
	type Column,
	ResponsiveTable,
	type SortState,
	Tile,
} from "@/components/ui/table";
import { useMachineColourByName } from "@/features/machines/useMachineColours";
import { bytes, CONTAINER_IO_NOTE, hrefOf, percent, rate } from "./format";

type SortKey = "name" | "cpu" | "memory" | "disk" | "network";

const VALUE: Record<Exclude<SortKey, "name">, (r: ActivityRow) => number> = {
	cpu: (r) => r.cpuPct,
	memory: (r) => r.memBytes,
	disk: (r) => r.ioReadBps + r.ioWriteBps,
	network: (r) => r.netRxBps + r.netTxBps,
};

/** Rows ordered by a column; a name sorts alphabetically, a number from large to small first. */
export function sortRows(
	rows: readonly ActivityRow[],
	sort: SortState,
): ActivityRow[] {
	const dir = sort.dir === "asc" ? 1 : -1;
	return [...rows].sort((a, b) => {
		const delta =
			sort.key === "name"
				? a.name.localeCompare(b.name)
				: VALUE[sort.key as Exclude<SortKey, "name">](a) -
					VALUE[sort.key as Exclude<SortKey, "name">](b);
		return delta === 0 ? a.name.localeCompare(b.name) : dir * delta;
	});
}

const stateKind = (state: string | null) =>
	state === "running"
		? ("running" as const)
		: state === "paused" || state === "restarting"
			? ("warn" as const)
			: ("stopped" as const);

/**
 * A sortable, searchable table of containers or machines with a sparkline of CPU over the last hour; a card list on a phone.
 * Names link to the stack or machine page.
 */
export function OwnersTable({
	rows,
	series,
	icon,
	noun,
	empty,
	subOf,
	breakdownHref,
}: {
	rows: readonly ActivityRow[];
	series: ActivitySeries[] | undefined;
	icon: "layers" | "monitor";
	/** "container" or "machine", for the search label and the empty text. */
	noun: string;
	empty: ReactNode;
	subOf: (row: ActivityRow) => string | undefined;
	/** The breakdown screen a click on the row opens; the name still links to the owner's own page. */
	breakdownHref: (row: ActivityRow) => string | undefined;
}) {
	const [sort, setSort] = useState<SortState>({ key: "cpu", dir: "desc" });
	const [query, setQuery] = useState("");
	const trend = useMemo(
		() =>
			new Map(
				(series ?? []).map((s) => [s.key, s.points.map((p) => p.cpuPct)]),
			),
		[series],
	);
	const shown = useMemo(() => {
		const q = query.trim().toLowerCase();
		const filtered = q
			? rows.filter((r) =>
					[r.name, r.stack ?? "", r.service ?? ""].some((t) =>
						t.toLowerCase().includes(q),
					),
				)
			: rows;
		return sortRows(filtered, sort);
	}, [rows, query, sort]);

	const colourOf = useMachineColourByName(
		noun === "machine" && rows.length > 0,
	);
	const nameOf = (r: ActivityRow) => {
		const href = hrefOf(r);
		const name = href ? <NavLink href={href}>{r.name}</NavLink> : r.name;
		if (r.kind !== "vm") return name;
		return (
			<>
				<ColourDot color={colourOf(r.name)} />
				{name}
			</>
		);
	};
	const sparkOf = (r: ActivityRow) => {
		const data = trend.get(r.key);
		return data && data.length > 1 ? (
			<Spark
				data={data}
				max={Math.max(5, ...data) * 1.15}
				ariaLabel={`CPU of ${r.name}, last hour`}
			/>
		) : (
			<span className="dim">-</span>
		);
	};
	const columns: Column<ActivityRow>[] = [
		{
			key: "name",
			label: noun === "machine" ? "Machine" : "Container",
			sortable: true,
			render: (r) => (
				<div className="cell-name">
					<Tile icon={icon} />
					<div className="name-2">
						<b>{nameOf(r)}</b>
						{subOf(r) ? <span>{subOf(r)}</span> : null}
					</div>
				</div>
			),
		},
		{
			key: "state",
			label: "State",
			render: (r) =>
				r.state ? <Status kind={stateKind(r.state)}>{r.state}</Status> : null,
		},
		{
			key: "cpu",
			label: "CPU",
			align: "r",
			sortable: true,
			render: (r) => percent(r.cpuPct),
		},
		{
			key: "memory",
			label: "Memory",
			align: "r",
			sortable: true,
			render: (r) => bytes(r.memBytes),
		},
		{
			key: "disk",
			label: "Disk I/O",
			align: "r",
			sortable: true,
			render: (r) => rate(r.ioReadBps + r.ioWriteBps),
		},
		{
			key: "network",
			label: "Network",
			align: "r",
			sortable: true,
			render: (r) => rate(r.netRxBps + r.netTxBps),
		},
		{
			key: "trend",
			label: "Last hour",
			width: "120px",
			render: sparkOf,
		},
	];

	return (
		<div className="act-owners">
			<div className="act-search">
				<Input
					type="search"
					aria-label={`Search ${noun}s`}
					placeholder={`Search ${noun}s`}
					value={query}
					onChange={(e) => setQuery(e.target.value)}
				/>
			</div>
			<ResponsiveTable
				columns={columns}
				rows={shown}
				rowKey={(r) => `${r.kind}:${r.key}`}
				rowHref={breakdownHref}
				sort={sort}
				onSort={setSort}
				empty={rows.length === 0 ? empty : undefined}
				lead={() => <Tile icon={icon} />}
				title={(r) => nameOf(r)}
				sub={(r) =>
					`${[subOf(r), r.state].filter(Boolean).join(" · ")}${subOf(r) || r.state ? " · " : ""}CPU ${percent(r.cpuPct)} · ${bytes(r.memBytes)}`
				}
				trail={(r) => sparkOf(r)}
			/>
			{noun === "container" && rows.length > 0 ? (
				<p className="dim act-note">{CONTAINER_IO_NOTE}</p>
			) : null}
		</div>
	);
}
