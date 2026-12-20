import type { ProcessRow, ProcSort } from "@neo/shared";
import { useMemo, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Segmented } from "@/components/ui/segmented";
import {
	type Column,
	MiniBar,
	ResponsiveTable,
	type SortState,
} from "@/components/ui/table";
import { formatSize } from "@/features/docker/format";
import {
	filterRows,
	formatCpu,
	SCOPE_KIND,
	type Sort,
	type SortKey,
	scopeText,
	sortRows,
} from "./rows";
import { useProcesses } from "./useProcesses";
import "./processes.css";

const BY: Record<ProcSort, SortKey> = { cpu: "cpu", mem: "mem" };

/**
 * The Processes tab of the Activity app: the busiest processes of the host with their owner and where they live (a
 * service, a container, a VM), updated every few seconds while the tab is in front. Read-only: nothing here can stop or
 * change a process. The helper ranks and cuts the list (100 rows); sorting by another column and the search work on those.
 */
export function ProcessesTab() {
	const [rank, setRank] = useState<ProcSort>("cpu");
	const [sort, setSort] = useState<Sort>({ key: "cpu", dir: "desc" });
	const [query, setQuery] = useState("");
	const live = useProcesses(rank);
	const rows = live.top?.processes ?? [];
	const shown = useMemo(
		() => sortRows(filterRows(rows, query), sort),
		[rows, query, sort],
	);

	const chooseRank = (next: ProcSort) => {
		setRank(next);
		setSort({ key: BY[next], dir: "desc" });
	};

	const cores = live.top?.cpuCount ?? 1;
	const memTotal = live.top?.memTotalBytes ?? 0;

	const columns: Column<ProcessRow>[] = [
		{
			key: "name",
			label: "Process",
			sortable: true,
			render: (p) => (
				<div className="name-2 prc-name">
					<b className="mono">{p.name}</b>
					<span className="mono prc-cmd" title={p.command}>
						{p.command}
					</span>
				</div>
			),
		},
		{
			key: "user",
			label: "User",
			sortable: true,
			width: "110px",
			render: (p) => <span className="mono t12">{p.user}</span>,
		},
		{
			key: "scope",
			label: "Where",
			sortable: true,
			width: "210px",
			render: (p) => (
				<span className="prc-scope" title={scopeText(p)}>
					<span className="prc-kind">{SCOPE_KIND[p.scope.kind]}</span>
					{p.scope.kind === "host" ? null : (
						<span className="mono t12 prc-scope-name">{p.scope.name}</span>
					)}
				</span>
			),
		},
		{
			key: "cpu",
			label: "CPU",
			sortable: true,
			align: "r",
			width: "110px",
			render: (p) => (
				<MiniBar
					pct={Math.min(100, (p.cpuPct / cores) * 2)}
					label={formatCpu(p.cpuPct)}
				/>
			),
		},
		{
			key: "mem",
			label: "Memory",
			sortable: true,
			align: "r",
			width: "120px",
			render: (p) => (
				<MiniBar
					pct={memTotal > 0 ? Math.min(100, (p.rssBytes / memTotal) * 200) : 0}
					label={formatSize(p.rssBytes)}
				/>
			),
		},
		{
			key: "pid",
			label: "PID",
			sortable: true,
			align: "r",
			width: "80px",
			render: (p) => <span className="mono t12 dim">{p.pid}</span>,
		},
	];

	const onSort = (next: SortState) =>
		setSort({ key: next.key as SortKey, dir: next.dir });

	let body: React.ReactNode;
	if (live.refused) {
		body = (
			<Empty
				icon="cpu"
				title="The process list was not opened"
				text={live.refused}
				actions={<Button onClick={live.retry}>Try again</Button>}
			/>
		);
	} else if (live.unavailable) {
		body = (
			<Empty
				icon="cpu"
				title="The process list is not available"
				text={live.unavailable}
			/>
		);
	} else if (!live.top) {
		body = (
			<Card>
				<p className="dim">Reading the process list…</p>
			</Card>
		);
	} else {
		body = (
			<ResponsiveTable
				rows={shown}
				rowKey={(p) => String(p.pid)}
				columns={columns}
				sort={sort as SortState}
				onSort={onSort}
				title={(p) => <span className="mono">{p.name}</span>}
				sub={(p) => (
					<span className="mono prc-cmd" title={p.command}>
						{p.command}
					</span>
				)}
				trail={(p) => (
					<span className="mono t12 prc-trail">
						{formatCpu(p.cpuPct)}
						<span className="dim"> · {formatSize(p.rssBytes)}</span>
					</span>
				)}
				empty={
					<Empty
						icon="search"
						title="No process matches"
						text={`Nothing in the ${rows.length} listed processes contains "${query.trim()}".`}
						actions={<Button onClick={() => setQuery("")}>Clear search</Button>}
					/>
				}
			/>
		);
	}

	return (
		<section className="prc" aria-label="Processes">
			<div className="prc-tools">
				<div className="prc-search">
					<Input
						type="search"
						icon="search"
						value={query}
						placeholder="Search name, command, user, container…"
						aria-label="Search processes"
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<Segmented
					label="Rank by"
					value={rank}
					onValueChange={(v) => chooseRank(v as ProcSort)}
					options={[
						{ value: "cpu", label: "Top by CPU" },
						{ value: "mem", label: "Top by memory" },
					]}
				/>
			</div>
			{live.stale ? (
				<div className="mt12">
					<Banner kind="warn" title="Showing the last list">
						The host did not answer the latest request. This list is a few
						seconds old and updates when it answers again.
					</Banner>
				</div>
			) : null}
			{live.conn === "reconnecting" ? (
				<div className="mt12">
					<Banner kind="info" title="Reconnecting">
						The connection to neod dropped; the list updates when it is back.
					</Banner>
				</div>
			) : null}
			<div className="mt12">{body}</div>
			{live.top ? (
				<p className="prc-note dim t12">
					The {rows.length} busiest of {live.top.totalProcesses} processes
					{live.top.truncated ? " (the host has more than it can list)" : ""}.
					CPU is the share of one core over the last{" "}
					{(live.top.windowMs / 1000).toFixed(1)} s, so 100% is one full core
					(this machine has {cores}). Command lines are shortened, and passwords
					and tokens in them are hidden when they can be recognised.
				</p>
			) : null}
		</section>
	);
}
