import type { Container } from "@neo/shared";
import { useMemo, useState } from "react";
import { useGo } from "@/components/shell/nav";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Empty, Skeleton } from "@/components/ui/empty";
import { Input } from "@/components/ui/fields";
import { Kebab, type MenuItem } from "@/components/ui/menu";
import { RetryButton } from "@/components/ui/retry-button";
import { Segmented } from "@/components/ui/segmented";
import { Status } from "@/components/ui/status-dot";
import { MiniBar, Table } from "@/components/ui/table";
import { useToast } from "@/components/ui/toast";
import {
	CONTAINER_PENDING_TEXT,
	type ContainerOp,
	useContainerActions,
} from "@/features/docker/container-actions";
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

const matches = (c: Container, filter: Filter, query: string) => {
	const q = query.trim().toLowerCase();
	if (q && !`${c.name} ${c.image} ${c.stack ?? ""}`.toLowerCase().includes(q))
		return false;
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
	const [confirm, setConfirm] = useState<Op | null>(null);
	const [removing, setRemoving] = useState<Container | null>(null);
	/** "Restarting 3 of 8": how far a bulk run is, shown in its dialog while it runs. */
	const [progress, setProgress] = useState<{
		finished: number;
		total: number;
	} | null>(null);

	const all = containers.data ?? [];
	const rows = useMemo(
		() => all.filter((c) => matches(c, filter, query)),
		[all, filter, query],
	);
	const chosen = selected.filter((id) => all.some((c) => c.id === id));
	const toggle = (id: string, on: boolean) =>
		setSelected(on ? [...chosen, id] : chosen.filter((x) => x !== id));
	const allOn = rows.length > 0 && rows.every((c) => chosen.includes(c.id));

	/**
	 * The bulk run (design rules 2 and 6): the dialog stays open while it runs, says how far it is, and keeps the containers that
	 * failed selected. A failure ends in the dialog's inline error; the dialog closes only when every container was done.
	 */
	const bulk = async (op: Op) => {
		const list = all.filter((c) => chosen.includes(c.id));
		setProgress({ finished: 0, total: list.length });
		try {
			const result = await run(list, op, {
				silent: true,
				onProgress: (finished, total) => setProgress({ finished, total }),
			});
			setSelected(result.failed.map((f) => f.container.id));
			if (result.failed.length > 0) {
				const first = result.failed[0];
				throw new Error(
					`${result.failed.length} of ${list.length} could not be ${OP_WORDS[op].done}. ${first?.container.name}: ${messageOf(first?.error)}`,
				);
			}
			toast(`${plural(list.length)} ${OP_WORDS[op].done}`, {
				kind: "success",
			});
		} finally {
			setProgress(null);
		}
	};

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
			disabled: pending.has(c.id),
			onSelect: () => void run([c], "restart"),
		},
		isUp(c)
			? {
					label: "Stop",
					icon: "stop",
					disabled: pending.has(c.id),
					onSelect: () => void run([c], "stop"),
				}
			: {
					label: "Start",
					icon: "play",
					disabled: pending.has(c.id),
					onSelect: () => void run([c], "start"),
				},
		{ divider: true },
		{
			label: isRemovable(c) ? "Remove container…" : "Stop it to remove it",
			icon: "trash",
			danger: isRemovable(c),
			disabled: !isRemovable(c) || pending.has(c.id),
			onSelect: () => setRemoving(c),
		},
	];

	/** The state cell: the pending word ("Restarting…") while a call runs for the row, else the container's state. */
	const stateOf = (c: Container) => {
		const op = pending.get(c.id);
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
						setQuery("");
					}}
				>
					Clear filters
				</Button>
			}
		/>
	);

	const running = all.filter((c) => c.state === "running").length;
	const problems = all.filter(isProblem).length;
	const stopped = all.filter(
		(c) => c.state === "exited" || c.state === "created",
	).length;

	return (
		<>
			<div className="dkr-stats">
				<Stat k="Containers" v={all.length} sub={`${running} running`} />
				<Stat k="Stopped" v={stopped} sub="not running now" />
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
			{chosen.length ? (
				<div className="dkr-bulkwrap">
					<div className="dkr-bulk" role="toolbar" aria-label="Bulk actions">
						<b>{chosen.length} selected</b>
						<span className="grow" />
						<Button
							size="sm"
							icon="restart"
							onClick={() => setConfirm("restart")}
						>
							Restart
						</Button>
						<Button size="sm" icon="stop" onClick={() => setConfirm("stop")}>
							Stop
						</Button>
						<Button size="sm" icon="play" onClick={() => setConfirm("start")}>
							Start
						</Button>
						<Button size="sm" variant="ghost" onClick={() => setSelected([])}>
							Clear
						</Button>
					</div>
				</div>
			) : null}
			<div className="mt12">
				{wide ? (
					<Table
						rows={rows}
						rowKey={(c) => c.id}
						rowHref={(c) => (c.stack ? stackHref(c.stack) : undefined)}
						onNavigate={go}
						rowAttrs={(c) => ({ "data-bad": c.state === "restarting" })}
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
												setSelected(
													e.target.checked ? rows.map((c) => c.id) : [],
												)
											}
										/>
										<span />
									</label>
								),
								render: (c) => (
									<label className="cb dkr-cb">
										<input
											type="checkbox"
											aria-label={`Select ${c.name}`}
											checked={chosen.includes(c.id)}
											onChange={(e) => toggle(c.id, e.target.checked)}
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
										<b className="mono">{c.name}</b>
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
									c.cpuPercent === null ? (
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
									c.memoryBytes === null ? (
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
								render: (c) => (
									<Kebab items={menu(c)} label={`Actions for ${c.name}`} />
								),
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
											<div key={c.id} className="lrow dkr-crow">
												<label className="cb dkr-cb">
													<input
														type="checkbox"
														aria-label={`Select ${c.name}`}
														checked={chosen.includes(c.id)}
														onChange={(e) => toggle(c.id, e.target.checked)}
													/>
													<span />
												</label>
												<div className="name-2">
													<b>{c.name}</b>
													<span>
														{c.stack ?? c.project ?? "no stack"} · {c.image}
													</span>
												</div>
												<div className="lrow-trail">{stateOf(c)}</div>
												<Kebab
													items={menu(c)}
													label={`Actions for ${c.name}`}
												/>
											</div>
										);
									})}
						</div>
					</div>
				)}
			</div>
			{confirm ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setConfirm(null)}
					title={`${OP_WORDS[confirm].verb} ${plural(chosen.length)}?`}
					confirmLabel={`${OP_WORDS[confirm].verb} ${plural(chosen.length)}`}
					danger={confirm === "stop"}
					message={
						progress ? (
							<span role="status">
								{OP_WORDS[confirm].doing} {progress.finished} of{" "}
								{progress.total}…
							</span>
						) : (
							all
								.filter((c) => chosen.includes(c.id))
								.map((c) => c.name)
								.join(", ")
						)
					}
					onConfirm={() => bulk(confirm)}
				/>
			) : null}
			{removing ? (
				<ConfirmDialog
					open
					onOpenChange={(open) => !open && setRemoving(null)}
					title={`Remove ${removing.name}?`}
					confirmLabel="Remove container"
					danger
					message={
						removing.stack
							? `${removing.name} will be removed. It belongs to the ${removing.stack} stack, so the next deploy of that stack creates it again.`
							: `${removing.name} will be removed from the host. Its volumes stay.`
					}
					onConfirm={async () => {
						const target = removing;
						const result = await run([target], "remove", { silent: true });
						const failure = result.failed[0];
						if (failure) throw failure.error;
						toast(`${target.name} removed`, { kind: "success" });
					}}
				/>
			) : null}
		</>
	);
}
