import type { Container } from "@neo/shared";
import { useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Status } from "@/components/ui/status-dot";
import { MiniBar, Table } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import {
	awayReason,
	BoxConfirmDialog,
	boxName,
	boxOf,
	DockerBoxFilter,
	DockerBoxNotes,
	held,
	keyOf,
	onBox,
	useBoxFilter,
} from "@/features/docker/boxes";
import {
	CONTAINER_PENDING_TEXT,
	type ContainerOp,
	useContainerActions,
} from "@/features/docker/container-actions";
import { moveDataHref, useDataPlaces } from "@/features/docker/data/queries";
import {
	containerBadge,
	containerLogsHref,
	formatSize,
	isProblem,
	stackHref,
} from "@/features/docker/format";
import { StackChip } from "@/features/docker/lists/StackChip";
import { Stat } from "@/features/docker/lists/Stat";
import { canOpenShell, useOpenShell } from "@/features/docker/open-shell";
import { useContainers } from "@/features/docker/queries";
import { messageOf } from "@/features/docker/useStacks";
import { MachineBoxChip } from "@/features/machines/MachineBox";
import { useMachineBoxes } from "@/features/machines/useMachineBoxes";
import { useWideLayout } from "@/features/native/app-host";

type Filter = "all" | "running" | "stopped" | "problem";
type Op = Exclude<ContainerOp, "remove">;

const isUp = (c: Container) =>
	c.state === "running" || c.state === "restarting";

/** A container Docker can remove without stopping it first. */
const isRemovable = (c: Container) => !isUp(c) && c.state !== "paused";

const OP_WORDS: Record<Op, { verb: string; doing: string; done: string }> = {
	restart: { verb: "Restart", doing: "Restarting", done: "restarted" },
	stop: { verb: "Stop", doing: "Stopping", done: "stopped" },
	start: { verb: "Start", doing: "Starting", done: "started" },
};

const plural = (n: number) => `${n} container${n === 1 ? "" : "s"}`;

/** `away`: nothing is known of the container now, so it is only under "All". */
const matches = (
	c: Container,
	filter: Filter,
	query: string,
	away: boolean,
) => {
	const q = query.trim().toLowerCase();
	if (q && !`${c.name} ${c.image} ${c.stack ?? ""}`.toLowerCase().includes(q))
		return false;
	if (away && filter !== "all") return false;
	if (filter === "running") return c.state === "running";
	if (filter === "stopped")
		return c.state === "exited" || c.state === "created";
	if (filter === "problem") return isProblem(c);
	return true;
};

/** Host ports are never published (D5): a container shows its direct port, or none. */
const portsOf = (c: Container) => c.ports.join(", ");

export function ContainersPage() {
	const containers = useContainers();
	const wide = useWideLayout();
	const toast = useToast();
	const go = useGo();
	const openShell = useOpenShell();
	const { run, pending } = useContainerActions();
	const [filter, setFilter] = useState<Filter>("all");
	const [query, setQuery] = useState("");
	const [selected, setSelected] = useState<string[]>([]);
	/** A bulk action that is being asked about, with the containers its dialog was opened with. */
	const [confirm, setConfirm] = useState<{
		op: Op;
		list: Container[];
	} | null>(null);
	const [removing, setRemoving] = useState<Container | null>(null);
	/** "Restarting 3 of 8": how far a bulk run is, shown in its dialog while it runs. */
	const [progress, setProgress] = useState<{
		finished: number;
		total: number;
	} | null>(null);

	const boxes = useMachineBoxes();
	const {
		filter: boxFilter,
		setFilter: setBoxFilter,
		inFilter,
	} = useBoxFilter(boxes);

	const all = containers.data ?? [];
	/** Why a container cannot be used now (its box is away). */
	const away = (c: Container) => awayReason(c, boxes);
	const rows = all.filter(
		(c) => inFilter(c) && matches(c, filter, query, Boolean(away(c))),
	);
	// a selection is by box and id, and only of what can be used in the box that is shown
	const picked = all.filter(
		(c) => selected.includes(keyOf(c)) && inFilter(c) && !away(c),
	);
	const chosen = picked.map(keyOf);
	const toggle = (key: string, on: boolean) =>
		setSelected(on ? [...chosen, key] : chosen.filter((x) => x !== key));
	const usable = rows.filter((c) => !away(c));
	const allOn =
		usable.length > 0 && usable.every((c) => chosen.includes(keyOf(c)));
	/** A container's name, with its box when it is not on this server. */
	const named = (c: Container) =>
		boxOf(c) === "local" ? c.name : `${c.name} (${boxName(c, boxes)})`;
	const boxChip = (c: Container) => (
		<MachineBoxChip machine={{ box: boxOf(c) }} boxes={boxes} />
	);

	/**
	 * The bulk run (design rules 2 and 6): the dialog stays open while it runs, says how far it is, and keeps the containers that
	 * failed selected. A failure ends in the dialog's inline error; the dialog closes only when every container was done.
	 */
	const bulk = async (op: Op, list: Container[], left: string[]) => {
		setProgress({ finished: 0, total: list.length });
		const stayed = left.length
			? `Not ${OP_WORDS[op].done}: ${left.join(", ")}.`
			: "";
		try {
			const result = await run(list, op, {
				silent: true,
				onProgress: (finished, total) => setProgress({ finished, total }),
			});
			setSelected(result.failed.map((f) => keyOf(f.container)));
			const first = result.failed[0];
			if (first) {
				setConfirm({ op, list: result.failed.map((f) => f.container) });
				const reason = `${named(first.container)}: ${messageOf(first.error)}`;
				throw new Error(
					`${result.failed.length} of ${list.length} could not be ${OP_WORDS[op].done}. ${stayed ? `${reason.replace(/\.?$/, ".")} ${stayed}` : reason}`,
				);
			}
			toast(`${plural(list.length)} ${OP_WORDS[op].done}`, {
				kind: "success",
				...(stayed ? { sub: stayed } : {}),
			});
		} finally {
			setProgress(null);
		}
	};

	const canMove = useDataPlaces().length > 0;
	const menu = (c: Container): MenuItem[] => [
		...(c.stack
			? [
					{
						label: "Open stack",
						icon: "arrow-up-right" as const,
						href: stackHref(c.stack),
					},
				]
			: []),
		{
			label: "View logs",
			icon: "file-text",
			href: containerLogsHref(c.id),
		},
		{
			label: "Open shell",
			icon: "terminal",
			disabled: !canOpenShell(c),
			onSelect: () => void openShell(c),
		},
		{ divider: true },
		{
			label: "Restart",
			icon: "restart",
			disabled: pending.has(keyOf(c)),
			onSelect: () => void run([c], "restart"),
		},
		isUp(c)
			? {
					label: "Stop",
					icon: "stop",
					disabled: pending.has(keyOf(c)),
					onSelect: () => void run([c], "stop"),
				}
			: {
					label: "Start",
					icon: "play",
					disabled: pending.has(keyOf(c)),
					onSelect: () => void run([c], "start"),
				},
		// the data belongs to the app, not to one container: the dialog says that all of it moves
		...(c.stack && canMove && (!c.box || c.box === "local")
			? [
					{
						label: "Move the app's data…",
						icon: "hard-drive" as const,
						href: moveDataHref(c.stack),
					},
				]
			: []),
		{ divider: true },
		{
			label: isRemovable(c) ? "Remove container…" : "Stop it to remove it",
			icon: "trash",
			danger: isRemovable(c),
			disabled: !isRemovable(c) || pending.has(keyOf(c)),
			onSelect: () => setRemoving(c),
		},
	];

	/** The row's menu; for a box that is away a button that says why there is none. */
	const actions = (c: Container) => {
		const reason = away(c);
		const label = `Actions for ${onBox(c.name, c, boxes)}`;
		return reason ? (
			<Button
				variant="ghost"
				size="sm"
				iconOnly
				className="kebab"
				icon="more-vertical"
				aria-label={label}
				disabledReason={reason}
			/>
		) : (
			<Kebab items={menu(c)} label={label} />
		);
	};

	/** The state cell: the pending word ("Restarting…") while a call runs for the row, else the container's state. */
	const stateOf = (c: Container) => {
		if (away(c)) return <Status kind="neutral">Offline</Status>;
		const op = pending.get(keyOf(c));
		if (op) return <Status kind="info">{CONTAINER_PENDING_TEXT[op]}</Status>;
		const b = containerBadge(c);
		return <Status kind={b.kind}>{b.label}</Status>;
	};

	if (containers.isError && all.length === 0) {
		return (
			<Banner
				kind="error"
				title="Could not load the containers"
				action={<RetryButton onClick={() => void containers.refetch()} />}
			>
				{messageOf(containers.error, "The host did not answer.")}
			</Banner>
		);
	}
	if (!containers.data) {
		return <Skeleton kind="rows" lines={5} />;
	}

	const empty = (
		<Empty
			icon="search"
			title="No containers match"
			text={`Clear the filters to see all ${all.length} containers.`}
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
	);

	// a dialog is about what it was opened with (`held`)
	const listed = new Map(all.map((c) => [keyOf(c), c]));
	const stillListed = (c: Container) => listed.get(keyOf(c));
	const asked = confirm && {
		op: confirm.op,
		asked: confirm.list.length,
		...held(confirm.list, stillListed, boxes, named),
	};
	const toRemove =
		removing &&
		held([removing], stillListed, boxes, named, (c) => {
			const now = stillListed(c);
			if (!now) return "gone";
			return isRemovable(now) ? undefined : "running again";
		});

	// nothing of a box that is away counts as running, stopped or in trouble
	const known = all.filter((c) => !away(c));
	const unknown = all.filter((c) => away(c));
	const running = known.filter((c) => c.state === "running").length;
	const problems = known.filter(isProblem).length;
	const stopped = known.filter(
		(c) => c.state === "exited" || c.state === "created",
	).length;
	const awayNames = [...new Set(unknown.map((c) => boxName(c, boxes)))].join(
		", ",
	);

	return (
		<>
			<div className="dkr-stats">
				<Stat
					k="Containers"
					v={all.length}
					sub={
						unknown.length
							? `${running} running · ${unknown.length} not known`
							: `${running} running`
					}
				/>
				<Stat
					k="Stopped"
					v={stopped}
					sub={unknown.length ? `${awayNames} not counted` : "not running now"}
				/>
				<Stat
					k="Problems"
					v={problems}
					sub={problems ? "restarting or unhealthy" : "none"}
					tone={problems ? "warn" : undefined}
				/>
			</div>
			<div className="dkr-tools mt16">
				<div className="dkr-search">
					<Input
						type="search"
						icon="search"
						value={query}
						placeholder="Search containers, images, stacks…"
						aria-label="Search containers"
						onChange={(e) => setQuery(e.target.value)}
					/>
				</div>
				<Segmented
					label="State filter"
					value={filter}
					onValueChange={(v) => setFilter(v as Filter)}
					options={[
						{ value: "all", label: "All" },
						{ value: "running", label: "Running" },
						{ value: "stopped", label: "Stopped" },
						{ value: "problem", label: "Problems" },
					]}
				/>
			</div>
			<DockerBoxFilter
				boxes={boxes}
				entries={all}
				value={boxFilter}
				onChange={setBoxFilter}
			/>
			<DockerBoxNotes
				boxes={boxes}
				entries={all}
				list="containers"
				filter={boxFilter}
			/>
			{chosen.length ? (
				<div className="dkr-bulkwrap">
					<div className="dkr-bulk" role="toolbar" aria-label="Bulk actions">
						<b>{chosen.length} selected</b>
						<span className="grow" />
						<Button
							size="sm"
							icon="restart"
							onClick={() => setConfirm({ op: "restart", list: picked })}
						>
							Restart
						</Button>
						<Button
							size="sm"
							icon="stop"
							onClick={() => setConfirm({ op: "stop", list: picked })}
						>
							Stop
						</Button>
						<Button
							size="sm"
							icon="play"
							onClick={() => setConfirm({ op: "start", list: picked })}
						>
							Start
						</Button>
						<Button size="sm" variant="ghost" onClick={() => setSelected([])}>
							Clear
						</Button>
					</div>
				</div>
			) : null}
			<div className={boxes.multi ? "mt12 bx-tbl" : "mt12"}>
				{wide ? (
					<Table
						rows={rows}
						rowKey={keyOf}
						rowHref={(c) => (c.stack ? stackHref(c.stack) : undefined)}
						onNavigate={go}
						rowAttrs={(c) => ({
							"data-bad": c.state === "restarting" && !away(c),
							"data-off": away(c) ? "" : undefined,
						})}
						empty={empty}
						columns={[
							{
								key: "select",
								srLabel: "Select",
								width: "44px",
								head: (
									<label className="cb dkr-cb">
										<input
											type="checkbox"
											aria-label="Select all containers"
											checked={allOn}
											onChange={(e) =>
												setSelected(e.target.checked ? usable.map(keyOf) : [])
											}
										/>
										<span />
									</label>
								),
								render: (c) => (
									<label className="cb dkr-cb">
										<input
											type="checkbox"
											aria-label={`Select ${onBox(c.name, c, boxes)}`}
											checked={chosen.includes(keyOf(c))}
											disabled={Boolean(away(c))}
											onChange={(e) => toggle(keyOf(c), e.target.checked)}
										/>
										<span />
									</label>
								),
							},
							{
								key: "name",
								label: "Container",
								render: (c) => (
									<div className="name-2">
										{boxes.multi ? (
											<div className="bx-nl">
												<b className="mono">{c.name}</b>
												{boxChip(c)}
											</div>
										) : (
											<b className="mono">{c.name}</b>
										)}
										<span className="mono">{c.image}</span>
									</div>
								),
							},
							{
								key: "stack",
								label: "Stack",
								render: (c) =>
									c.stack ? (
										<StackChip name={c.stack} />
									) : c.project ? (
										<span
											className="dim"
											title="A compose project neod does not manage"
										>
											{c.project}
										</span>
									) : (
										<span className="dim">—</span>
									),
							},
							{
								key: "state",
								label: "State",
								width: "120px",
								render: stateOf,
							},
							{
								key: "ports",
								label: "Ports",
								width: "150px",
								render: (c) =>
									portsOf(c) ? (
										<span className="mono t12">{portsOf(c)}</span>
									) : (
										<span className="dim">—</span>
									),
							},
							{
								key: "cpu",
								label: "CPU",
								width: "92px",
								render: (c) =>
									c.cpuPercent === null || away(c) ? (
										<span className="dim mono">—</span>
									) : (
										<MiniBar
											pct={Math.min(100, c.cpuPercent * 4)}
											label={`${c.cpuPercent < 0.1 ? "<0.1" : c.cpuPercent}%`}
										/>
									),
							},
							{
								key: "mem",
								label: "Memory",
								width: "92px",
								render: (c) =>
									c.memoryBytes === null || away(c) ? (
										<span className="dim mono">—</span>
									) : (
										<span className="mono">{formatSize(c.memoryBytes)}</span>
									),
							},
							{
								key: "actions",
								srLabel: "Actions",
								width: "60px",
								align: "r",
								render: actions,
							},
						]}
					/>
				) : (
					<div className="card tbl-card">
						<div className="list">
							{rows.length === 0
								? empty
								: rows.map((c) => {
										return (
											<div
												key={keyOf(c)}
												className={`lrow dkr-crow${away(c) ? " is-off" : ""}`}
											>
												<label className="cb dkr-cb">
													<input
														type="checkbox"
														aria-label={`Select ${onBox(c.name, c, boxes)}`}
														checked={chosen.includes(keyOf(c))}
														disabled={Boolean(away(c))}
														onChange={(e) => toggle(keyOf(c), e.target.checked)}
													/>
													<span />
												</label>
												<div className="name-2">
													<b>{c.name}</b>
													<span>
														{c.stack ?? c.project ?? "no stack"} · {c.image}
													</span>
													{boxChip(c)}
												</div>
												<div className="lrow-trail">{stateOf(c)}</div>
												{actions(c)}
											</div>
										);
									})}
						</div>
					</div>
				)}
			</div>
			{asked ? (
				<BoxConfirmDialog
					open
					onOpenChange={(open) => !open && setConfirm(null)}
					why={asked.why}
					// never "0 containers": when none is left, the dialog keeps its number and is off
					title={`${OP_WORDS[asked.op].verb} ${plural(asked.list.length || asked.asked)}?`}
					confirmLabel={`${OP_WORDS[asked.op].verb} ${plural(asked.list.length || asked.asked)}`}
					danger={asked.op === "stop"}
					message={
						progress ? (
							<span role="status">
								{OP_WORDS[asked.op].doing} {progress.finished} of{" "}
								{progress.total}…
							</span>
						) : (
							confirm?.list.map(asked.label).join(", ")
						)
					}
					onConfirm={() => bulk(asked.op, asked.list, asked.left)}
				/>
			) : null}
			{removing ? (
				<BoxConfirmDialog
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					why={toRemove?.why}
					title={`Remove ${removing.name}?`}
					confirmLabel="Remove container"
					danger
					message={
						removing.stack
							? `${named(removing)} will be removed. It belongs to the ${removing.stack} stack, so the next deploy of that stack creates it again.`
							: `${removing.name} will be removed from ${boxOf(removing) === "local" ? "the host" : boxName(removing, boxes)}. Its volumes stay.`
					}
					onConfirm={async () => {
						const target = removing;
						const result = await run([target], "remove", { silent: true });
						const failure = result.failed[0];
						if (failure) throw failure.error;
						toast(`${onBox(target.name, target, boxes)} removed`, {
							kind: "success",
						});
					}}
				/>
			) : null}
		</>
	);
}
