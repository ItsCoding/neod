import type { Machine } from "@neo/shared";
import { useEffect, useMemo, useState } from "react";
import "./machines.css";
import { NavLink } from "@/components/shell/nav";
import { Chip } from "@/components/ui/badge";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { PageHeader } from "@/components/ui/page-header";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Tabs } from "@/components/ui/tabs";
import { CapacityCard } from "@/features/machines/CapacityCard";
import { useMachinesChrome } from "@/features/machines/chrome";
import { formatMemoryMiB } from "@/features/machines/format";
import {
	byRunningThenName,
	isOffline,
	isRunningLike,
} from "@/features/machines/list-model";
import { OfflineBoxesBanner } from "@/features/machines/MachineBox";
import { MachineCards } from "@/features/machines/MachineCards";
import "@/components/box-chip.css";
import { useSettleMove } from "@/features/home/SettleMoveDialog";
import { MachineTable } from "@/features/machines/MachineTable";
import { MoveNotices } from "@/features/machines/move/MoveNotices";
import { originalRows } from "@/features/machines/move/model";
import { useMoves } from "@/features/machines/move/useMoves";
import { usePowerControl } from "@/features/machines/PowerButtons";
import { useCapacity, useIsoList } from "@/features/machines/queries";
import { useMachines, useNow } from "@/features/machines/useMachines";
import { useWideLayout } from "@/features/native/app-host";
import { useScreen } from "@/features/native/ScreenChrome";

type Filter = "all" | "running" | "stopped" | "offline";

// a machine of a box that is away is neither running nor stopped: nothing is known of it now, so it has its own filter
const matchesFilter = (m: Machine, filter: Filter) =>
	filter === "all" ||
	(filter === "running"
		? isRunningLike(m)
		: filter === "offline"
			? isOffline(m)
			: !isRunningLike(m) && !isOffline(m));

const matchesQuery = (m: Machine, query: string) => {
	const needle = query.trim().toLowerCase();
	if (!needle) return true;
	return [m.name, m.title ?? "", m.os.label, m.ip ?? ""]
		.join(" ")
		.toLowerCase()
		.includes(needle);
};

export function MachinesPage() {
	const desktop = useWideLayout();
	const { machines, status, error, retry } = useMachines();
	const capacity = useCapacity();
	const isoList = useIsoList();
	const now = useNow();
	const { request, dialog } = usePowerControl();
	const moves = useMoves();
	const settle = useSettleMove();
	const { boxes } = moves;
	// the originals that moves keep are listed too, on the box they are on
	const originals = boxes.multi ? originalRows(moves.originals, machines) : [];
	const [chosenFilter, setFilter] = useState<Filter>("all");
	const [boxFilter, setBoxFilter] = useState<string>("all");
	const [query, setQuery] = useState("");
	// a box that is gone (removed while it was the filter) is the same as no filter
	const activeBox =
		boxes.multi && boxes.byId.has(boxFilter) ? boxFilter : "all";
	// the same for "Offline" once the box is back: the chip is gone, so the filter is too
	const filter: Filter =
		chosenFilter === "offline" && !machines.some(isOffline)
			? "all"
			: chosenFilter;
	// ...and it is dropped for good, so a box that goes away later does not open the list filtered to Offline
	useEffect(() => {
		if (chosenFilter === "offline" && filter === "all") setFilter("all");
	}, [chosenFilter, filter]);

	const visible = useMemo(
		() =>
			// Running machines first, each group by name (the click dummy's order).
			machines
				.filter(
					(m) =>
						matchesFilter(m, filter) &&
						matchesQuery(m, query) &&
						(activeBox === "all" || m.box === activeBox),
				)
				.sort(byRunningThenName),
		[machines, filter, query, activeBox],
	);
	// an original is neither running nor stopped: it shows under All
	const needle = query.trim().toLowerCase();
	const keptRows = originals
		.filter(
			(o) =>
				filter === "all" &&
				o.name.toLowerCase().includes(needle) &&
				(activeBox === "all" || o.fromBox === activeBox),
		)
		.map((original) => ({ original, ...moves.originalMenu(original) }));
	const total = machines.length + originals.length;
	const counts: Record<Filter, number> = {
		all: total,
		running: machines.filter(isRunningLike).length,
		stopped: machines.filter((m) => matchesFilter(m, "stopped")).length,
		offline: machines.filter(isOffline).length,
	};
	const filterOptions: { value: Filter; label: string }[] = [
		{ value: "all", label: "All" },
		{ value: "running", label: "Running" },
		{ value: "stopped", label: "Stopped" },
		// only while a box is away
		...(counts.offline > 0
			? [{ value: "offline" as const, label: "Offline" }]
			: []),
	];

	const subtitle = [
		`${machines.length} ${machines.length === 1 ? "machine" : "machines"}`,
		`${counts.running} running`,
		...(originals.length > 0
			? [
					`${originals.length} ${originals.length === 1 ? "original" : "originals"} kept`,
				]
			: []),
		// the capacity read is this box's: next to the count of every box it would be untrue, so with two boxes the card says it ("On <box>:")
		...(capacity.data &&
		!boxes.multi &&
		machines.every((m) => m.box === "local")
			? [
					`${capacity.data.assignedVcpus} of ${capacity.data.threads} threads assigned`,
					`${formatMemoryMiB(capacity.data.assignedMemoryMiB)} of ${formatMemoryMiB(capacity.data.memoryMiB)} RAM assigned`,
				]
			: []),
	].join(" · ");

	const isoCount = isoList.data?.length;

	const chrome = useMachinesChrome();
	useScreen({
		title: "Machines",
		subtitle,
		actions: [
			{
				id: "new",
				label: "New machine",
				icon: "plus",
				href: "/machines/new",
				primary: true,
			},
		],
	});

	return (
		<>
			{chrome.native ? null : (
				<PageHeader
					title="Machines"
					subtitle={subtitle}
					primary={
						<Button variant="primary" icon="plus" asChild>
							<NavLink href="/machines/new">New machine</NavLink>
						</Button>
					}
				/>
			)}
			{chrome.ownTabs ? (
				<Tabs
					label="Machines and library"
					className="tabs-flush"
					value="machines"
					items={[
						{
							id: "machines",
							label: "Machines",
							href: "/machines",
							count: machines.length,
						},
						{
							id: "library",
							label: "ISO library",
							href: "/machines/library",
							count: isoCount,
						},
					]}
				/>
			) : null}

			{status === "reconnecting" && machines.length > 0 ? (
				<p className="dim t12" role="status">
					Reconnecting to the host. The list shows the last known state.
				</p>
			) : null}

			<MoveNotices moves={moves} settle={settle} />
			{settle.dialog}

			{total === 0 ? (
				error ? (
					<Banner
						kind="error"
						title="Could not load the machines"
						action={<RetryButton onClick={retry} />}
					>
						{error.message ||
							"The host did not answer. Check that it is running, then try again."}
					</Banner>
				) : status === "loading" ? (
					<Skeleton kind="rows" lines={3} />
				) : (
					<Card>
						<Empty
							icon="monitor"
							title="No machines yet"
							text="Create your first virtual machine from an ISO, a disk image or by cloning. They run on KVM, so they are fast."
							actions={
								<>
									<Button variant="primary" icon="plus" asChild>
										<NavLink href="/machines/new">New machine</NavLink>
									</Button>
									<Button icon="cd" asChild>
										<NavLink href="/machines/library">Open ISO library</NavLink>
									</Button>
								</>
							}
						/>
					</Card>
				)
			) : (
				<>
					<div className="mch-toolbar">
						{desktop ? (
							<Segmented
								label="Filter machines"
								value={filter}
								onValueChange={(value) => setFilter(value as Filter)}
								options={filterOptions.map((o) => ({
									...o,
									count: counts[o.value],
								}))}
							/>
						) : (
							<fieldset className="chips">
								<legend className="sr-only">Filter machines</legend>
								{filterOptions.map((o) => (
									<Chip
										key={o.value}
										pressed={filter === o.value}
										count={counts[o.value]}
										onClick={() => setFilter(o.value)}
									>
										{o.label}
									</Chip>
								))}
							</fieldset>
						)}
						{boxes.multi ? (
							<fieldset className="chips mch-boxes">
								<legend className="sr-only">Filter by box</legend>
								<Chip
									pressed={activeBox === "all"}
									count={total}
									onClick={() => setBoxFilter("all")}
								>
									All boxes
								</Chip>
								{boxes.boxes.map((box) => (
									<Chip
										key={box.id}
										color={box.color}
										pressed={activeBox === box.id}
										count={
											machines.filter((m) => m.box === box.id).length +
											originals.filter((o) => o.fromBox === box.id).length
										}
										onClick={() => setBoxFilter(box.id)}
									>
										{box.name}
									</Chip>
								))}
							</fieldset>
						) : null}
						<div className="mch-search">
							<Input
								type="search"
								name="q"
								icon="search"
								value={query}
								placeholder="Search machines…"
								aria-label="Search machines"
								onChange={(event) => setQuery(event.target.value)}
							/>
						</div>
					</div>

					<OfflineBoxesBanner machines={machines} boxes={boxes} />
					{visible.length === 0 && keptRows.length === 0 ? (
						<Card>
							<Empty
								icon="search"
								title="No machines match"
								text={
									query
										? `Nothing matches “${query.trim()}”.`
										: `No machines are ${filter === "all" ? "shown" : filter}.`
								}
								actions={
									<Button
										onClick={() => {
											setFilter("all");
											setBoxFilter("all");
											setQuery("");
										}}
									>
										Clear filters
									</Button>
								}
							/>
						</Card>
					) : desktop ? (
						<MachineTable
							rows={visible}
							now={now}
							request={request}
							boxes={boxes}
							extra={moves.menuFor}
							originals={keptRows}
						/>
					) : (
						<MachineCards
							rows={visible}
							now={now}
							request={request}
							boxes={boxes}
							extra={moves.menuFor}
							originals={keptRows}
						/>
					)}

					{capacity.data ? (
						<CapacityCard
							capacity={capacity.data}
							boxName={boxes.multi ? boxes.byId.get("local")?.name : undefined}
							machinesBytes={machines
								// the card is about this box: with a second box its machines do not count here
								.filter((m) => m.box === "local")
								.reduce((sum, m) => sum + m.diskAllocationBytes, 0)}
						/>
					) : null}
				</>
			)}
			{dialog}
			{moves.dialog}
		</>
	);
}
